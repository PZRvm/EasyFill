"""任务模块业务编排：状态机、任务文件暂存、生成执行器协议与五端点编排。

分层与安全约定（backend-structure §4 / 计划 §2.3 数据原则）：
- 本模块不 import Flask：请求态（数据库工厂、能力快照、request_id）全部由
  router 注入，保证可脱离应用上下文做单元测试（对齐 auth service 风格）；
- 提示词原文只存在于请求处理栈内存：create 时 trim 后立即 SHA-256 落
  ``remote_task.prompt_hash``，generate 时 trim 后 hash 与落库值比对；任何
  表/日志/检查点/文件暂存都不得出现原文（契约测试负向断言守卫）；
- 来源文件字节存进程内 TaskFileStore（内存为主、``backend/data/tmp/<task_id>``
  磁盘目录兜底防大文件常驻内存），不落库、不写任何 path 列（零结构变更纪律）；
- 状态机是纯函数转移表（``ALLOWED_TRANSITIONS``）：非法迁移统一 409
  TASK_INVALID_STATE，方向校验与单测在此冻结；
- 生成触发为 202 受理（SSE 流式改造批次步骤 2）：trigger_generation 的同步
  段只做三重校验、置 generating 与提交执行体；执行段（适配 → runner.run →
  产物一致性校验 → 终态落库 → 清暂存）在 generation_execution 的 easyfill-gen
  后台线程运行；产物 Markdown 经 SSE done 事件携带（与旧同步响应
  GenerationResultData 同构），服务端不留档；
- 容量精算（capacity-check 端点）已按产品决策移除（2026-09：1M 上下文
  模型下容量门禁不再有意义，图片类材料也无法估算），files_received 后
  直接进入 generate。
"""

import hashlib
import logging
import re
import shutil
import threading
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Protocol, runtime_checkable

from pydantic import BaseModel
from sqlalchemy.orm import Session, sessionmaker

from src.agent.adaptation.markitdown_adapter import (
    FILE_UNSUPPORTED_MESSAGE,
    AdaptedFile,
    adapt_source_file,
    normalize_mime_type,
)
from src.agent.providers.base import ProviderCapabilities
from src.agent.providers.mock import MockProvider
from src.agent.providers.registry import ProviderBinding
from src.api.provider.service import load_active_status
from src.api.tasks.schema.generation import GenerationArtifactMeta
from src.api.tasks.schema.task_io import TASK_TYPE_GENERATE
from src.api.tasks.service.generation_execution import (
    GenerationEventBus,
    GenerationExecutionService,
    is_generation_cancelled,
)
from src.config import BACKEND_ROOT
from src.errors import (
    CODE_FILE_UNREADABLE,
    CODE_FILE_UNSUPPORTED,
    CODE_FORBIDDEN,
    CODE_INTERNAL_ERROR,
    CODE_INVALID_REQUEST,
    CODE_PROVIDER_INVALID_OUTPUT,
    CODE_TASK_INVALID_STATE,
    CODE_TASK_NOT_FOUND,
    INTERNAL_ERROR_MESSAGE,
    EasyFillError,
)
from src.persistence.models import RemoteTask
from src.persistence.repositories import RemoteTaskRepository

_logger = logging.getLogger(__name__)

# ---- 对外固定脱敏文案（契约测试断言的稳定值；不含提示词/文件内容/路径） ----------
TASK_NOT_FOUND_MESSAGE = "任务不存在"
FORBIDDEN_MESSAGE = "无权访问该任务"
TASK_INVALID_STATE_MESSAGE = "任务当前状态不允许该操作"
PROMPT_REQUIRED_MESSAGE = "生成任务必须携带提示词"
PROMPT_MISMATCH_MESSAGE = "提示词与任务创建时不一致，请重新创建任务"
FILES_REQUIRED_MESSAGE = "请至少上传一份来源文件"
INVALID_FILE_NAME_MESSAGE = "来源文件名无效"
FILE_COUNT_EXCEEDED_MESSAGE = "来源文件数量超出单次请求上限"
TOTAL_SIZE_EXCEEDED_MESSAGE = "来源文件总大小超出单次请求上限"
FILE_SIZE_EXCEEDED_MESSAGE = "来源文件大小超出单文件上限"
EMPTY_FILE_MESSAGE = "来源文件无法读取：文件为空"
GENERATION_OUTPUT_INVALID_MESSAGE = "生成产物为空或元数据不一致"
GENERATE_FOR_FORM_FILL_MESSAGE = "生成端点只服务生成任务（task_type=generate）"


# ============================================================================
# 状态机：纯函数转移表（阶段 5 步骤 4 冻结子集）
# ============================================================================

# 状态值域（remote_task.status 列；初始 created，终态 completed/failed/cancelled）
STATUS_CREATED = "created"
STATUS_FILES_RECEIVED = "files_received"
STATUS_GENERATING = "generating"
STATUS_COMPLETED = "completed"
STATUS_FAILED = "failed"
STATUS_CANCELLED = "cancelled"

TASK_STATUSES: frozenset[str] = frozenset(
    {
        STATUS_CREATED,
        STATUS_FILES_RECEIVED,
        STATUS_GENERATING,
        STATUS_COMPLETED,
        STATUS_FAILED,
        STATUS_CANCELLED,
    }
)

