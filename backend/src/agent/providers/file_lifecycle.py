"""Provider 临时文件生命周期：登记、清理状态机与清理重试。

权威来源：backend-structure §8 临时文件生命周期 + provider_temporary_file 表。

状态机（cleanup_status）：

```text
pending ──删除成功──> deleted（终态）
   │ ├──预计到期──> expired（终态）
   └ └──清理失败──> failed ──重试成功──> deleted（终态）
                              └──预计到期──> expired（终态）
```

- deleted / expired 是终态：不允许任何回退（误用直接 ValueError，调用方事务
  整体回滚）；
- failed 是可重试运维状态：记录脱敏 cleanup_error_code，重试成功转 deleted；
- 清理失败不在用户日志输出文件正文或凭据，只落脱敏错误码。

登记空集语义：Mock 等无真实上传的 Provider 不产生远端对象，工作流对其不
登记任何行（本模块只负责"已产生引用"的生命周期，是否登记由调用方按
Provider 能力决定）。
"""

from collections.abc import Callable
from datetime import datetime, timedelta

from sqlalchemy.orm import sessionmaker

from src.agent.providers.base import LLMProvider, ProviderFileRef
from src.errors import EasyFillError
from src.persistence.models import ProviderTemporaryFile, beijing_now
from src.persistence.repositories import ProviderTemporaryFileRepository

# 清理状态流转表：键为当前状态，值为允许迁入的目标状态集合（终态映射为空集）
CLEANUP_TRANSITIONS: dict[str, frozenset[str]] = {
    "pending": frozenset({"deleted", "expired", "failed"}),
    "failed": frozenset({"deleted", "expired"}),
    "deleted": frozenset(),
    "expired": frozenset(),
}

# 默认临时引用有效期：无远端删除能力的 Provider 依赖到期回收，登记时按该 TTL 估算
DEFAULT_TEMPORARY_FILE_TTL = timedelta(hours=24)


class TemporaryFileLifecycleError(ValueError):
    """非法清理状态流转（程序员/编排误用）：由调用方事务整体回滚。"""


class TemporaryFileManager:
    """provider_temporary_file 生命周期的唯一编排入口（Registry 组装后供工作流消费）。"""

    def __init__(
        self,
        repository: ProviderTemporaryFileRepository,
        session_factory: sessionmaker,
        *,
        now_fn: Callable[[], datetime] = beijing_now,
    ) -> None:
        """repository 负责写路径；session_factory 用于只读当前状态（与 Registry 共用工厂）。"""
        self._repository = repository
        self._session_factory = session_factory
        self._now_fn = now_fn

    # ---- 登记 ---------------------------------------------------------------

    def register(
        self,
        *,
        remote_task_id: str,
        analysis_version: int,
        provider_id: str,
        file_ref: ProviderFileRef,
        source_id: str | None = None,
        is_target: bool = False,
        ttl: timedelta = DEFAULT_TEMPORARY_FILE_TTL,
    ) -> ProviderTemporaryFile:
        """登记一个 Provider 临时引用：任务/版本归属在此补全（表唯一键守卫重复）。"""
        return self._repository.register(
            remote_task_id=remote_task_id,
            analysis_version=analysis_version,
            provider_id=provider_id,
            provider_file_id=file_ref.provider_file_id,
            content_hash=file_ref.content_hash,
            expires_at=self._now_fn() + ttl,
            source_id=source_id,
            is_target=is_target,
        )

    # ---- 状态机 -------------------------------------------------------------

    def _transition(
        self,
        record_id: str,
        target: str,
        *,
        cleanup_error_code: str | None = None,
    ) -> bool:
        """带方向校验的状态流转；记录不存在或并发竞争落空返回 False。

        审查 R1 加固：方向预检只拦截明确的编排误用（非法方向抛
        TemporaryFileLifecycleError）；真正落库走条件 UPDATE（允许源态作
        WHERE 条件，与预检读到的源态一致）——预检与写入之间行被并发流转
        时 UPDATE 落空返回 False（按 skipped 收敛），不会覆盖并发方已写入
        的终态，"deleted/expired 不回退"不变量在数据库层闭合。
        """
        with self._session_factory() as session:
            record = session.get(ProviderTemporaryFile, record_id)
            if record is None:
                return False
            allowed = CLEANUP_TRANSITIONS.get(record.cleanup_status, frozenset())
            if target not in allowed:
                raise TemporaryFileLifecycleError(
                    f"非法清理状态流转 {record.cleanup_status!r} -> {target!r}，"
                    f"允许目标：{sorted(allowed)}"
                )
            sources = frozenset({record.cleanup_status})
        # 方向校验通过后经仓储条件 UPDATE 落库（源态条件 = 预检读到的当前态，
        # 并发竞争落空返回 False）
        return self._repository.transition_cleanup_status(
            record_id,
            cleanup_status=target,
            cleanup_error_code=cleanup_error_code,
            allowed_sources=sources,
        )

    def mark_deleted(self, record_id: str) -> bool:
        """标记删除完成（pending/failed -> deleted）。"""
        return self._transition(record_id, "deleted")

    def mark_expired(self, record_id: str) -> bool:
        """标记已过期（pending/failed -> expired）。"""
        return self._transition(record_id, "expired")

    def mark_failed(self, record_id: str, *, cleanup_error_code: str) -> bool:
        """标记清理失败（pending -> failed）：进入可重试运维状态，错误码脱敏。"""
        return self._transition(record_id, "failed", cleanup_error_code=cleanup_error_code)

    # ---- 清理执行 -----------------------------------------------------------

    def cleanup(
        self,
        record: ProviderTemporaryFile,
        *,
        provider: LLMProvider,
    ) -> str:
        """执行一次远端删除并按结果流转状态；返回终态或可重试状态。

        - Provider 删除成功 → deleted；
        - Provider 抛 EasyFillError → failed（落脱敏错误码，供运维重试）；
        - 状态机不允许从当前状态清理（如已 deleted）→ 抛
          TemporaryFileLifecycleError（编排误用，调用方应自查）。
        """
        if "deleted" not in CLEANUP_TRANSITIONS.get(record.cleanup_status, frozenset()):
            raise TemporaryFileLifecycleError(
                f"记录 {record.id} 当前状态 {record.cleanup_status!r} 不允许执行清理"
            )
        try:
            provider.delete_temporary_file(record.provider_file_id)
        except EasyFillError as error:
            # 清理失败：脱敏错误码进入可重试状态；不向用户日志输出正文/凭据
            self.mark_failed(record.id, cleanup_error_code=error.code)
            return "failed"
        self.mark_deleted(record.id)
        return "deleted"
