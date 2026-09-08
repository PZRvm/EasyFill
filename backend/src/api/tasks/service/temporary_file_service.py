"""服务端临时文件台账编排：登记、任务终态清理、启动过期扫描与脱敏摘要。

阶段 8 步骤 4（计划 §5 步骤 4 / backend-structure §8 阶段 8 落地口径）：
``provider_temporary_file`` 机制（表 0001 已建、file_lifecycle 状态机阶段 5
已实现）在本模块接成生产链路。登记对象 = 服务端 TaskFileStore 任务暂存文件
（当前百炼 inline 传输无远端临时对象、Mock 空集语义；School/native-file
Provider 出现时同一台账机制承载真实远端引用——演进方向，本阶段不实现）。

编排职责（task_service 只挂钩子，清理逻辑不在请求栈内联）：

- ``register_task_files``：整批上传成功后按暂存清单登记行——
  ``provider_file_id = <file_name>#<content_hash 前 16 位>`` 派生（任务内
  file_name 唯一，三元组唯一约束天然满足）、``expires_at = now + 24h``。
  重传（files_received 自环）走整批替换语义：新批次不含的旧非终态行收口
  deleted（物理暂存已被 TaskFileStore.store 整批替换），三元组命中的行
  复用（唯一约束守卫，expires_at 锚定首次登记）。
- ``cleanup_task``：任务终态/暂停钩子统一入口——该任务全部非终态台账行
  逐行"尽力物理清理 → 置 deleted"，物理清理失败该行置 failed（脱敏错误码）
  不中断批次；无台账行时仍执行一次 TaskFileStore.remove（保留既有终态
  清理点的物理清理语义，幂等）。
- ``sweep_expired``：服务启动钩子——扫描 ``expires_at ≤ now`` 且
  pending/failed 的行，尽力物理清理后按"超期 → expired / 未超期（时钟回拨
  等理论少见）→ deleted / 失败 → failed（可重试，下次扫描自动重试）"收口。
  必须排在既有"遗留 generating/analyzing 恢复"钩子之后（先置 failed 再
  清理，可恢复任务的暂存不被误删——顺序由 app.py 接线与单元测试共同锚定）。
- ``list_summaries``：GET /tasks/{id} 的脱敏摘要（file_name / is_target /
  cleanup_status / expires_at），不含 content_hash 与 provider_file_id。

失败路径暂存留存语义盘点结论（2026-09-07 冻结，代码接线处亦有注释）：
- generate / analyze 执行段失败 → 任务立即落终态 failed，收口时清理暂存；
  失败重试经任务重建（restart_version 派生新 Analysis Version 后重新上传），
  不消费失败任务的旧暂存；
- analyzed 暂停点（阶段 6.5 裁决）与字段草稿/人工审核链路均不依赖暂存
  （草稿材料每次 multipart 过境）；
- 因此不存在"非终态失败暂停需保留暂存"的场景，暂存最多留存至任务终态，
  台账行在清理点如实流转。
"""

import logging
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Protocol

from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

from src.agent.providers.file_lifecycle import (
    CLEANUP_TRANSITIONS,
    DEFAULT_TEMPORARY_FILE_TTL,
    TemporaryFileLifecycleError,
    TemporaryFileManager,
)
from src.errors import CODE_INTERNAL_ERROR, EasyFillError
from src.persistence.db import (
    create_database_engine,
    create_session_factory,
    with_transaction,
)
from src.persistence.models import ProviderTemporaryFile, RemoteTask, beijing_now
from src.persistence.repositories import ProviderTemporaryFileRepository

_logger = logging.getLogger(__name__)

# 非终态集合：从 file_lifecycle 流转表派生（存在合法迁出目标的状态即非终态），
# 与状态机单一来源对齐——pending/failed 可清理，deleted/expired 终态跳过
NON_TERMINAL_CLEANUP_STATUSES: frozenset[str] = frozenset(
    status for status, targets in CLEANUP_TRANSITIONS.items() if targets
)