# 转移表（方向冻结）：
# - 主链：created → files_received → generating → completed/failed（容量复核
#   已按产品决策移除，2026-09：上传完成即允许直接生成）；
# - files_received → files_received：允许整批重传（客户端调整材料后重试的
#   自环边）；
# - completed 为纯终态（取消/任何前进均拒绝）；failed 仅允许取消（重跑经创建
#   端点的"指纹变化 → 新 Analysis Version"路径，不走状态机回退）；
# - cancelled 终态：重复取消幂等成功（不经转移表，由 ensure_cancel_transition 处理）。
ALLOWED_TRANSITIONS: dict[str, frozenset[str]] = {
    STATUS_CREATED: frozenset({STATUS_FILES_RECEIVED, STATUS_CANCELLED}),
    STATUS_FILES_RECEIVED: frozenset({STATUS_GENERATING, STATUS_FILES_RECEIVED, STATUS_CANCELLED}),
    STATUS_GENERATING: frozenset({STATUS_COMPLETED, STATUS_FAILED, STATUS_CANCELLED}),
    STATUS_COMPLETED: frozenset(),
    STATUS_FAILED: frozenset({STATUS_CANCELLED}),
    STATUS_CANCELLED: frozenset(),
}


def can_transition(current: str, target: str) -> bool:
    """判定状态迁移是否合法（纯函数，不抛错）；未知状态一律非法。"""
    return target in ALLOWED_TRANSITIONS.get(current, frozenset())


def ensure_transition(current: str, target: str) -> str:
    """状态机方向校验：非法迁移抛 409 TASK_INVALID_STATE，合法返回目标状态。

    未知状态（历史脏数据/漂移值）同样按非法迁移拒绝——宁可阻断也不带着
    未知状态继续推进工作流。
    """
    if not can_transition(current, target):
        raise EasyFillError(
            CODE_TASK_INVALID_STATE,
            TASK_INVALID_STATE_MESSAGE,
            status_code=409,
            retryable=False,
            details={"current_status": current, "target_status": target},
        )
    return target


def ensure_cancel_transition(current: str) -> str:
    """取消方向校验：任意状态可取消，completed 拒绝（409），cancelled 幂等。

    计划冻结口径："任意态可取消（completed 除外）"。cancelled 已是取消终态，
    重复取消视为幂等成功（返回目标态但不产生新的状态写入，由调用方判定）。
    """
    if current == STATUS_CANCELLED:
        return STATUS_CANCELLED
    if current == STATUS_COMPLETED or current not in TASK_STATUSES:
        raise EasyFillError(
            CODE_TASK_INVALID_STATE,
            TASK_INVALID_STATE_MESSAGE,
            status_code=409,
            retryable=False,
            details={"current_status": current, "target_status": STATUS_CANCELLED},
        )
    return STATUS_CANCELLED


# ============================================================================
# 提示词指纹（服务端唯一的原文→指纹出口）
# ============================================================================


def hash_prompt(prompt: str) -> str:
    """提示词 trim 后 SHA-256：幂等口径与 remote_task.prompt_hash 完全一致。

    trim 口径与创建/generate 两条路径共用——首尾空白差异不构成新输入指纹。
    """
    return hashlib.sha256(prompt.strip().encode("utf-8")).hexdigest()


def _normalized_prompt(prompt: str | None) -> str:
    """归一提示词：None → 空串；仅保留 trim 后取值判定是否"携带了提示词"。"""
    return (prompt or "").strip()


# ============================================================================
# Provider 运行时快照：Binding 固定 + 能力声明（无激活配置时 Mock 兜底）
# ============================================================================


@dataclass(frozen=True)
class ProviderRuntime:
    """一次任务操作所需的 Provider 快照：固定 Binding + 能力声明。"""

    binding: ProviderBinding
    capabilities: ProviderCapabilities


def resolve_provider_runtime(database_url: str | None) -> ProviderRuntime:
    """解析当前 Provider 运行时快照（每请求由 router 调用一次）。

    兜底口径（计划冻结）：无激活配置、或激活行能力未定稿（max_context/
    max_output 非正，如 School 占位被激活）时，统一回退 Mock Provider——
    Mock 输出自明"演示口径"，不会冒充真实后端；Binding 与能力同源取自
    同一描述符，保证创建时固定的四元组与校验能力一致。
    """
    status = load_active_status(database_url)
    # 能力定稿判定与 ProviderDescriptor.is_capability_finalized（providers/base.py）
    # 同语义：max_context/max_output 均为正数；ActiveProviderStatus.capabilities 是
    # ProviderCapabilities 载荷（无该方法），此处内联判定，勿再调用不存在的方法
    # （E2E 真实链路波次 5 检查点修复：激活行存在时曾触发 AttributeError 500）。
    if (
        status is not None
        and status.capabilities.max_context > 0
        and status.capabilities.max_output > 0
    ):
        capabilities = status.capabilities
        binding = ProviderBinding(
            provider_id=status.provider_id,
            model_id=status.model_id,
            adapter_version=status.adapter_version,
            capability_version=status.capability_version,
        )
    else:
        if status is not None:
            # 激活行能力未定稿：如实记录回退事实（只记 provider 标识，无凭据）
            _logger.warning(
                "激活 Provider 能力未定稿，回退 Mock 能力：provider=%s", status.provider_id
            )
        descriptor = MockProvider().descriptor()
        capabilities = descriptor.capabilities
        binding = ProviderBinding(
            provider_id=descriptor.provider_id,
            model_id=descriptor.model_id,
            adapter_version=descriptor.adapter_version,
            capability_version=descriptor.capability_version,
        )
    return ProviderRuntime(binding=binding, capabilities=capabilities)


# ============================================================================
# TaskFileStore：进程内任务文件暂存（内存为主 + 磁盘临时目录兜底）
# ============================================================================

# 上传整批累计大小上限（服务端防线：与 Provider 能力声明的单文件/数量上限
# 相互独立，防止一次超大整批撑爆进程；config.py 不动，常量收敛在本模块）
TASK_UPLOAD_TOTAL_MAX_BYTES = 64 * 1024 * 1024
# 单任务内存驻留预算：超过后新文件只落磁盘（内存保留元数据），防大文件常驻
TASK_FILE_STORE_MEMORY_BUDGET = 16 * 1024 * 1024
# task_id 白名单（UUID 形）：磁盘目录名只允许任务 ID 本身，杜绝路径注入
_TASK_ID_PATTERN = re.compile(r"^[A-Za-z0-9-]{1,64}$")

