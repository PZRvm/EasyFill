"""任务模块业务编排：状态机、任务文件暂存、生成执行器协议与六端点编排。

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
- 生成执行经注入的 ``GenerationRunner`` 协议：本波次默认包装 Mock Provider
  的确定性生成（输出自明"Mock 演示口径"，不冒充真实模型），步骤 8 以
  LangGraph 工作流实现替换注入；产物 Markdown 只经响应返回，服务端不留档。
"""

import hashlib
import logging
import re
import shutil
import threading
from collections.abc import Sequence
from dataclasses import dataclass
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
from src.api.tasks.service.capacity_service import (
    CAPACITY_EXCEEDED_MESSAGE,
    build_capacity_budget,
)
from src.config import BACKEND_ROOT
from src.errors import (
    CODE_CONTEXT_CAPACITY_EXCEEDED,
    CODE_FILE_UNREADABLE,
    CODE_FILE_UNSUPPORTED,
    CODE_FORBIDDEN,
    CODE_INVALID_REQUEST,
    CODE_PROVIDER_INVALID_OUTPUT,
    CODE_TASK_INVALID_STATE,
    CODE_TASK_NOT_FOUND,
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
GENERATE_AFTER_ERROR_MESSAGE = "任务存在未恢复的错误，请重新上传并复核容量后再生成"


# ============================================================================
# 状态机：纯函数转移表（阶段 5 步骤 4 冻结子集）
# ============================================================================

# 状态值域（remote_task.status 列；初始 created，终态 completed/failed/cancelled）
STATUS_CREATED = "created"
STATUS_FILES_RECEIVED = "files_received"
STATUS_CAPACITY_CHECKED = "capacity_checked"
STATUS_GENERATING = "generating"
STATUS_COMPLETED = "completed"
STATUS_FAILED = "failed"
STATUS_CANCELLED = "cancelled"

TASK_STATUSES: frozenset[str] = frozenset(
    {
        STATUS_CREATED,
        STATUS_FILES_RECEIVED,
        STATUS_CAPACITY_CHECKED,
        STATUS_GENERATING,
        STATUS_COMPLETED,
        STATUS_FAILED,
        STATUS_CANCELLED,
    }
)

# 转移表（方向冻结）：
# - 主链：created → files_received → capacity_checked → generating → completed/failed；
# - files_received 与 capacity_checked → files_received：允许整批重传（客户端
#   调整材料后重试的自环/回退边；capacity 失败停在 capacity_checked 失败态后，
#   唯一前进方式就是重传再复核）；
# - completed 为纯终态（取消/任何前进均拒绝）；failed 仅允许取消（重跑经创建
#   端点的"指纹变化 → 新 Analysis Version"路径，不走状态机回退）；
# - cancelled 终态：重复取消幂等成功（不经转移表，由 ensure_cancel_transition 处理）。
ALLOWED_TRANSITIONS: dict[str, frozenset[str]] = {
    STATUS_CREATED: frozenset({STATUS_FILES_RECEIVED, STATUS_CANCELLED}),
    STATUS_FILES_RECEIVED: frozenset(
        {STATUS_CAPACITY_CHECKED, STATUS_FILES_RECEIVED, STATUS_CANCELLED}
    ),
    STATUS_CAPACITY_CHECKED: frozenset(
        {STATUS_GENERATING, STATUS_FILES_RECEIVED, STATUS_CANCELLED}
    ),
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

# 安全余量推导：ProviderCapabilities（骨架 §7）尚无原生 safety_margin 声明位，
# 取 max_output 的 1/8（向下取整）作为确定性保守余量；能力声明扩展出原生
# 字段后改由声明值直接覆盖。
_SAFETY_MARGIN_DIVISOR = 8


@dataclass(frozen=True)
class CapacityCapability:
    """容量精算消费的能力三字段（满足 capacity_service.ProviderCapabilityLike）。"""

    max_context: int
    max_output: int
    safety_margin: int


@dataclass(frozen=True)
class ProviderRuntime:
    """一次任务操作所需的 Provider 快照：固定 Binding + 能力声明 + 精算能力。"""

    binding: ProviderBinding
    capabilities: ProviderCapabilities
    capacity: CapacityCapability


def _capacity_capability_from(capabilities: ProviderCapabilities) -> CapacityCapability:
    """由能力声明构造精算三字段（safety_margin 按 1/8 max_output 推导）。"""
    return CapacityCapability(
        max_context=capabilities.max_context,
        max_output=capabilities.max_output,
        safety_margin=capabilities.max_output // _SAFETY_MARGIN_DIVISOR,
    )


def resolve_provider_runtime(database_path: str | Path | None) -> ProviderRuntime:
    """解析当前 Provider 运行时快照（每请求由 router 调用一次）。

    兜底口径（计划冻结）：无激活配置、或激活行能力未定稿（max_context/
    max_output 非正，如 School 占位被激活）时，统一回退 Mock Provider——
    Mock 输出自明"演示口径"，不会冒充真实后端；Binding 与能力同源取自
    同一描述符，保证创建时固定的四元组与校验/精算能力一致。
    """
    status = load_active_status(database_path)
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
    return ProviderRuntime(
        binding=binding,
        capabilities=capabilities,
        capacity=_capacity_capability_from(capabilities),
    )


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
    """

    task_id: str
    task_type: str
    analysis_version: int
    prompt: str
    provider_binding: dict[str, str]
    request_id: str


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


@dataclass(frozen=True)
class _CapacityAdaptedFile:
    """适配产物 → 容量精算消费面的桥接值对象。

    波次 3 并行交付的接口口径差异：步骤 5 的 ``AdaptedFile`` 字段名为
    ``text``，而步骤 6 冻结的 capacity_service ``AdaptedFileLike`` 协议消费
    ``adapted_text``——两文件本波次均禁改，故在此做一次零语义变化的字段
    映射（生成执行器仍消费原始 AdaptedFile，容量精算消费本视图）。
    """

    file_name: str
    adapted_text: str
    content_hash: str


def _to_capacity_view(adapted: AdaptedFile) -> _CapacityAdaptedFile:
    """把适配产物映射为容量精算协议视图（字段一一对应，无内容改写）。"""
    return _CapacityAdaptedFile(
        file_name=adapted.file_name,
        adapted_text=adapted.text,
        content_hash=adapted.content_hash,
    )


def _capacity_exceeded_details(budget: Any) -> dict[str, int]:
    """构造容量超限 422 的预算摘要：全部数字键，与 capacity_service 明细同形。"""
    return {
        "file_count": budget.file_count,
        "total_input_tokens": budget.total_input_tokens,
        "reserved_output_tokens": budget.reserved_output_tokens,
        "safety_margin_tokens": budget.safety_margin_tokens,
        "total_required_tokens": budget.total_required_tokens,
        "context_limit_tokens": budget.context_limit_tokens,
        "remaining_tokens": budget.remaining_tokens,
        "exceeded_tokens": -budget.remaining_tokens,
    }


# ============================================================================
# TaskService：六端点业务编排
# ============================================================================


class TaskService:
    """任务模块编排服务：创建/上传/容量/生成/状态/取消，全部经状态机推进。

    依赖注入（可脱离 Flask 单测）：
    - session_factory：持久层会话工厂（router 从应用配置解析）；
    - file_store：任务文件暂存（默认进程级共享单例）；
    - runner：GenerationRunner（None → generate 时惰性取默认 Mock 执行器）。
    """

    def __init__(
        self,
        session_factory: sessionmaker[Session],
        *,
        file_store: TaskFileStore | None = None,
        runner: GenerationRunner | None = None,
    ) -> None:
        self._tasks = RemoteTaskRepository(session_factory)
        self._file_store = file_store if file_store is not None else get_task_file_store()
        self._runner = runner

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

        允许从 created / files_received / capacity_checked 重传（调整材料重试）；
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

    # ---- 容量复核 -----------------------------------------------------------

    def check_capacity(
        self, user_id: str, task_id: str, *, runtime: ProviderRuntime
    ) -> dict[str, Any]:
        """容量精算：逐文件即时适配（产物不持久化）→ 预算明细 + 状态流转。

        - 通过：files_received → capacity_checked（清除历史错误码），返回
          CapacityBudget 明细（200）；
        - 超限：任务停在 capacity_checked 失败态（error_code=CONTEXT_CAPACITY_
          EXCEEDED 落库）并抛 422（details 为纯数字预算摘要）——模型调用前
          阻断，generate 会被状态机与 error_code 守卫双重拒绝；
        - 适配失败（FILE_*）与无法精算（CONTEXT_CHECK_FAILED）原样透传，
          任务留在 files_received（重传可恢复），不落错误码。
        """
        task = self._owned_task(task_id, user_id)
        ensure_transition(task.status, STATUS_CAPACITY_CHECKED)

        adapted = self._adapt_stored_files(task_id)
        # 精算消费协议视图（AdaptedFileLike.adapted_text）；产物本身不持久化
        budget = build_capacity_budget(
            adapted_files=[_to_capacity_view(item) for item in adapted],
            capabilities=runtime.capacity,
        )
        if budget.passed:
            self._tasks.update_status(task_id, status=STATUS_CAPACITY_CHECKED, error_code=None)
            return budget.model_dump()

        # 容量失败：先落"capacity_checked 失败态"再抛错，保证状态可见可恢复
        self._tasks.update_status(
            task_id, status=STATUS_CAPACITY_CHECKED, error_code=CODE_CONTEXT_CAPACITY_EXCEEDED
        )
        raise EasyFillError(
            CODE_CONTEXT_CAPACITY_EXCEEDED,
            CAPACITY_EXCEEDED_MESSAGE,
            status_code=422,
            retryable=False,
            details=_capacity_exceeded_details(budget),
        )

    # ---- 生成触发 -----------------------------------------------------------

    def trigger_generation(
        self, user_id: str, task_id: str, *, prompt: str, request_id: str
    ) -> dict[str, Any]:
        """触发生成：类型/指纹/状态三重校验 → 执行器 → completed（含 Markdown）。

        - 仅服务 task_type=generate（form_fill → 409，填表链路阶段 6 落地）；
        - 服务端不存提示词原文：本请求重新提交的 prompt trim 后 hash 须与
          创建时落库的 prompt_hash 一致，不一致 400（reason=prompt_mismatch）；
        - 状态机要求 capacity_checked 且无未恢复错误码（容量失败任务在此被
          阻断，模型调用前守卫）；
        - 执行器抛 EasyFillError → 任务转 failed（error_code 落库）后透传；
          成功 → completed、清空暂存文件，Markdown 与产物元数据经响应返回。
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
        if task.error_code is not None:
            # 容量失败等未恢复错误：先重传+复核容量，不允许直接进入生成
            raise EasyFillError(
                CODE_TASK_INVALID_STATE,
                GENERATE_AFTER_ERROR_MESSAGE,
                status_code=409,
                retryable=False,
                details={"current_status": task.status, "error_code": task.error_code},
            )
        ensure_transition(task.status, STATUS_GENERATING)
        self._tasks.update_status(task_id, status=STATUS_GENERATING, error_code=None)

        adapted = self._adapt_stored_files(task_id)
        context = GenerationContext(
            task_id=task.id,
            task_type=task.task_type,
            analysis_version=task.analysis_version,
            # 原文只随本上下文进入执行器请求栈，出栈即回收
            prompt=normalized_prompt,
            provider_binding={
                "provider_id": task.provider_id,
                "model_id": task.model_id,
                "adapter_version": task.adapter_version,
                "capability_version": task.capability_version,
            },
            request_id=request_id,
        )
        runner = self._runner if self._runner is not None else build_default_generation_runner()
        try:
            output = runner.run(context, adapted)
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
            # 生成失败：任务转 failed 并落脱敏错误码，异常透传给错误处理器
            self._tasks.update_status(task_id, status=STATUS_FAILED, error_code=error.code)
            raise

        self._tasks.update_status(task_id, status=STATUS_COMPLETED, error_code=None)
        # 生成完成后来源文件不再需要：清空暂存（内存 + 磁盘兜底目录）
        self._file_store.remove(task_id)
        return {
            "task_id": task.id,
            "status": STATUS_COMPLETED,
            "analysis_version": task.analysis_version,
            "markdown": output.markdown,
            "artifact_meta": output.artifact_meta.model_dump(),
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
            adapt_source_file(file.file_name, file.mime_type, file.content)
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