# 迟到登记门的状态集合：这些终态任务的暂存已被清理点收口，此后到达的上传
# 登记一律跳过（审查 R3——upload 与 cancel 并发交错窗口）
TERMINAL_TASK_STATUSES_FOR_REGISTER: frozenset[str] = frozenset(
    {"cancelled", "completed", "failed"}
)

# 过期扫描的候选状态值域（与 backend-structure §8 冻结口径一致：failed 随
# 每轮扫描自动重试；以字面量锚定，不依赖仓储私有常量）
SWEEPABLE_CLEANUP_STATUSES: tuple[str, ...] = ("pending", "failed")

# provider_file_id 派生规则：文件名 + '#' + 内容指纹前 16 位（'#' 不出现在
# hex 指纹中，按最后一个 '#' 反解文件名无歧义）
PROVIDER_FILE_ID_HASH_PREFIX_LENGTH = 16


class TaskStagingStore(Protocol):
    """任务暂存物理清理出口（TaskFileStore 的最小消费面）。

    只声明 remove：本模块不反向 import task_service（task_service → 本模块
    的依赖方向已冻结，反向导入成环）；TaskFileStore 天然满足本协议。
    """

    def remove(self, task_id: str) -> None: ...


@dataclass(frozen=True)
class StagedFileEntry:
    """一次整批上传中的单份暂存文件登记输入。

    file_name 任务内唯一（上传端点按声明接收）；source_id / is_target 为
    声明角色——当前上传期（files_received）目标表与来源声明尚未发生，
    登记默认值；远端对象 Provider 接入时由工作流按声明登记（演进方向）。
    """

    file_name: str
    content_hash: str
    source_id: str | None = None
    is_target: bool = False


@dataclass(frozen=True)
class CleanupOutcome:
    """一次任务清理的结果计数（日志与测试断言用，不含文件名等敏感字段）。"""

    deleted: int = 0
    failed: int = 0
    skipped: int = 0


@dataclass(frozen=True)
class SweepOutcome:
    """一次过期扫描的结果计数（日志与测试断言用，不含文件名等敏感字段）。"""

    expired: int = 0
    deleted: int = 0
    failed: int = 0
    skipped: int = 0
    selected: int = 0


@dataclass
class _MutableOutcome:
    """逐行累计的可变计数器（收尾时冻结为 frozen 结果）。"""

    expired: int = 0
    deleted: int = 0
    failed: int = 0
    skipped: int = 0
    selected: int = 0


def derive_provider_file_id(file_name: str, content_hash: str) -> str:
    """按冻结规则派生 provider_file_id：``<file_name>#<content_hash 前 16 位>``。"""
    return f"{file_name}#{content_hash[:PROVIDER_FILE_ID_HASH_PREFIX_LENGTH]}"


def file_name_from_provider_file_id(provider_file_id: str) -> str:
    """从 provider_file_id 反解文件名（按最后一个 '#' 切分，指纹段无 '#'）。"""
    return provider_file_id.rsplit("#", 1)[0]