# 磁盘兜底根目录：backend/data/tmp/<task_id>/<序号>.bin（data/ 已 gitignore）
DEFAULT_TASK_FILE_DISK_ROOT = BACKEND_ROOT / "data" / "tmp"


def sanitize_file_name(file_name: str) -> str:
    """净化文件名为纯 basename（POSIX 与 Windows 分隔符兼容），防路径泄漏。"""
    normalized = file_name.replace("\\", "/").rsplit("/", 1)[-1]
    return normalized or file_name


@dataclass(frozen=True)
class StoredTaskFile:
    """读取视角的任务文件：适配所需的 (file_name, mime_type, content) 三元组。"""

    file_name: str
    mime_type: str
    content: bytes


@dataclass
class _StoredFileRecord:
    """暂存记录：元数据常驻内存，content 为 None 表示字节已下沉磁盘。"""

    file_name: str
    mime_type: str
    content_hash: str
    size_bytes: int
    content: bytes | None
    disk_path: Path | None


class TaskFileStore:
    """任务文件进程内暂存：内存 dict 为主，磁盘临时目录兜底防大文件常驻。

    设计边界（计划步骤 4 落地裁决）：
    - 目录名只用 task_id（白名单校验），磁盘文件名只用零填充序号（<序号>.bin），
      原始文件名只保存在内存元数据中——磁盘上不出现任何用户可控路径成分；
    - 磁盘目录是"进程内存卸载"的兜底而非持久层：进程重启后内存索引丢失，
      任务的 files_received 状态仍在，但容量复核会因文件集为空而如实报
      CONTEXT_CHECK_FAILED（客户端重传即可恢复，不静默降级）；
    - 线程安全：内存索引与磁盘写入都在锁内完成（单进程 Flask 足够）。
    """

    def __init__(
        self,
        disk_root: str | Path | None = None,
        *,
        memory_budget_bytes: int = TASK_FILE_STORE_MEMORY_BUDGET,
    ) -> None:
        self._disk_root = Path(disk_root) if disk_root else DEFAULT_TASK_FILE_DISK_ROOT
        self._memory_budget = memory_budget_bytes
        self._lock = threading.Lock()
        self._records: dict[str, list[_StoredFileRecord]] = {}

    def store(
        self, task_id: str, files: Sequence[tuple[str, str, bytes]]
    ) -> list[_StoredFileRecord]:
        """整批替换式暂存：(file_name, mime_type, content) 列表 → 记录列表。

        替换语义：先清空该任务旧批次（内存索引 + 磁盘目录）再写入新批次；
        写入中途失败时清理半写磁盘文件并抛出，此时该任务暂存为空（不存在
        新旧混合的部分批次），调用方（上传端点）重传整批即可恢复。
        """
        task_dir = self._task_dir(task_id)
        with self._lock:
            # 先摘除旧内存批次：后续无论成败，任务暂存只会是"空或完整新批次"
            self._records.pop(task_id, None)
        self._remove_dir_quietly(task_dir)

        in_memory_bytes = 0
        new_records: list[_StoredFileRecord] = []
        try:
            for index, (file_name, mime_type, content) in enumerate(files):
                size = len(content)
                content_hash = hashlib.sha256(content).hexdigest()
                # 内存预算耗尽后的文件下沉磁盘；磁盘写失败时回退内存保正确性
                if in_memory_bytes + size <= self._memory_budget:
                    record = _StoredFileRecord(
                        file_name=file_name,
                        mime_type=mime_type,
                        content_hash=content_hash,
                        size_bytes=size,
                        content=content,
                        disk_path=None,
                    )
                    in_memory_bytes += size
                else:
                    disk_path = self._write_disk_file(task_dir, index, content)
                    record = _StoredFileRecord(
                        file_name=file_name,
                        mime_type=mime_type,
                        content_hash=content_hash,
                        size_bytes=size,
                        content=None,
                        disk_path=disk_path,
                    )
                new_records.append(record)
        except Exception:
            # 半写批次不留痕：清理已写入的磁盘文件后原样抛出
            self._remove_dir_quietly(task_dir)
            raise
        with self._lock:
            self._records[task_id] = new_records
        return list(new_records)

    def load(self, task_id: str) -> list[StoredTaskFile]:
        """读取整批文件：内存命中直接返回，磁盘兜底的记录按需读回字节。"""
        with self._lock:
            records = list(self._records.get(task_id, ()))
        loaded: list[StoredTaskFile] = []
        for record in records:
            if record.content is not None:
                content = record.content
            elif record.disk_path is not None:
                content = record.disk_path.read_bytes()
            else:
                # 防御：记录既无内存也无磁盘引用，按文件缺失如实失败
                raise EasyFillError(
                    CODE_FILE_UNREADABLE,
                    "来源文件暂存已失效，请重新上传",
                    status_code=400,
                    retryable=False,
                    details={"file_name": record.file_name},
                )
            loaded.append(
                StoredTaskFile(
                    file_name=record.file_name, mime_type=record.mime_type, content=content
                )
            )
        return loaded

    def remove(self, task_id: str) -> None:
        """清空指定任务的暂存（内存索引 + 磁盘目录），幂等。"""
        with self._lock:
            self._records.pop(task_id, None)
        self._remove_dir_quietly(self._task_dir(task_id))

    def clear(self) -> None:
        """清空全部暂存：仅供测试隔离使用。"""
        with self._lock:
            self._records.clear()

    # ---- 内部工具 -----------------------------------------------------------

    def _task_dir(self, task_id: str) -> Path:
        """任务磁盘目录：task_id 白名单校验（防路径注入），根目录惰性创建。"""
        if not _TASK_ID_PATTERN.fullmatch(task_id):
            raise ValueError(f"非法任务目录标识: {task_id!r}")
        return self._disk_root / task_id

    @staticmethod
    def _write_disk_file(task_dir: Path, index: int, content: bytes) -> Path:
        """把单份文件字节写入 <task_dir>/<零填充序号>.bin 并返回路径。"""
        task_dir.mkdir(parents=True, exist_ok=True)
        disk_path = task_dir / f"{index:06d}.bin"
        disk_path.write_bytes(content)
        return disk_path

    @staticmethod
    def _remove_dir_quietly(task_dir: Path) -> None:
        """尽力清理任务磁盘目录：清理失败只记警告（不阻断主流程）。"""
        shutil.rmtree(task_dir, ignore_errors=True)


# 进程级共享暂存（router 消费；测试经 reset_task_file_store 重定向到临时目录）
_task_file_store: TaskFileStore | None = None
_store_lock = threading.Lock()


def get_task_file_store() -> TaskFileStore:
    """取进程级任务文件暂存（惰性创建，默认磁盘兜底根目录 backend/data/tmp）。"""
    global _task_file_store
    with _store_lock:
        if _task_file_store is None:
            _task_file_store = TaskFileStore()
        return _task_file_store


def reset_task_file_store(disk_root: str | Path | None = None) -> None:
    """重建进程级暂存：清空内存索引并可重定向磁盘根目录（仅供测试隔离）。"""
    global _task_file_store
    with _store_lock:
        _task_file_store = TaskFileStore(disk_root)


# ============================================================================
# GenerationRunner 协议：生成执行器注入面（步骤 8 以 LangGraph 实现替换）
# ============================================================================


@dataclass(frozen=True)
class GenerationContext:
    """生成执行上下文（GenerationRunner 的输入契约，步骤 8 消费）。

    prompt 为提示词原文——只存在于请求处理栈内存并随本上下文传递给执行器；
    执行器契约禁止将其写入任何日志/检查点/持久层。

    event_sink【SSE 流式改造批次步骤 4】：可选事件出口——由后台执行段把
    任务总线适配注入（status/delta 经工作流转发进事件流）；回调对象只在
    执行线程栈内存中传递，与 prompt 同列禁止写入任何日志/检查点/持久层。
    默认 None 表示无事件消费方，执行器保持非流式行为。
    """

    task_id: str
    task_type: str
    analysis_version: int
    prompt: str
    provider_binding: dict[str, str]
    request_id: str
    event_sink: Callable[[str, dict[str, Any]], None] | None = None


@dataclass(frozen=True)
class GenerationOutput:
    """生成执行结果（GenerationRunner 的输出契约）。

    artifact_meta 由执行器按产物正文计算（content_hash/character_count），
    服务层会做一致性复核，不一致归一 PROVIDER_INVALID_OUTPUT。
    """

    markdown: str
    artifact_meta: GenerationArtifactMeta


@runtime_checkable
class GenerationRunner(Protocol):
    """生成执行器协议：输入任务上下文与适配产物，输出 Markdown 与产物元数据。

    步骤 4 波次的两个实现：
    - 默认 ``MockBackedGenerationRunner``（包装 Mock Provider 确定性生成）；
    - 测试注入的 FakeGenerationRunner（各测试文件内定义）；
    步骤 8 以 LangGraph 五节点工作流实现替换（router 注入点不变）。
    失败语义：抛 EasyFillError（PROVIDER_TIMEOUT/PROVIDER_INVALID_OUTPUT 等），
    服务层负责把任务转入 failed 并透传错误。
    """

    def run(
        self, context: GenerationContext, adapted_files: Sequence[AdaptedFile]
    ) -> GenerationOutput: ...


class _MockMarkdownResult(BaseModel):
    """Mock Provider structured_generate 的响应 Schema（只取 markdown 字段）。"""

    markdown: str


def build_artifact_meta(markdown: str) -> GenerationArtifactMeta:
    """按产物正文计算元数据（指纹与字符数）：响应载荷与执行器输出的同口径。"""
    return GenerationArtifactMeta(
        artifact_type="markdown",
        content_hash=hashlib.sha256(markdown.encode("utf-8")).hexdigest(),
        character_count=len(markdown),
    )


class MockBackedGenerationRunner:
    """默认生成执行器：包装 Mock Provider 的确定性生成语义。

    输出明示"Mock 演示口径"（见 mock.py build_generation_markdown），不冒充
    真实模型；Mock 的失败注入标记（文件名含"模拟AI超时"等）在此链路同样
    生效，供契约测试与 E2E 复现失败路径。
    """

    def __init__(self, provider: MockProvider | None = None) -> None:
        self._provider = provider if provider is not None else MockProvider()

    def run(
        self, context: GenerationContext, adapted_files: Sequence[AdaptedFile]
    ) -> GenerationOutput:
        # 载荷只携带生成所需最小字段：来源文件名清单、提示词、版本与任务标识
        payload: dict[str, Any] = {
            "task_id": context.task_id,
            "prompt": context.prompt,
            "analysis_version": context.analysis_version,
            "sources": [{"file_name": adapted.file_name} for adapted in adapted_files],
        }
        result = self._provider.structured_generate(
            operation="generate",
            payload=payload,
            response_schema=_MockMarkdownResult,
        )
        markdown = result.markdown
        return GenerationOutput(markdown=markdown, artifact_meta=build_artifact_meta(markdown))