class TemporaryFileService:
    """provider_temporary_file 台账的业务编排入口（task_service 挂钩子消费）。

    事务边界遵循仓库 ``with_transaction`` 单一提交点纪律：
    - ``register_task_files`` 的"旧行收口 + 新行登记"在调用方一个事务内
      原子完成（仓储方法传入外部 Session，仓储不越权提交）；
    - ``cleanup_task`` / ``sweep_expired`` 的逐行状态流转经 TemporaryFile
      FileManager（每行独立事务）——单行失败不中断批次，行级原子性正是
      "failed 不中断批次"语义所需要的粒度。
    """

    def __init__(
        self,
        session_factory: sessionmaker[Session],
        *,
        file_store: TaskStagingStore,
        now_fn: Callable[[], datetime] = beijing_now,
    ) -> None:
        """file_store 承担物理清理（幂等 remove）；now_fn 供测试注入确定性时钟。"""
        self._session_factory = session_factory
        self._repository = ProviderTemporaryFileRepository(session_factory)
        self._lifecycle = TemporaryFileManager(self._repository, session_factory, now_fn=now_fn)
        self._file_store = file_store
        self._now_fn = now_fn

    # ---- 登记 ---------------------------------------------------------------

    def register_task_files(
        self,
        *,
        remote_task_id: str,
        analysis_version: int,
        provider_id: str,
        files: Sequence[StagedFileEntry],
    ) -> int:
        """整批上传成功后按暂存清单登记台账行，返回新登记行数。

        整批替换语义（与 TaskFileStore.store 的替换式暂存对齐）：
        - 同（任务、版本、provider_file_id）已存在的行复用——唯一约束守卫，
          重传相同文件不撞约束也不重复登记，expires_at 锚定首次登记时间；
        - 新批次不含的旧非终态行收口 deleted（物理暂存已被整批替换，行状态
          如实反映"文件已不在暂存"）；
        - 全部写入在单一事务内原子完成，半写不落库。
        """
        expires_at = self._now_fn() + DEFAULT_TEMPORARY_FILE_TTL
        incoming_ids = {
            derive_provider_file_id(entry.file_name, entry.content_hash) for entry in files
        }
        with self._session_factory() as session, with_transaction(session):
            # 审查 R3 迟到登记门：upload 的 store→register 与任务终态清理并发
            # 交错时（如上传进行中任务被取消），终态任务不再登记台账行（登记
            # 即失真——物理暂存已随清理移除），并把本次上传写入的物理暂存
            # 一并清掉，避免"行 pending 但目录已消失"与孤儿目录两种失真。
            task_status = session.scalar(
                select(RemoteTask.status).where(RemoteTask.id == remote_task_id)
            )
            if task_status in TERMINAL_TASK_STATUSES_FOR_REGISTER:
                session.rollback()
                self._file_store.remove(remote_task_id)
                _logger.info(
                    "终态任务（%s）的迟到登记被跳过，物理暂存已清理：task=%s",
                    task_status,
                    remote_task_id,
                )
                return 0
            existing = self._repository.list_by_task(remote_task_id, session=session)
            for row in existing:
                # 旧非终态行且不属于本批（含旧 Analysis Version 遗留）：物理
                # 暂存已消失，行收口 deleted；本批复用行与终态行零触碰
                if row.cleanup_status in NON_TERMINAL_CLEANUP_STATUSES and not (
                    row.analysis_version == analysis_version
                    and row.provider_file_id in incoming_ids
                ):
                    # 仅 pending/failed → deleted，两个方向在流转表内恒合法
                    self._repository.transition_cleanup_status(
                        row.id, cleanup_status="deleted", session=session
                    )
            registered = 0
            for entry in files:
                provider_file_id = derive_provider_file_id(entry.file_name, entry.content_hash)
                if any(
                    row.analysis_version == analysis_version
                    and row.provider_file_id == provider_file_id
                    for row in existing
                ):
                    continue  # 复用既有行（重传相同文件）
                self._repository.register(
                    remote_task_id=remote_task_id,
                    analysis_version=analysis_version,
                    provider_id=provider_id,
                    provider_file_id=provider_file_id,
                    content_hash=entry.content_hash,
                    expires_at=expires_at,
                    source_id=entry.source_id,
                    is_target=entry.is_target,
                    session=session,
                )
                registered += 1
        return registered

    # ---- 任务终态 / 暂停清理（统一入口） -------------------------------------

    def cleanup_task(self, task_id: str) -> CleanupOutcome:
        """任务终态/暂停钩子统一清理入口：台账行置 deleted + 物理暂存清理。

        - 该任务全部非终态台账行逐行处理：物理清理（file_store.remove 幂等，
          首行真实清理、后续空转）成功 → deleted；失败 → failed（落脱敏错误
          码）并继续下一行，单行失败不中断批次；
        - 无非终态行时仍调用一次 file_store.remove：保留既有终态清理点
          （completed/analyzed/cancel 等）"无条件清暂存"的物理语义，幂等；
        - 重复调用幂等：终态行被跳过（skipped 计数），台账零副作用。
        """
        rows = [
            row
            for row in self._repository.list_by_task(task_id)
            if row.cleanup_status in NON_TERMINAL_CLEANUP_STATUSES
        ]
        counts = _MutableOutcome()
        for row in rows:
            self._cleanup_single_row(row, counts)
        # 审查 R3 兜底复查：快照读取后、任务目录删除前并发达成的登记行
        # （upload 的 store→register 与本清理交错）在此按同一逐行口径收口
        # 只处理快照之外的新行；首轮失败行保持 failed 可重试语义（由启动
        # 扫描重试），不在此即时重试。
        # （file_store.remove 幂等——迟到行对应的物理文件无论在目录删除前
        # 还是删除后写入，都一并清理，行状态与物理事实一致）。复查之后落行
        # 的极窄残余窗口由迟到登记门（register 前置状态校验）与 TTL 扫描兜底。
        processed_ids = {row.id for row in rows}
        late_rows = [
            row
            for row in self._repository.list_by_task(task_id)
            if row.cleanup_status in NON_TERMINAL_CLEANUP_STATUSES and row.id not in processed_ids
        ]
        for row in late_rows:
            self._cleanup_single_row(row, counts)
        if not rows and not late_rows:
            # 无台账行（未上传即取消、历史任务等）：物理清理语义仍执行
            self._file_store.remove(task_id)
            return CleanupOutcome()
        return CleanupOutcome(deleted=counts.deleted, failed=counts.failed, skipped=counts.skipped)

    # ---- 启动过期扫描 -------------------------------------------------------

    def sweep_expired(self) -> SweepOutcome:
        """扫描超期非终态行并尽力收口：expired / deleted / failed。

        选择口径（backend-structure §8 冻结）：``expires_at ≤ now`` 且
        cleanup_status ∈ pending/failed——failed 行随每轮扫描自动重试；未
        超期行零触碰（活跃任务的暂存不受影响）。

        收口口径：物理清理成功且仍超期 → expired（终态）；物理清理成功但
        已不超期（选择与收口之间时钟回拨，理论少见）→ deleted；物理清理
        失败 → failed（可重试，cleanup_error_code 落脱敏码）。
        """
        now = self._now_fn()
        rows = self._repository.list_sweepable(now=now)
        counts = _MutableOutcome(selected=len(rows))
        for row in rows:
            error_code = self._physical_cleanup_quietly(row)
            if error_code is not None:
                # 清理失败：保留行可审计（failed + 脱敏错误码），下轮重试
                outcome = self._transition_quietly(row, "failed", error_code=error_code)
                counts.failed += outcome == "failed"
                counts.skipped += outcome == "skipped"
                continue
            # 物理清理已确认：按收口时点是否仍超期决定终态
            target = "expired" if row.expires_at <= self._now_fn() else "deleted"
            outcome = self._transition_quietly(row, target)
            if target == "expired":
                counts.expired += outcome == "expired"
                counts.skipped += outcome == "skipped"
            else:
                counts.deleted += outcome == "deleted"
                counts.skipped += outcome == "skipped"
        if rows:
            _logger.info(
                "临时文件过期扫描：%d 行选中（expired=%d deleted=%d failed=%d skipped=%d）",
                counts.selected,
                counts.expired,
                counts.deleted,
                counts.failed,
                counts.skipped,
            )
        return SweepOutcome(
            expired=counts.expired,
            deleted=counts.deleted,
            failed=counts.failed,
            skipped=counts.skipped,
            selected=counts.selected,
        )

    # ---- 脱敏摘要（GET /tasks/{id} 组装） -----------------------------------

    def list_summaries(self, task_id: str) -> list[dict[str, Any]]:
        """任务台账行的脱敏摘要列表（按创建顺序稳定返回）。

        只含 file_name / is_target / cleanup_status / expires_at 四键：
        content_hash 与 provider_file_id 属敏感标识，绝不进入对外载荷
        （契约测试负向断言守卫）。无登记行时返回空列表（调用方省略字段）。
        """
        return [
            {
                "file_name": file_name_from_provider_file_id(row.provider_file_id),
                "is_target": row.is_target,
                "cleanup_status": row.cleanup_status,
                "expires_at": row.expires_at.isoformat(),
            }
            for row in self._repository.list_by_task(task_id)
        ]

    # ---- 内部工具 -----------------------------------------------------------

    def _cleanup_single_row(self, row: ProviderTemporaryFile, counts: _MutableOutcome) -> None:
        """cleanup_task 的单行处理：物理清理 → 状态流转，失败不中断批次。"""
        error_code = self._physical_cleanup_quietly(row)
        if error_code is not None:
            outcome = self._transition_quietly(row, "failed", error_code=error_code)
            counts.failed += outcome == "failed"
            counts.skipped += outcome == "skipped"
            return
        outcome = self._transition_quietly(row, "deleted")
        counts.deleted += outcome == "deleted"
        counts.skipped += outcome == "skipped"

    def _physical_cleanup_quietly(self, row: ProviderTemporaryFile) -> str | None:
        """尽力物理清理该行所属任务的暂存（幂等）；成功返回 None，失败返回脱敏错误码。

        file_store.remove 天然幂等（内存索引 pop + 磁盘目录尽力删除），逐行
        调用以获得"单行失败不影响其他行"的隔离粒度；错误码只落脱敏值
        （EasyFillError 取其 code，未归一异常保守归一 INTERNAL_ERROR），日志
        只记任务标识与异常类型名，不含文件正文与凭据。
        """
        try:
            self._file_store.remove(row.remote_task_id)
        except EasyFillError as error:
            _logger.warning(
                "临时文件物理清理失败：task=%s status=%s code=%s",
                row.remote_task_id,
                row.cleanup_status,
                error.code,
            )
            return error.code
        except Exception as error:  # noqa: BLE001 - 清理属尽力而为，异常不得中断批次
            _logger.warning(
                "临时文件物理清理未归一异常：task=%s type=%s",
                row.remote_task_id,
                type(error).__name__,
            )
            return CODE_INTERNAL_ERROR
        return None

    def _transition_quietly(
        self,
        row: ProviderTemporaryFile,
        target: str,
        *,
        error_code: str | None = None,
    ) -> str:
        """经状态机流转一行状态；并发/重复清理撞终态按 skipped 收尾不抛错。

        TemporaryFileManager 是状态机唯一入口（方向校验 + 行级独立事务，
        落库为源态条件 UPDATE——审查 R1：并发竞争落空返回 False，一并按
        skipped 收敛）。TemporaryFileLifecycleError 覆盖明确的编排误用
        （预检即非法的方向）；failed 行重试再失败（failed → failed 非法，
        行保持 failed 即事实）按当前状态收尾，不上抛。
        """
        try:
            if target == "failed":
                # 重试再次失败（failed → failed）时状态已如实，保持原错误码
                if row.cleanup_status == "failed":
                    return "skipped"
                changed = self._lifecycle.mark_failed(
                    row.id, cleanup_error_code=error_code or CODE_INTERNAL_ERROR
                )
            elif target == "expired":
                changed = self._lifecycle.mark_expired(row.id)
            else:
                changed = self._lifecycle.mark_deleted(row.id)
        except TemporaryFileLifecycleError:
            return "skipped"
        return target if changed else "skipped"


def sweep_expired(
    database_url: str,
    *,
    file_store: TaskStagingStore,
    now_fn: Callable[[], datetime] = beijing_now,
) -> SweepOutcome:
    """服务启动过期扫描入口（app.py 启动钩子消费，排恢复钩子之后）。

    与既有恢复钩子同模式：短生命周期 engine（用毕 dispose），不与应用/
    执行器的惰性连接池共享——启动期一次性动作，不留驻连接。file_store 由
    调用方传入进程级 TaskFileStore（本模块不反向 import task_service）。
    """
    engine = create_database_engine(database_url)
    try:
        session_factory = create_session_factory(engine)
        service = TemporaryFileService(session_factory, file_store=file_store, now_fn=now_fn)
        return service.sweep_expired()
    finally:
        engine.dispose()