def build_default_generation_runner() -> GenerationRunner:
    """构造默认生成执行器（router 在无注入时使用；步骤 8 替换注入源）。"""
    return MockBackedGenerationRunner()


# ============================================================================
# 上传整批校验（能力声明对照 + 服务端累计大小防线）
# ============================================================================


def _supported_mime_set(capabilities: ProviderCapabilities) -> frozenset[str]:
    """能力声明的 MIME 白名单归一化（剥参数/小写），与适配层分派键同口径。"""
    return frozenset(normalize_mime_type(mime) for mime in capabilities.supported_mime_types)


def validate_upload_batch(
    files: Sequence[tuple[str, str, bytes]], capabilities: ProviderCapabilities
) -> None:
    """整批原子校验：任一失败即抛错，此时既不暂存也不流转状态。

    校验顺序（先整批后逐文件，错误信息只含净化文件名与数字，无正文无路径）：
    1. 空批次 → INVALID_REQUEST（请求形状问题，非文件问题）；
    2. 数量超过 max_files_per_request（声明为 None 表示不限制）；
    3. 累计大小超过服务端整批防线 TASK_UPLOAD_TOTAL_MAX_BYTES；
    4. 逐文件：文件名缺失/无效、内容为空、单文件超过 max_file_bytes、
       MIME 不在能力白名单。
    """
    if not files:
        raise EasyFillError(
            CODE_INVALID_REQUEST,
            FILES_REQUIRED_MESSAGE,
            status_code=400,
            retryable=False,
            details={"reason": "files_required"},
        )

    max_files = capabilities.max_files_per_request
    if max_files is not None and len(files) > max_files:
        raise EasyFillError(
            CODE_FILE_UNSUPPORTED,
            FILE_COUNT_EXCEEDED_MESSAGE,
            status_code=400,
            retryable=False,
            details={
                "reason": "file_count_exceeded",
                "max_files": max_files,
                "file_count": len(files),
            },
        )

    total_bytes = sum(len(content) for _, _, content in files)
    if total_bytes > TASK_UPLOAD_TOTAL_MAX_BYTES:
        raise EasyFillError(
            CODE_FILE_UNSUPPORTED,
            TOTAL_SIZE_EXCEEDED_MESSAGE,
            status_code=400,
            retryable=False,
            details={
                "reason": "total_size_exceeded",
                "max_total_bytes": TASK_UPLOAD_TOTAL_MAX_BYTES,
                "total_bytes": total_bytes,
            },
        )

    supported = _supported_mime_set(capabilities)
    max_file_bytes = capabilities.max_file_bytes
    for file_name, mime_type, content in files:
        safe_name = sanitize_file_name(file_name)
        if not file_name.strip() or not safe_name.strip():
            raise EasyFillError(
                CODE_INVALID_REQUEST,
                INVALID_FILE_NAME_MESSAGE,
                status_code=400,
                retryable=False,
                details={"reason": "invalid_file_name"},
            )
        if not content:
            raise EasyFillError(
                CODE_FILE_UNREADABLE,
                EMPTY_FILE_MESSAGE,
                status_code=400,
                retryable=False,
                details={"file_name": safe_name},
            )
        if max_file_bytes is not None and len(content) > max_file_bytes:
            raise EasyFillError(
                CODE_FILE_UNSUPPORTED,
                FILE_SIZE_EXCEEDED_MESSAGE,
                status_code=400,
                retryable=False,
                details={
                    "file_name": safe_name,
                    "max_file_bytes": max_file_bytes,
                    "size_bytes": len(content),
                },
            )
        if normalize_mime_type(mime_type) not in supported:
            raise EasyFillError(
                CODE_FILE_UNSUPPORTED,
                FILE_UNSUPPORTED_MESSAGE,
                status_code=400,
                retryable=False,
                details={"file_name": safe_name},
            )


# ============================================================================
# TaskService：五端点业务编排
# ============================================================================


class TaskService:
    """任务模块编排服务：创建/上传/生成/状态/取消，全部经状态机推进。

    依赖注入（可脱离 Flask 单测）：
    - session_factory：持久层会话工厂（router 从应用配置解析）；
    - file_store：任务文件暂存（默认进程级共享单例）；
    - runner：GenerationRunner（None → 执行段惰性取默认 Mock 执行器）；
    - execution：进程级 GenerationExecutionService（router 从 app.extensions
      注入——TaskService 每请求构造，执行器表/总线表必须进程级单例；trigger
      同步段触达执行服务前会显式校验非空，防"每请求各建一套"的静默退化）。
    """

    def __init__(
        self,
        session_factory: sessionmaker[Session],
        *,
        file_store: TaskFileStore | None = None,
        runner: GenerationRunner | None = None,
        execution: GenerationExecutionService | None = None,
    ) -> None:
        self._tasks = RemoteTaskRepository(session_factory)
        self._file_store = file_store if file_store is not None else get_task_file_store()
        self._runner = runner
        self._execution = execution

    # ---- 创建（含幂等与重跑版本语义） ---------------------------------------

    def create_task(
        self,
        user_id: str,
        *,
        client_task_id: str,
        task_type: str,
        file_set_hash: str,
        prompt: str | None,
        runtime: ProviderRuntime,
    ) -> dict[str, Any]:
        """创建任务：generate 必带提示词；指纹一致幂等命中，指纹变化重跑新版本。

        - generate 且提示词 trim 后为空 → 400 INVALID_REQUEST（reason=prompt_required）；
        - (client_task_id, file_set_hash, prompt_hash) 与既有任务完全一致 →
          返回既有任务（idempotent=True，analysis_version 不变）；
        - client_task_id 相同但指纹对变化 → 同一任务行重开新 Analysis Version
          （analysis_version+1、状态回 created、Binding 按当前激活重固定、
          旧版本暂存文件清空），对应前端"重新提问产生新版本"链路。
        """
        normalized_prompt = _normalized_prompt(prompt)
        if task_type == TASK_TYPE_GENERATE and not normalized_prompt:
            raise EasyFillError(
                CODE_INVALID_REQUEST,
                PROMPT_REQUIRED_MESSAGE,
                status_code=400,
                retryable=False,
                details={"reason": "prompt_required"},
            )
        # 原文在此之后只剩指纹：prompt 变量不再进入任何持久化/日志路径
        prompt_hash = hash_prompt(normalized_prompt) if normalized_prompt else None

        existing = self._tasks.find_by_client_task(user_id, client_task_id)
        if (
            existing is not None
            and existing.file_set_hash == file_set_hash
            and existing.prompt_hash == prompt_hash
        ):
            return _created_payload(existing, idempotent=True)

        if existing is not None:
            restarted = self._tasks.restart_version(
                existing.id,
                file_set_hash=file_set_hash,
                prompt_hash=prompt_hash,
                analysis_version=existing.analysis_version + 1,
                provider_id=runtime.binding.provider_id,
                model_id=runtime.binding.model_id,
                adapter_version=runtime.binding.adapter_version,
                capability_version=runtime.binding.capability_version,
            )
            assert restarted is not None, "幂等预检任务必须存在"
            # 旧版本暂存文件与新版本输入指纹不再对应，立即清空
            self._file_store.remove(restarted.id)
            return _created_payload(restarted, idempotent=False)

        task = self._tasks.create(
            user_id=user_id,
            client_task_id=client_task_id,
            provider_id=runtime.binding.provider_id,
            model_id=runtime.binding.model_id,
            adapter_version=runtime.binding.adapter_version,
            capability_version=runtime.binding.capability_version,
            file_set_hash=file_set_hash,
            task_type=task_type,
            prompt_hash=prompt_hash,
        )
        return _created_payload(task, idempotent=False)

    # ---- 来源文件整批上传 ---------------------------------------------------

    def upload_files(
        self,
        user_id: str,
        task_id: str,
        *,
        uploads: Sequence[tuple[str, str, bytes]],
        runtime: ProviderRuntime,
    ) -> dict[str, Any]:
        """整批原子接收来源文件：全部校验通过才暂存并流转 files_received。

        允许从 created / files_received 重传（调整材料重试）；
        终态与 generating 拒绝（状态机 409）。任一文件校验失败整批拒绝，
        任务状态与暂存内容保持不变。
        """
        task = self._owned_task(task_id, user_id)
        ensure_transition(task.status, STATUS_FILES_RECEIVED)
        validate_upload_batch(uploads, runtime.capabilities)

        records = self._file_store.store(task_id, uploads)
        self._tasks.update_status(task_id, status=STATUS_FILES_RECEIVED, error_code=None)
        return {
            "task_id": task_id,
            "status": STATUS_FILES_RECEIVED,
            "file_count": len(records),
            "files": [
                {
                    "file_name": record.file_name,
                    "mime_type": normalize_mime_type(record.mime_type),
                    "size_bytes": record.size_bytes,
                    "content_hash": record.content_hash,
                }
                for record in records
            ],
        }

    # ---- 生成触发（202 受理 + 后台执行，SSE 流式改造批次步骤 2） ----------------

    def trigger_generation(
        self, user_id: str, task_id: str, *, prompt: str, request_id: str
    ) -> dict[str, Any]:
        """触发生成：三重校验 → 置 generating → 提交后台执行体 → 返回 202 载荷。

        - 仅服务 task_type=generate（form_fill → 409，填表链路阶段 6 落地）；
        - 服务端不存提示词原文：本请求重新提交的 prompt trim 后 hash 须与
          创建时落库的 prompt_hash 一致，不一致 400（reason=prompt_mismatch）；
        - 状态机要求 files_received（容量复核已移除，上传完成即可生成）；
        - 受理后立即返回 GenerationAcceptedData 同构载荷（router 以 202 返回），
          执行段（适配 → runner.run → 产物校验 → 终态落库 → 清暂存）在
          easyfill-gen 后台线程运行，产物经 SSE done 事件推送；
        - 幂等口径（主会话裁决）：任务在 generating 且执行器确实在跑 → 重复
          触发幂等返回同一 202 载荷（不派生新版本/新执行）；completed 再触发
          仍 409——"重新执行"走任务重建的 restart_version 路径（创建端既有
          语义），ensure_transition 终态封闭保证本口径，本步骤不开新迁移。
        """
        task = self._owned_task(task_id, user_id)
        if task.task_type != TASK_TYPE_GENERATE:
            raise EasyFillError(
                CODE_TASK_INVALID_STATE,
                GENERATE_FOR_FORM_FILL_MESSAGE,
                status_code=409,
                retryable=False,
                details={"current_status": task.status, "task_type": task.task_type},
            )

        normalized_prompt = _normalized_prompt(prompt)
        if not normalized_prompt:
            raise EasyFillError(
                CODE_INVALID_REQUEST,
                PROMPT_REQUIRED_MESSAGE,
                status_code=400,
                retryable=False,
                details={"reason": "prompt_required"},
            )
        if hash_prompt(normalized_prompt) != task.prompt_hash:
            raise EasyFillError(
                CODE_INVALID_REQUEST,
                PROMPT_MISMATCH_MESSAGE,
                status_code=400,
                retryable=False,
                details={"reason": "prompt_mismatch"},
            )

        # 执行服务必须由 router 注入进程级单例：缺失即编程错误，fail-fast
        # 好过"每请求各建一套执行器表"的静默退化（幂等语义会悄然失效）
        if self._execution is None:
            raise RuntimeError(
                "GenerationExecutionService 未注入：trigger_generation 需要"
                "进程级执行服务（由 router 从 app.extensions 注入）"
            )

        # 幂等受理：任务已在 generating 且执行器在跑 → 直接返回同一 202 载荷。
        # generating 但执行器不在跑（如进程崩溃遗留）不在此列，落到下方状态机
        # generating→generating 非法迁移按 409 拒绝（重启恢复随步骤 6 落地）。
        if task.status == STATUS_GENERATING and self._execution.is_running(task_id):
            return _accepted_payload(task)

        # 容量复核已移除：error_code 未恢复失败的守卫随容量失败态一并退役
        # （failed 为终态仅可取消，非终态任务不再携带未恢复错误码）。
        ensure_transition(task.status, STATUS_GENERATING)
        self._tasks.update_status(task_id, status=STATUS_GENERATING, error_code=None)

        # 原文只随本上下文进入执行线程栈（闭包持有至执行结束），任何日志/
        # 检查点/持久层都不得出现原文
        context = GenerationContext(
            task_id=task.id,
            task_type=task.task_type,
            analysis_version=task.analysis_version,
            prompt=normalized_prompt,
            provider_binding={
                "provider_id": task.provider_id,
                "model_id": task.model_id,
                "adapter_version": task.adapter_version,
                "capability_version": task.capability_version,
            },
            request_id=request_id,
        )
        # meta 事件载荷：replayed 是订阅投递期属性（SSE 层步骤 5 在回放投递时
        # 覆写为 True），入缓冲时固定 False 保证载荷自 birth 即契约合规
        meta_payload = {
            "request_id": request_id,
            "task_id": task.id,
            "analysis_version": task.analysis_version,
            "provider": {"provider_id": task.provider_id, "model_id": task.model_id},
            "replayed": False,
        }
        self._execution.submit(
            task_id=task.id,
            meta_payload=meta_payload,
            segment=lambda bus: self._execute_generation_segment(bus, context=context),
        )
        return _accepted_payload(task)

    def _execute_generation_segment(
        self, bus: GenerationEventBus, *, context: GenerationContext
    ) -> dict[str, Any]:
        """后台执行段（在 easyfill-gen 线程运行，非 HTTP 请求栈）。

        原 trigger_generation 的内联执行段整体搬入：适配 → runner.run →
        产物一致性校验 → failed/completed 落库 → 清空暂存 → 返回 done 事件
        载荷（与旧同步响应 GenerationResultData 同构）。

        异常口径（执行服务把异常包装为终态事件）：
        - EasyFillError → 任务转 failed（error_code 落库）后原样抛出 → error 事件；
        - 协作取消信号（GenerationCancelledError）→ 直接穿透（cancelled 终态
          已由取消端点落库，执行段不改写）→ cancelled 事件；
        - 未归一异常 → 任务转 failed(INTERNAL_ERROR) 后归一为 EasyFillError
          抛出 → error 事件。后台线程没有 HTTP 栈兜底，任何异常都必须转化为
          可见失败，不允许任务卡死在 generating（计划 §2.3 失败可见）。

        bus 参数是步骤 4 的 event_sink 注入点：本方法把 bus 的发布函数适配为
        工作流事件出口——四节点 status 与模型 delta 经它进入任务总线（status
        在工作流真实到达节点时发布；delta 的 seq 由总线按分配序号填充）。
        注入只增加事件流，三重校验/状态流转/产物校验等既有逻辑零变更。
        """
        runner = self._runner if self._runner is not None else build_default_generation_runner()

        def _sink(event: str, data: dict[str, Any]) -> None:
            # 事件出口 → 任务总线适配：delta 走 publish_delta 专用通道（seq 由
            # 总线分配，调用方无法预知），其余事件经通用 publish 按冻结模型
            # fail-fast 校验。出口异常由工作流侧（节点/守卫钩子）捕获告警，
            # 这里不做二次吞错——保持适配层薄且可观测。
            if event == "delta":
                bus.publish_delta(data["text"])
            else:
                bus.publish(event, data)

        try:
            # 适配也纳入失败保护【容量复核移除后】：FILE_* 适配失败（空白/损坏
            # 文件）会把任务转 failed 并落错误码——复核移除后适配在生成期执行，
            # 若不加保护任务会卡死在 generating（终态不可达）。
            adapted = self._adapt_stored_files(context.task_id)
            # 事件出口只随执行线程栈进入 runner（闭包持有 bus 至执行结束），
            # 不落入任何日志/检查点/持久层
            output = runner.run(replace(context, event_sink=_sink), adapted)
            # 输出校验（最小口径）：产物非空 + 元数据与正文一致，防御执行器缺陷
            if not output.markdown.strip():
                raise EasyFillError(
                    CODE_PROVIDER_INVALID_OUTPUT,
                    GENERATION_OUTPUT_INVALID_MESSAGE,
                    status_code=502,
                    retryable=False,
                )
            expected_meta = build_artifact_meta(output.markdown)
            if (
                output.artifact_meta.content_hash != expected_meta.content_hash
                or output.artifact_meta.character_count != expected_meta.character_count
            ):
                raise EasyFillError(
                    CODE_PROVIDER_INVALID_OUTPUT,
                    GENERATION_OUTPUT_INVALID_MESSAGE,
                    status_code=502,
                    retryable=False,
                )
        except EasyFillError as error:
            # 生成失败：任务转 failed 并落脱敏错误码（状态写库经仓储按调用开
            # 独立 session，不复用请求栈会话）
            self._tasks.update_status(context.task_id, status=STATUS_FAILED, error_code=error.code)
            raise
        except Exception as error:
            if is_generation_cancelled(error):
                # 协作取消穿透：cancelled 终态由取消端点保证，不在此改写状态
                raise
            # 未归一异常（执行器契约之外的缺陷）：如实记录堆栈（日志不含提示词
            # 原文与产物正文）并归一为 INTERNAL_ERROR——任务必须落终态
            _logger.exception("生成执行段未归一异常：task=%s", context.task_id)
            self._tasks.update_status(
                context.task_id, status=STATUS_FAILED, error_code=CODE_INTERNAL_ERROR
            )
            raise EasyFillError(
                CODE_INTERNAL_ERROR,
                INTERNAL_ERROR_MESSAGE,
                status_code=500,
                retryable=True,
            ) from error

        self._tasks.update_status(context.task_id, status=STATUS_COMPLETED, error_code=None)
        # 生成完成后来源文件不再需要：清空暂存（内存 + 磁盘兜底目录）
        self._file_store.remove(context.task_id)
        return {
            "result": {
                "task_id": context.task_id,
                "status": STATUS_COMPLETED,
                "analysis_version": context.analysis_version,
                "markdown": output.markdown,
                "artifact_meta": output.artifact_meta.model_dump(),
            }
        }

    # ---- 状态查询 / 取消 ----------------------------------------------------

    def get_status(self, user_id: str, task_id: str) -> dict[str, Any]:
        """脱敏状态视图：状态/指纹/绑定四元组，无提示词原文、无文件内容、无路径。"""
        task = self._owned_task(task_id, user_id)
        return _status_payload(task)

    def cancel_task(self, user_id: str, task_id: str) -> dict[str, Any]:
        """取消任务：任意状态可取消（completed → 409；cancelled 幂等成功）。

        取消同时清空该任务的暂存文件（内存 + 磁盘兜底目录）；Provider 临时
        引用清理登记属步骤 8 工作流职责，本波次不涉及。
        """
        task = self._owned_task(task_id, user_id)
        ensure_cancel_transition(task.status)
        if task.status != STATUS_CANCELLED:
            self._tasks.update_status(task_id, status=STATUS_CANCELLED, error_code=None)
        self._file_store.remove(task_id)
        return {"task_id": task.id, "status": STATUS_CANCELLED}

    # ---- 内部工具 -----------------------------------------------------------

    def _owned_task(self, task_id: str, user_id: str) -> RemoteTask:
        """按 id 读取并做所有权守卫：不存在 → 404，他人任务 → 403。"""
        task = self._tasks.find_by_id(task_id)
        if task is None:
            raise EasyFillError(
                CODE_TASK_NOT_FOUND,
                TASK_NOT_FOUND_MESSAGE,
                status_code=404,
                retryable=False,
            )
        if task.user_id != user_id:
            raise EasyFillError(
                CODE_FORBIDDEN,
                FORBIDDEN_MESSAGE,
                status_code=403,
                retryable=False,
            )
        return task

    def _adapt_stored_files(self, task_id: str) -> list[AdaptedFile]:
        """读取暂存并逐文件即时适配：产物只活在本次请求栈（步骤 8 会按版本重算）。"""
        return [
            # 声明侧走轻量适配【R4 双重适配性能修复】：本侧产物只供工作流
            # adapt_source_files 节点做一致性守卫（比对 file_name + content_hash，
            # 不消费多模态产物），因此跳过 pdf 页渲染与 docx/xlsx 嵌入图提取
            # ——多模态产物由权威侧（工作流节点默认模式）唯一生成，避免每份
            # 扫描件约 100ms/页的渲染与 zip 级提取在两条链路上各跑一遍。
            adapt_source_file(
                file.file_name, file.mime_type, file.content, include_multimodal=False
            )
            for file in self._file_store.load(task_id)
        ]


# ---- 载荷构造（ORM → 可 JSON 化字典；只含脱敏字段） ---------------------------


def _binding_payload(task: RemoteTask) -> dict[str, str]:
    """Provider Binding 四元组载荷（创建后固定不变）。"""
    return {
        "provider_id": task.provider_id,
        "model_id": task.model_id,
        "adapter_version": task.adapter_version,
        "capability_version": task.capability_version,
    }


def _accepted_payload(task: RemoteTask) -> dict[str, Any]:
    """POST /api/tasks/{id}/generate 的 202 受理载荷（GenerationAcceptedData 同构）。

    只表示"生成已受理并在后台执行"；正文与产物元数据改由 stream_path 指向的
    SSE 端点以 done 事件携带（SSE 流式改造批次冻结契约）。
    """
    return {
        "task_id": task.id,
        "status": STATUS_GENERATING,
        "stream_path": f"/api/tasks/{task.id}/events",
        "analysis_version": task.analysis_version,
    }


def _created_payload(task: RemoteTask, *, idempotent: bool) -> dict[str, Any]:
    """POST /api/tasks 成功载荷（新建与幂等命中共用形状）。"""
    return {
        "task_id": task.id,
        "client_task_id": task.client_task_id,
        "status": task.status,
        "task_type": task.task_type,
        "analysis_version": task.analysis_version,
        "file_set_hash": task.file_set_hash,
        "prompt_hash": task.prompt_hash,
        "provider_binding": _binding_payload(task),
        "idempotent": idempotent,
        "created_at": task.created_at.isoformat(),
    }


def _status_payload(task: RemoteTask) -> dict[str, Any]:
    """GET /api/tasks/{id} 成功载荷（脱敏状态视图）。"""
    return {
        "task_id": task.id,
        "client_task_id": task.client_task_id,
        "status": task.status,
        "task_type": task.task_type,
        "analysis_version": task.analysis_version,
        "error_code": task.error_code,
        "prompt_hash": task.prompt_hash,
        "file_set_hash": task.file_set_hash,
        "provider_binding": _binding_payload(task),
        "created_at": task.created_at.isoformat(),
        "updated_at": task.updated_at.isoformat(),
    }
