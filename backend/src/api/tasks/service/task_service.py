"""任务模块业务编排：状态机、任务文件暂存、生成/分析执行器协议与端点编排。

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
  模型下容量门禁不再有意义，图片类材料无法估算），files_received 后
  直接进入 generate；
- 填表分析触发（阶段 6 步骤 4/8）：analyze 受理段与 generate 同模式——
  类型/状态机/声明/prompt 指纹四重校验通过后置 analyzing、提交后台执行体
  并返回 202；执行段（声明侧轻量适配 → 填表工作流 → 产物复核 → analyzed
  落库 → 清暂存）在 generation_execution 的 easyfill-gen 后台线程运行，
  字段决策经 SSE done 事件携带（填表流不发布 delta），服务端唯一决策
  留档位是该版本 analyzed 检查点的 field_decisions_json；
- 字段草稿触发（风险字段 AI 草稿批次步骤 2，2026-09-06）：form_fill +
  analyzed 守卫、检查点字段命中守卫与并发仲裁（同字段幂等 202 / 异字段
  409）通过后提交 easyfill-gen 执行段——材料过境暂存 → 轻量适配 →
  status(adapt_inputs) → 载荷组装 → status(generate_output) →
  structured_generate_stream 逐 delta 转发 → done{FieldDraftResultData}，
  finally 清过境暂存；全程零状态迁移、零新增持久化（总线事件即全部痕迹，
  草稿失败不改任务状态——草稿是建议不是答案，最终经人工确认保存）；
- 人工审核提交收口（阶段 7 步骤 3）：resume 是 analyzed|completed 填表
  任务的确认出口——归属/类型/状态/版本四重守卫 + 对该版本 analyzed 检查点
  的字段集合复核（field_id 集合完全一致，不信任客户端自述）通过后，落
  resumed 检查点（``user_input_json`` 列的首个写入方：fields 裸列表 +
  output 产物事实，不含来源正文/提示词/完整决策快照）并经状态机唯一新增
  边 analyzed → completed 收口（检查点与状态更新同一事务原子提交，事务内
  重读任务行防并发取消被覆盖）；幂等重发同载荷零写入直接返回同一 200（短路
  不依赖任务行状态，同时覆盖"检查点已落、状态未更"的崩溃窗口残留），
  completed 携新输入再确认 append 新检查点仍 200，并发撞检查点唯一约束时
  按等价短路/重算序号容错、不以裸 500 收场。Excel 写入在客户端完成
  （PRD §3.3），本链路不触碰 Provider 与执行服务、无 markdown 产物语义，
  日志与 request_summary 只落计数与标识、不落字段值。
"""

import base64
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
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, sessionmaker

from src.agent.adaptation.embedded_images import (
    MAX_EMBEDDED_IMAGE_BYTES,
    MAX_TOTAL_IMAGE_BYTES,
)
from src.agent.adaptation.markitdown_adapter import (
    FILE_UNSUPPORTED_MESSAGE,
    AdaptedFile,
    adapt_source_file,
    normalize_mime_type,
)
from src.agent.providers.base import (
    LLMProvider,
    ProviderCapabilities,
    StreamDelta,
    StreamFinal,
)
from src.agent.providers.mock import MockProvider
from src.agent.providers.registry import ProviderBinding, ProviderRegistry
from src.api.provider.service import load_active_status
from src.api.tasks.schema.analysis import (
    ANALYSIS_OUTPUT_SCHEMA_VERSION,
    AnalysisFieldDecision,
    AnalysisResultData,
    FormSchemaData,
    SourceDeclaration,
)
from src.api.tasks.schema.field_draft import (
    FieldDraftModelOutput,
    FieldDraftRequest,
    FieldDraftResultData,
)
from src.api.tasks.schema.generation import GenerationArtifactMeta
from src.api.tasks.schema.resume import ResumeTriggerData
from src.api.tasks.schema.task_io import TASK_TYPE_FORM_FILL, TASK_TYPE_GENERATE
from src.api.tasks.service.generation_execution import (
    GenerationEventBus,
    GenerationExecutionService,
    is_generation_cancelled,
)
from src.api.tasks.service.temporary_file_service import (
    StagedFileEntry,
    TemporaryFileService,
)
from src.config import BACKEND_ROOT, DevConfig
from src.errors import (
    CODE_FILE_UNREADABLE,
    CODE_FILE_UNSUPPORTED,
    CODE_FORBIDDEN,
    CODE_FORM_SCHEMA_INVALID,
    CODE_INTERNAL_ERROR,
    CODE_INVALID_REQUEST,
    CODE_PROVIDER_INVALID_OUTPUT,
    CODE_SOURCE_FILE_REQUIRED,
    CODE_TARGET_FILE_REQUIRED,
    CODE_TASK_INVALID_STATE,
    CODE_TASK_NOT_FOUND,
    INTERNAL_ERROR_MESSAGE,
    EasyFillError,
)
from src.persistence.db import with_transaction
from src.persistence.models import RemoteTask, WorkflowCheckpoint, beijing_now
from src.persistence.repositories import RemoteTaskRepository, WorkflowCheckpointRepository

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

# 填表分析链路的对外固定脱敏文案（阶段 6 步骤 4 启用；契约测试断言的稳定值，
# 不含提示词原文、文件内容与任何路径）
ANALYZE_FOR_GENERATE_MESSAGE = "分析端点只服务填表任务（task_type=form_fill）"
FORM_SCHEMA_UNSUPPORTED_VERSION_MESSAGE = "表单声明版本不受支持，请升级客户端后重试"
TARGET_NOT_FOUND_MESSAGE = "目标表未在本批上传文件中找到"
TARGET_NOT_XLSX_MESSAGE = "目标表必须是 .xlsx 工作簿文件"
TARGET_NAME_AMBIGUOUS_MESSAGE = "目标表文件名在本批上传中出现多次，请调整文件名后重新上传"
SOURCES_MISMATCH_MESSAGE = "来源文件声明与上传文件不一致，请核对后重试"

# 风险字段 AI 草稿链路的对外固定脱敏文案（草稿批次步骤 2；错误码零新增——
# 全部复用既有 INVALID_REQUEST / TASK_INVALID_STATE / PROVIDER_*，契约测试
# 断言的稳定值，不含材料内容与草稿正文）
FIELD_DRAFT_FOR_GENERATE_MESSAGE = "字段草稿只服务填表任务（task_type=form_fill）"
FIELD_DRAFT_NOT_ANALYZED_MESSAGE = "字段草稿要求任务已完成分析（analyzed）"
FIELD_NOT_IN_DECISIONS_MESSAGE = "目标字段不在本版本分析决策中"
FIELD_DRAFT_IN_PROGRESS_MESSAGE = "另一字段的草稿正在生成，请等待完成后再试"
FIELD_DRAFT_STREAM_FINAL_MISSING_MESSAGE = "草稿流式输出缺少有效的终态结果"
FIELD_DRAFT_OUTPUT_INVALID_MESSAGE = "草稿结果为空或与请求字段不一致"

# 人工审核提交（resume）链路的对外固定脱敏文案（阶段 7 步骤 3；错误码零新增
# ——全部复用既有 TASK_INVALID_STATE / INVALID_REQUEST / FORBIDDEN /
# TASK_NOT_FOUND，契约测试断言的稳定值，不含字段值、来源正文与提示词）
RESUME_FOR_GENERATE_MESSAGE = "确认提交只服务填表任务（task_type=form_fill）"
RESUME_STATE_MESSAGE = "确认提交要求任务处于分析完成或已确认状态"
RESUME_VERSION_MISMATCH_MESSAGE = "分析版本与任务当前版本不一致，请刷新后重试"
RESUME_FIELDS_MISMATCH_MESSAGE = "提交的字段集合与分析决策不一致，请刷新审核数据后重试"

# resume 检查点的 workflow_state 冻结值（阶段 7 步骤 3）：该行是
# ``workflow_checkpoint.user_input_json`` 列的首个写入方（fields 裸列表 +
# output 产物事实）。与 graph.py 的 CHECKPOINT_ANALYZED 同口径以字面量 +
# 注释锚定（graph 只读复用本模块的协议与常量，反向 import 会成环）。
RESUME_CHECKPOINT_STATE = "resumed"

# resume 追加写入的最大尝试次数（M1 并发容错）：并发 resume 撞检查点唯一约束
# uq_workflow_checkpoint_task_version_step（MySQL 1062）时——等价载荷按幂等
# 短路收尾、异载荷按当前最大序号重算 +1 重试。本地单用户后端下双发已是
# 极端场景，连续 3 次撞号视为异常并发密度，IntegrityError 如实上抛。
_RESUME_APPEND_MAX_ATTEMPTS = 3

# MySQL 重复键错误码（pymysql IntegrityError.orig.args 首元素）：用于把
# "检查点唯一约束撞号"与其他完整性异常（外键等）区分开，后者不做容错吞并
_MYSQL_DUPLICATE_ENTRY_CODE = 1062


# ============================================================================
# 状态机：纯函数转移表（阶段 5 步骤 4 冻结子集；阶段 6 步骤 4 扩展填表分支）
# ============================================================================

# 状态值域（remote_task.status 列；初始 created，终态 completed/failed/cancelled；
# analyzing/analyzed 为阶段 6 填表分支：analyzed 是非终态暂停点，阶段 7 resume 消费）
STATUS_CREATED = "created"
STATUS_FILES_RECEIVED = "files_received"
STATUS_GENERATING = "generating"
STATUS_ANALYZING = "analyzing"
STATUS_ANALYZED = "analyzed"
STATUS_COMPLETED = "completed"
STATUS_FAILED = "failed"
STATUS_CANCELLED = "cancelled"

TASK_STATUSES: frozenset[str] = frozenset(
    {
        STATUS_CREATED,
        STATUS_FILES_RECEIVED,
        STATUS_GENERATING,
        STATUS_ANALYZING,
        STATUS_ANALYZED,
        STATUS_COMPLETED,
        STATUS_FAILED,
        STATUS_CANCELLED,
    }
)

# 转移表（方向冻结）：
# - 生成主链：created → files_received → generating → completed/failed（容量复核
#   已按产品决策移除，2026-09：上传完成即允许直接生成）；
# - 填表分支（阶段 6 步骤 4）：files_received → analyzing → analyzed|failed，
#   analyzed 为非终态暂停点；阶段 7 步骤 3 建立唯一前进边 analyzed → completed
#   （经人工审核 resume 收口——写入在客户端完成，服务端只收口），既有取消边
#   保持不变；
# - files_received → files_received：允许整批重传（客户端调整材料后重试的
#   自环边）；
# - completed 为纯终态（取消/任何前进均拒绝；resume 的 completed 再确认是
#   幂等/追加检查点语义，不经转移表）；failed 仅允许取消（重跑经创建端点的
#   "指纹变化 → 新 Analysis Version"路径，不走状态机回退）；
# - cancelled 终态：重复取消幂等成功（不经转移表，由 ensure_cancel_transition 处理）。
ALLOWED_TRANSITIONS: dict[str, frozenset[str]] = {
    STATUS_CREATED: frozenset({STATUS_FILES_RECEIVED, STATUS_CANCELLED}),
    STATUS_FILES_RECEIVED: frozenset(
        {STATUS_GENERATING, STATUS_ANALYZING, STATUS_FILES_RECEIVED, STATUS_CANCELLED}
    ),
    STATUS_GENERATING: frozenset({STATUS_COMPLETED, STATUS_FAILED, STATUS_CANCELLED}),
    STATUS_ANALYZING: frozenset({STATUS_ANALYZED, STATUS_FAILED, STATUS_CANCELLED}),
    STATUS_ANALYZED: frozenset({STATUS_CANCELLED, STATUS_COMPLETED}),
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
# AnalysisRunner 协议：填表分析执行器注入面（阶段 6 步骤 8 以填表工作流实现）
# ============================================================================


@dataclass(frozen=True)
class AnalysisContext:
    """填表分析执行上下文（AnalysisRunner 的输入契约，步骤 8 消费）。

    安全口径与 GenerationContext 同源：prompt 为提示词原文（填表选填，空串
    表示未携带），只存在于请求处理栈内存并随本上下文传递给执行器，执行器
    契约禁止将其写入任何日志/检查点/持久层；form_schema 为客户端构建、经
    router 层 Pydantic（AnalyzeTriggerData）复核的写入白名单快照（服务端
    不再重复模型层校验）；declared_sources 为受理时通过暂存一一对应校验的
    来源声明（source_id ↔ file_name）。
    """

    task_id: str
    task_type: str
    analysis_version: int
    prompt: str
    provider_binding: dict[str, str]
    request_id: str
    form_schema: FormSchemaData
    target_file_name: str
    declared_sources: tuple[SourceDeclaration, ...]
    # 事件出口【阶段 6 步骤 8】：与 GenerationContext.event_sink 同语义——由
    # 后台执行段把任务总线适配注入（status 经工作流在真实到达节点时发布）；
    # 回调对象只在执行线程栈内存中传递，与 prompt 同列禁止写入任何日志/
    # 检查点/持久层；None 表示无事件消费方（执行器保持非事件行为）
    event_sink: Callable[[str, dict[str, Any]], None] | None = None


@dataclass(frozen=True)
class AnalysisOutput:
    """填表分析执行结果（AnalysisRunner 的输出契约，步骤 8 消费）。

    result 为经结构化输出校验器的字段决策载荷（AnalysisResultData 同构）；
    由步骤 8 的执行段经产物复核后随 SSE done 事件携带（填表流不发布 delta）。
    """

    result: AnalysisResultData


@runtime_checkable
class AnalysisRunner(Protocol):
    """填表分析执行器协议：输入分析上下文与适配产物，输出字段决策。

    阶段 6 步骤 4 只冻结协议与注入缝（router 经应用配置
    ``TASKS_ANALYSIS_RUNNER`` 注入，与生成的 ``TASKS_GENERATION_RUNNER``
    同模式）；步骤 8 以填表工作流实现替换（verify → adapt →
    analyze_direct_context → validate）。失败语义与 GenerationRunner 一致：
    抛 EasyFillError（PROVIDER_TIMEOUT/PROVIDER_INVALID_OUTPUT 等），服务层
    负责把任务转入 failed 并透传错误。
    """

    def run(
        self, context: AnalysisContext, adapted_files: Sequence[AdaptedFile]
    ) -> AnalysisOutput: ...


# ============================================================================
# 字段草稿执行上下文与并发仲裁登记（风险字段 AI 草稿批次步骤 2）
# ============================================================================


@dataclass(frozen=True)
class FieldDraftContext:
    """字段草稿执行上下文（闭包随执行段进入 easyfill-gen 线程栈）。

    - field_label/field_required 是 analyzed 检查点决策快照事实（服务端权威，
      不采信客户端自述展示事实）；max_length/data_type/generative 是客户端
      本地 Form Schema 才有的声明约束（可空，未上送即不携带）；
    - uploads 为 multipart 重传的来源材料副本——analyzed 后服务端零材料留存
      （分析成功即清暂存），草稿材料经本上下文过境：只活在请求栈与执行线程
      栈，禁入任何日志/检查点/持久层，执行结束随暂存清理一并丢弃；
    - 无自由文本指令字段：提示由服务端以字段事实 + 声明约束组装，杜绝提示
      注入面（计划 §2.2 冻结取舍）。
    """

    task_id: str
    analysis_version: int
    field_id: str
    field_label: str
    field_required: bool
    max_length: int | None
    data_type: str | None
    generative: bool | None
    request_id: str
    provider_binding: dict[str, str]
    uploads: tuple[tuple[str, str, bytes], ...]


# 草稿在跑登记说明（AI 草稿批次审查修复 L3，2026-09-06）：并发仲裁的事实源
# 是 GenerationExecutionService 的 _field_drafts（task_id → (field_id, request_id)，
# 原子 claim/release 原语）。为什么不读总线 meta：meta 载荷是冻结契约
# GenerationStreamMeta（extra=forbid，无 field_id 键），计划契约点 B 明确
# "fieldId↔流的绑定来自 202 载荷与推送包装，不扩 meta"——字段绑定只能以
# 执行服务侧登记承载；归属 app 级实例（多 app 测试天然隔离，取代旧模块级
# 全局 + reset 钩子）。


# 总载荷护栏丢弃图片时的诚实标注行（与 generate_output / analyze_direct_context
# 的同名私有格式逐字同源——三处均为模块私有无法提取公共函数，以注释锚定关系）
def _image_budget_note(image_names: list[str]) -> str:
    """组装"图片实际未附上"的诚实标注单行文本。"""
    joined = "、".join(image_names)
    return f"（说明：因请求总载荷上限，以下图片实际未附上：{joined}）"


# 顶层图片文件进入多模态分片的 MIME 前缀判定（与 analyze/generate 节点同口径）
_IMAGE_MIME_PREFIX = "image/"


# ---- 填表声明校验（纯函数；错误只含净化文件名，无正文无路径） ------------------

# xlsx 的规范 MIME（目标表类型判定；与 markitdown_adapter 支持集同源，此处
# 不 import 私有常量 _XLSX_MIME_TYPE，避免跨模块耦合内部命名）
TARGET_XLSX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def _is_xlsx_declaration(file_name: str, mime_type: str) -> bool:
    """目标表类型判定：扩展名 .xlsx 且规范 MIME 为 xlsx（双口径都须满足）。"""
    normalized_mime = normalize_mime_type(mime_type)
    return file_name.lower().endswith(".xlsx") and normalized_mime == TARGET_XLSX_MIME_TYPE


def _ensure_sources_match_staging(
    sources: Sequence[SourceDeclaration],
    staged: Sequence[StoredTaskFile],
    target_file_name: str,
) -> None:
    """来源声明与暂存一一对应校验（受理侧守卫，不信任客户端自述）。

    口径（阶段 6 计划 §5 步骤 4 冻结）：暂存无角色区分，analyze 以 file_name
    声明来源；声明的每个 file_name 必须存在于"暂存减目标表"，且"暂存减
    目标表"的全部文件都必须被声明（多、少、声明内重名均 400
    SOURCE_FILE_REQUIRED，details 携带净化文件名列表）。
    """
    declared_names = [source.file_name for source in sources]
    staged_source_names = [
        stored.file_name for stored in staged if stored.file_name != target_file_name
    ]
    if len(declared_names) != len(set(declared_names)):
        raise EasyFillError(
            CODE_SOURCE_FILE_REQUIRED,
            SOURCES_MISMATCH_MESSAGE,
            status_code=400,
            retryable=False,
            details={
                "reason": "duplicate_source_file_name",
                "file_names": [sanitize_file_name(name) for name in declared_names],
            },
        )
    staged_set = set(staged_source_names)
    missing = [name for name in declared_names if name not in staged_set]
    if missing:
        raise EasyFillError(
            CODE_SOURCE_FILE_REQUIRED,
            SOURCES_MISMATCH_MESSAGE,
            status_code=400,
            retryable=False,
            details={
                "reason": "declared_source_not_found",
                "missing": [sanitize_file_name(name) for name in missing],
            },
        )
    declared_set = set(declared_names)
    undeclared = [name for name in staged_source_names if name not in declared_set]
    if undeclared:
        raise EasyFillError(
            CODE_SOURCE_FILE_REQUIRED,
            SOURCES_MISMATCH_MESSAGE,
            status_code=400,
            retryable=False,
            details={
                "reason": "undeclared_staged_files",
                "unexpected": [sanitize_file_name(name) for name in undeclared],
            },
        )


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
    """任务模块编排服务：创建/上传/生成/分析/状态/取消，全部经状态机推进。

    依赖注入（可脱离 Flask 单测）：
    - session_factory：持久层会话工厂（router 从应用配置解析）；
    - file_store：任务文件暂存（默认进程级共享单例）；
    - runner：GenerationRunner（None → 执行段惰性取默认 Mock 执行器）；
    - execution：进程级 GenerationExecutionService（router 从 app.extensions
      注入——TaskService 每请求构造，执行器表/总线表必须进程级单例；trigger
      同步段触达执行服务前会显式校验非空，防"每请求各建一套"的静默退化）；
    - analysis_runner：AnalysisRunner（阶段 6 步骤 4 的注入缝，router 经应用
      配置 ``TASKS_ANALYSIS_RUNNER`` 注入；步骤 8 的执行段消费它组装执行体，
      本波次 trigger_analysis 只受理不执行，该依赖仅保留构造位）。
    """

    def __init__(
        self,
        session_factory: sessionmaker[Session],
        *,
        file_store: TaskFileStore | None = None,
        runner: GenerationRunner | None = None,
        execution: GenerationExecutionService | None = None,
        analysis_runner: AnalysisRunner | None = None,
    ) -> None:
        self._tasks = RemoteTaskRepository(session_factory)
        # 会话工厂留存【草稿批次步骤 2】：草稿执行段按任务 Binding 解析 Provider
        # 需要 ProviderRegistry（其构造消费会话工厂）——与仓储同源，不另建连接
        self._session_factory = session_factory
        # 检查点仓储【阶段 6 步骤 9】：get_status 的 analysis_result 恢复通道
        # 按需读取该（任务，分析版本）最近 analyzed 检查点的决策快照——与任务
        # 仓储同源 session_factory，不新增构造参数（既有调用方零改动）
        self._checkpoints = WorkflowCheckpointRepository(session_factory)
        self._file_store = file_store if file_store is not None else get_task_file_store()
        # 临时文件台账编排（阶段 8 步骤 4）：登记/清理/摘要统一委托，本模块
        # 只挂钩子；与暂存共用同一 file_store，物理清理口径单一
        self._temporary_files = TemporaryFileService(session_factory, file_store=self._file_store)
        self._runner = runner
        self._execution = execution
        self._analysis_runner = analysis_runner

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
            # 旧版本暂存文件与新版本输入指纹不再对应，立即清空（台账行随任务
            # 暂存一并收口——阶段 8 步骤 4 清理入口收敛单点）
            self._cleanup_task_files(restarted.id)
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
        # 阶段 8 步骤 4：整批接收成功后登记临时文件台账行（provider_file_id 由
        # 文件名 + 内容指纹前 16 位派生，TTL 24h；目标表/来源角色在上传期尚未
        # 声明，登记默认值——analyze 受理时按声明校验，远端对象 Provider 接入
        # 时由工作流按声明登记）。重传走整批替换语义（见 register_task_files）
        self._temporary_files.register_task_files(
            remote_task_id=task_id,
            analysis_version=task.analysis_version,
            provider_id=task.provider_id,
            files=[
                StagedFileEntry(file_name=record.file_name, content_hash=record.content_hash)
                for record in records
            ],
        )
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
            # 失败收口清理（阶段 8 步骤 4 盘点结论）：失败重试经任务重建
            # （restart_version 新版本重新上传）而非消费旧暂存，failed 已是
            # 终态——暂存与台账行在此收口，不做"失败留存待重试"的悬挂
            self._cleanup_task_files(context.task_id)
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
            self._cleanup_task_files(context.task_id)
            raise EasyFillError(
                CODE_INTERNAL_ERROR,
                INTERNAL_ERROR_MESSAGE,
                status_code=500,
                retryable=True,
            ) from error

        self._tasks.update_status(context.task_id, status=STATUS_COMPLETED, error_code=None)
        # 生成完成后来源文件不再需要：清空暂存（内存 + 磁盘兜底目录）并收口
        # 台账行（阶段 8 步骤 4 清理入口收敛单点）
        self._cleanup_task_files(context.task_id)
        return {
            "result": {
                "task_id": context.task_id,
                "status": STATUS_COMPLETED,
                "analysis_version": context.analysis_version,
                "markdown": output.markdown,
                "artifact_meta": output.artifact_meta.model_dump(),
            }
        }

    # ---- 填表分析触发（202 受理，阶段 6 步骤 4） ------------------------------

    def trigger_analysis(
        self,
        user_id: str,
        task_id: str,
        *,
        form_schema: FormSchemaData,
        target_file_name: str,
        sources: Sequence[SourceDeclaration],
        prompt: str | None,
        request_id: str,
        output_schema_version: str,
    ) -> dict[str, Any]:
        """触发填表分析：守卫链校验 → 置 analyzing → 返回 202 受理载荷。

        校验链（阶段 6 步骤 4 冻结顺序，任一失败任务保持 files_received 原状）：
        - 任务类型守卫：仅服务 task_type=form_fill（generate → 409）；
        - 幂等受理：任务已在 analyzing 且执行器确实在跑 → 直接返回同一 202
          载荷（与 generate 的既有时序一致）；
        - 状态机校验：files_received 前置（created/analyzing/终态一律 409）；
        - 声明校验：output_schema_version 一致（FORM_SCHEMA_INVALID）、目标表
          在暂存唯一匹配且为 .xlsx、来源声明与"暂存减目标表"一一对应——
          错误只含净化文件名，无正文无路径；form_schema 的结构校验（字段数
          ≤500、字段 ID/source_id 唯一、目标不在来源中）已由 router 层
          Pydantic（AnalyzeTriggerData）复核，此处不再重复；
        - prompt 指纹比对：填表选填——任务未存指纹且请求未携带则放行，其余
          不一致一律 400（复用 generate 的归一与哈希口径）。

        后台执行段（阶段 6 步骤 8）：全部校验通过后组装 AnalysisContext 提交
        generation_execution 后台线程（meta + 节点 status + done/error/cancelled
        事件，不发布 delta），同步段立即返回 202 受理载荷。
        """
        task = self._owned_task(task_id, user_id)
        if task.task_type != TASK_TYPE_FORM_FILL:
            raise EasyFillError(
                CODE_TASK_INVALID_STATE,
                ANALYZE_FOR_GENERATE_MESSAGE,
                status_code=409,
                retryable=False,
                details={"current_status": task.status, "task_type": task.task_type},
            )

        # 幂等受理（与 generate 同口径）：analyzing 且执行器在跑 → 同一 202 载荷。
        # analyzing 但执行器不在跑（如进程重启遗留）不在此列，落到下方状态机
        # analyzing→analyzing 非法迁移按 409 拒绝（重启恢复随步骤 8 落地）。
        if (
            task.status == STATUS_ANALYZING
            and self._execution is not None
            and self._execution.is_running(task_id)
        ):
            return _analysis_accepted_payload(task)

        ensure_transition(task.status, STATUS_ANALYZING)

        # 声明校验 a：模型输出 Schema 版本须与服务端冻结值一致（否则受理即拒，
        # 防止客户端按过期契约解读决策载荷）
        if output_schema_version != ANALYSIS_OUTPUT_SCHEMA_VERSION:
            raise EasyFillError(
                CODE_FORM_SCHEMA_INVALID,
                FORM_SCHEMA_UNSUPPORTED_VERSION_MESSAGE,
                status_code=400,
                retryable=False,
                details={"reason": "unsupported_output_schema"},
            )

        # 声明校验 b：目标表在暂存中唯一匹配且为 .xlsx（0 份缺失 / ≥2 份重名
        # / 类型不符分别归因，details 只携带净化文件名）
        staged = self._file_store.load(task_id)
        target_matches = [stored for stored in staged if stored.file_name == target_file_name]
        if not target_matches:
            raise EasyFillError(
                CODE_TARGET_FILE_REQUIRED,
                TARGET_NOT_FOUND_MESSAGE,
                status_code=400,
                retryable=False,
                details={
                    "reason": "target_not_found",
                    "target_file_name": sanitize_file_name(target_file_name),
                },
            )
        if len(target_matches) > 1:
            raise EasyFillError(
                CODE_INVALID_REQUEST,
                TARGET_NAME_AMBIGUOUS_MESSAGE,
                status_code=400,
                retryable=False,
                details={
                    "reason": "target_name_ambiguous",
                    "target_file_name": sanitize_file_name(target_file_name),
                },
            )
        target_file = target_matches[0]
        if not _is_xlsx_declaration(target_file.file_name, target_file.mime_type):
            raise EasyFillError(
                CODE_TARGET_FILE_REQUIRED,
                TARGET_NOT_XLSX_MESSAGE,
                status_code=400,
                retryable=False,
                details={
                    "reason": "target_not_xlsx",
                    "target_file_name": sanitize_file_name(target_file.file_name),
                },
            )

        # 声明校验 c：来源声明与暂存（除目标表外）一一对应
        _ensure_sources_match_staging(sources, staged, target_file.file_name)

        # prompt 指纹比对：填表选填——任务未携带提示词（prompt_hash 为 None）且
        # 请求归一后为空 → 放行；其余任何不一致（含"任务无指纹但请求携带"）→ 400
        normalized_prompt = _normalized_prompt(prompt)
        if task.prompt_hash is None:
            if normalized_prompt:
                raise EasyFillError(
                    CODE_INVALID_REQUEST,
                    PROMPT_MISMATCH_MESSAGE,
                    status_code=400,
                    retryable=False,
                    details={"reason": "prompt_mismatch"},
                )
        elif hash_prompt(normalized_prompt) != task.prompt_hash:
            raise EasyFillError(
                CODE_INVALID_REQUEST,
                PROMPT_MISMATCH_MESSAGE,
                status_code=400,
                retryable=False,
                details={"reason": "prompt_mismatch"},
            )

        # 全部校验通过才落状态：任一失败任务保持原状（受理原子语义）
        self._tasks.update_status(task_id, status=STATUS_ANALYZING, error_code=None)

        # 执行服务与执行器必须就位（应用工厂默认注入 LangGraph 填表工作流）：
        # fail-fast 好过"受理后永远停在 analyzing"的静默退化
        if self._execution is None:
            raise RuntimeError(
                "GenerationExecutionService 未注入：trigger_analysis 需要"
                "进程级执行服务（由 router 从 app.extensions 注入）"
            )
        if self._analysis_runner is None:
            raise RuntimeError(
                "AnalysisRunner 未注入：trigger_analysis 需要填表分析执行器"
                "（由 router 从应用配置 TASKS_ANALYSIS_RUNNER 注入）"
            )

        # 原文只随本上下文进入执行线程栈（闭包持有至执行结束），任何日志/
        # 检查点/持久层都不得出现原文；声明快照（form_schema/来源）随上下文
        # 进入工作流供载荷组装与校验器复核
        context = AnalysisContext(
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
            form_schema=form_schema,
            target_file_name=target_file.file_name,
            declared_sources=tuple(sources),
        )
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
            segment=lambda bus: self._execute_analysis_segment(bus, context=context),
        )
        return _analysis_accepted_payload(task)

    def _execute_analysis_segment(
        self, bus: GenerationEventBus, *, context: AnalysisContext
    ) -> dict[str, Any]:
        """填表分析后台执行段（在 easyfill-gen 线程运行，非 HTTP 请求栈）。

        结构与生成执行段同构（阶段 6 步骤 8）：声明侧轻量适配 → runner.run
        （LangGraph 填表工作流：verify → adapt → analyze_direct_context →
        validate，节点真实到达时经 event_sink 发 status 事件）→ 产物复核 →
        analyzed 落库（决策检查点由 runner 在 run 内保存）→ 清暂存 → 返回
        done 事件载荷（填表流不发布 delta——结构化决策无逐字渲染语义）。

        异常口径（执行服务把异常包装为终态事件）：
        - EasyFillError → 任务转 failed（error_code 落库）后原样抛出 → error 事件；
        - 协作取消信号 → 直接穿透（cancelled 终态已由取消端点落库）；
        - 未归一异常 → 任务转 failed(INTERNAL_ERROR) 后归一为 EasyFillError
          抛出 → error 事件（后台线程没有 HTTP 栈兜底，不允许卡死在 analyzing）。
        """

        def _sink(event: str, data: dict[str, Any]) -> None:
            # 事件出口 → 任务总线适配：填表流无 delta，其余事件经通用 publish
            # 按联合冻结模型 fail-fast 校验（出口异常由工作流侧捕获告警）
            bus.publish(event, data)

        try:
            adapted = self._adapt_stored_files(context.task_id)
            output = self._analysis_runner.run(replace(context, event_sink=_sink), adapted)
            # 产物复核（最小口径）：决策非空——深度校验（字段集合一致/来源归属/
            # 四状态语义）已由工作流内的 validate_analysis_output 校验器完成
            if not output.result.fields:
                raise EasyFillError(
                    CODE_PROVIDER_INVALID_OUTPUT,
                    GENERATION_OUTPUT_INVALID_MESSAGE,
                    status_code=502,
                    retryable=False,
                )
        except EasyFillError as error:
            self._tasks.update_status(context.task_id, status=STATUS_FAILED, error_code=error.code)
            # 失败收口清理（阶段 8 步骤 4 盘点结论，与生成执行段同口径）：
            # 失败重试经任务重建重新上传，failed 终态即收口时点
            self._cleanup_task_files(context.task_id)
            raise
        except Exception as error:
            if is_generation_cancelled(error):
                # 协作取消穿透：cancelled 终态由取消端点保证，不在此改写状态
                raise
            _logger.exception("填表分析执行段未归一异常：task=%s", context.task_id)
            self._tasks.update_status(
                context.task_id, status=STATUS_FAILED, error_code=CODE_INTERNAL_ERROR
            )
            self._cleanup_task_files(context.task_id)
            raise EasyFillError(
                CODE_INTERNAL_ERROR,
                INTERNAL_ERROR_MESSAGE,
                status_code=500,
                retryable=True,
            ) from error

        self._tasks.update_status(context.task_id, status=STATUS_ANALYZED, error_code=None)
        # 分析完成后目标表与来源不再需要（阶段 6.5 裁决：resume 不依赖暂存）：
        # 清空暂存（内存 + 磁盘兜底目录）并收口台账行（阶段 8 步骤 4）
        self._cleanup_task_files(context.task_id)
        # exclude_none：可选字段不输出 null 键（前端冻结 Zod 为 optional 非
        # nullable，null 键会在契约校验处整载荷被拒——波次 3 登记的偏离 ⑥）
        return {"result": output.result.model_dump(exclude_none=True)}

    # ---- 字段草稿触发（202 受理，风险字段 AI 草稿批次步骤 2） -----------------

    def field_draft(
        self,
        user_id: str,
        task_id: str,
        *,
        request: FieldDraftRequest,
        uploads: Sequence[tuple[str, str, bytes]],
        runtime: ProviderRuntime,
        request_id: str,
    ) -> dict[str, Any]:
        """触发字段草稿生成：守卫链校验 → 提交执行段 → 返回 202 受理载荷。

        守卫链（任一失败任务保持 analyzed 原状——草稿执行零状态迁移）：
        - 归属守卫（404/403）与类型守卫：仅服务 form_fill（generate → 409）；
        - 状态守卫：仅 analyzed——草稿消费该版本检查点决策（label/required
          事实源），未分析/终态任务没有字段事实来源；
        - 字段守卫：field_id 必须命中 analyzed 检查点决策快照（客户端只上送
          约束，不采信其自述展示事实）；
        - 并发仲裁：``execution.is_running`` 时按进程级在跑登记比对字段——
          同字段幂等返回同一 202 载荷（同 request_id/stream_path，客户端绑定
          同一流防错接），异字段 409 TASK_INVALID_STATE（reason=
          field_draft_in_progress）；
        - 材料校验：validate_upload_batch 复用（空批次/超量/超限/MIME 白名单
          外一律 400，任一失败整批拒绝）。

        受理后提交 easyfill-gen 执行段（meta 与 generate/analyze 同形制——
        复用 GenerationStreamMeta 冻结模型，不自造键），同步段返回
        FieldDraftAcceptedData 同构载荷；任务状态不迁移，总线事件是草稿执行
        的唯一痕迹（计划 §2.3：草稿是建议不是答案）。
        """
        task = self._owned_task(task_id, user_id)
        if task.task_type != TASK_TYPE_FORM_FILL:
            raise EasyFillError(
                CODE_TASK_INVALID_STATE,
                FIELD_DRAFT_FOR_GENERATE_MESSAGE,
                status_code=409,
                retryable=False,
                details={"current_status": task.status, "task_type": task.task_type},
            )
        if task.status != STATUS_ANALYZED:
            raise EasyFillError(
                CODE_TASK_INVALID_STATE,
                FIELD_DRAFT_NOT_ANALYZED_MESSAGE,
                status_code=409,
                retryable=False,
                details={
                    "current_status": task.status,
                    "reason": "field_draft_requires_analyzed",
                },
            )

        # 字段守卫：读该（任务，分析版本）最近 analyzed 检查点决策快照取事实
        decision = self._find_field_decision(task, request.field_id)

        # 执行服务必须由 router 注入进程级单例：缺失即编程错误，fail-fast
        # 好过"每请求各建一套执行器表"的静默退化（与 trigger_generation 同口径）
        if self._execution is None:
            raise RuntimeError(
                "GenerationExecutionService 未注入：field_draft 需要进程级执行服务"
                "（由 router 从 app.extensions 注入）"
            )

        # 并发仲裁·快路径（AI 草稿批次审查修复 M1）：已有占用按字段分流——
        # 同字段幂等返回同一 202 载荷（同 request_id，不派生新执行），异字段
        # 409。守卫链已保证 analyzed，占用只可能来自另一场草稿；快路径非原子，
        # 只为把幂等/409 提前到材料校验前，并发窗口的最终裁决在下方原子 claim。
        running = self._execution.field_draft_binding(task_id)
        if running is not None:
            if running[0] == request.field_id:
                return _field_draft_accepted_payload(task, running[0], running[1])
            raise EasyFillError(
                CODE_TASK_INVALID_STATE,
                FIELD_DRAFT_IN_PROGRESS_MESSAGE,
                status_code=409,
                retryable=False,
                details={
                    "reason": "field_draft_in_progress",
                    "field_id": request.field_id,
                },
            )

        validate_upload_batch(uploads, runtime.capabilities)

        # 上下文只随闭包进入执行线程栈：材料字节与字段事实禁入日志/检查点/持久层
        context = FieldDraftContext(
            task_id=task.id,
            analysis_version=task.analysis_version,
            field_id=decision.field_id,
            field_label=decision.label,
            field_required=decision.required,
            max_length=request.max_length,
            data_type=request.data_type,
            generative=request.generative,
            request_id=request_id,
            provider_binding={
                "provider_id": task.provider_id,
                "model_id": task.model_id,
                "adapter_version": task.adapter_version,
                "capability_version": task.capability_version,
            },
            uploads=tuple(uploads),
        )
        # meta 事件载荷与 generate/analyze 完全同形制（GenerationStreamMeta 冻结
        # 模型，无 field_id 键——fieldId↔流绑定由 202 载荷承载，契约点 B）
        meta_payload = {
            "request_id": request_id,
            "task_id": task.id,
            "analysis_version": task.analysis_version,
            "provider": {"provider_id": task.provider_id, "model_id": task.model_id},
            "replayed": False,
        }
        # 原子占用（AI 草稿批次审查修复 M1）：claim 的 setdefault 语义闭合
        # "校验通过→提交"窗口内的同字段并发——先占到的一方提交执行，另一方
        # 按既有占用幂等返回同一 202（绑定同一条流），不再覆盖登记或错接流；
        # 异字段占用 409。submit 自身异常回滚占用，防留下永久占位。
        if not self._execution.claim_field_draft(task.id, (request.field_id, request_id)):
            running = self._execution.field_draft_binding(task.id)
            if running is not None and running[0] == request.field_id:
                return _field_draft_accepted_payload(task, running[0], running[1])
            raise EasyFillError(
                CODE_TASK_INVALID_STATE,
                FIELD_DRAFT_IN_PROGRESS_MESSAGE,
                status_code=409,
                retryable=False,
                details={
                    "reason": "field_draft_in_progress",
                    "field_id": request.field_id,
                },
            )
        try:
            self._execution.submit(
                task_id=task.id,
                meta_payload=meta_payload,
                segment=lambda bus: self._execute_field_draft_segment(bus, context=context),
            )
        except BaseException:
            self._execution.release_field_draft(task.id, (request.field_id, request_id))
            raise
        return _field_draft_accepted_payload(task, request.field_id, request_id)

    def _find_field_decision(self, task: RemoteTask, field_id: str) -> AnalysisFieldDecision:
        """从该版本 analyzed 检查点快照取目标字段决策（label/required 事实源）。

        快照缺失（理论不可达——analyzed 由检查点先行落库保证，_load_analysis_
        result 对损坏快照如实降级为 None）与字段未命中同口径拒绝：客户端请求
        的字段没有决策事实，无法组装草稿提示。
        """
        result = self._load_analysis_result(task)
        if result is not None:
            for field in result.fields:
                if field.field_id == field_id:
                    return field
        raise EasyFillError(
            CODE_INVALID_REQUEST,
            FIELD_NOT_IN_DECISIONS_MESSAGE,
            status_code=400,
            retryable=False,
            details={"reason": "field_not_in_decisions", "field_id": field_id},
        )

    def _execute_field_draft_segment(
        self, bus: GenerationEventBus, *, context: FieldDraftContext
    ) -> dict[str, Any]:
        """字段草稿后台执行段（在 easyfill-gen 线程运行，非 HTTP 请求栈）。

        结构参照 _execute_analysis_segment，但状态姿态相反（计划 §2.3 数据
        原则，本链路的核心差异）：
        - 草稿是建议不是答案：任何失败都不迁移任务状态——remote_task 保持
          analyzed、error_code 不落库、零检查点写入；总线事件（含 error）是
          草稿执行的唯一痕迹，重启后不可恢复（沿用既有 SSE 中断收敛口径）；
        - 材料过境即弃：multipart 材料经 TaskFileStore 暂存仅为复用
          _adapt_stored_files 的统一适配出口（内存预算/磁盘兜底/净化口径），
          执行结束在 finally 清空——analyzed 后服务端零材料留存的姿态不变；
        - 异常口径：EasyFillError 原样抛出（执行服务包装为 error 事件）；未
          归一异常归一 INTERNAL_ERROR 同口径；无协作取消检查——草稿链路无
          取消端点（计划 §2.2 登记的有意取舍），任务被取消时执行体自然跑完、
          结果丢弃。

        事件序：meta（执行服务发布）→ status(adapt_inputs) → status(
        generate_output) → delta×N → done{result: FieldDraftResultData}。材料
        字节、适配正文与草稿增量只进入 Provider 请求栈与总线缓冲，禁止进入
        任何日志/检查点/持久层（与提示词原文同一纪律）。
        """
        try:
            self._file_store.store(context.task_id, context.uploads)
            adapted = self._adapt_stored_files(context.task_id)
            bus.publish(
                "status", {"phase": "adapt_inputs", "started_at": beijing_now().isoformat()}
            )
            payload = self._build_field_draft_payload(context, adapted)
            bus.publish(
                "status",
                {"phase": "generate_output", "started_at": beijing_now().isoformat()},
            )
            final = self._run_field_draft_stream(bus, context, payload)
            return {"result": final.model_dump(exclude_none=True)}
        except Exception as error:
            # 草稿失败不改任务状态（analyzed 保持、error_code 不落库）——与
            # 生成/分析执行段的关键差异：草稿失败客户端可重试，不是任务级失败
            if isinstance(error, EasyFillError):
                raise
            _logger.exception("字段草稿执行段未归一异常：task=%s", context.task_id)
            raise EasyFillError(
                CODE_INTERNAL_ERROR,
                INTERNAL_ERROR_MESSAGE,
                status_code=500,
                retryable=True,
            ) from error
        finally:
            # 过境暂存清理（幂等）+ 在跑登记摘除：执行结束即弃，任务状态零触碰；
            # 登记按值比对摘除，防止误删后续新草稿在受理段写入的登记
            self._file_store.remove(context.task_id)
            self._execution.release_field_draft(
                context.task_id, (context.field_id, context.request_id)
            )

    def _build_field_draft_payload(
        self, context: FieldDraftContext, adapted: Sequence[AdaptedFile]
    ) -> dict[str, Any]:
        """组装草稿载荷：检查点字段事实 + 声明约束 + 来源适配正文与图片分片。

        载荷键形（冻结于草稿批次，Mock/bailian 均按此消费）：
        ``{task_id, analysis_version, field: {field_id, label, required,
        max_length?, data_type?, generative?}, sources: [{file_name, content}],
        images?: [{file_name, data_url}]}``——label/required 是检查点快照事实；
        约束三键只在上送非空时携带（排除 null 键）。

        图片分片口径与 analyze 节点一致：顶层图片（上传序）在前、各文档嵌入图
        随后；单图/总载荷护栏与被弃图诚实标注同口径（复用适配层常量）。本链路
        走 _adapt_stored_files 轻量适配（embedded_images 恒空），嵌入图分派在
        当前实现下为结构对齐的空转——保持与 analyze 节点同构，未来切换权威
        适配时零结构改动。

        安全口径：材料正文与图片字节只随本载荷进入 Provider 请求栈（Mock 进程
        内、百炼 HTTPS 请求体），禁入日志/检查点/持久层。
        """
        field_decl: dict[str, Any] = {
            "field_id": context.field_id,
            "label": context.field_label,
            "required": context.field_required,
        }
        if context.max_length is not None:
            field_decl["max_length"] = context.max_length
        if context.data_type is not None:
            field_decl["data_type"] = context.data_type
        if context.generative is not None:
            field_decl["generative"] = context.generative
        payload: dict[str, Any] = {
            "task_id": context.task_id,
            "analysis_version": context.analysis_version,
            "field": field_decl,
            "sources": [{"file_name": item.file_name, "content": item.text} for item in adapted],
        }
        # 图片分片组装（顶层在前、嵌入随后；护栏与诚实标注同 analyze 口径）
        image_parts: list[dict[str, str]] = []
        attached_image_bytes = 0
        dropped_top_level_names: list[str] = []
        for file_name, mime_type, content in context.uploads:
            normalized_mime = normalize_mime_type(mime_type)
            if not normalized_mime.startswith(_IMAGE_MIME_PREFIX):
                continue
            size = len(content)
            if size > MAX_EMBEDDED_IMAGE_BYTES:
                continue
            if attached_image_bytes + size > MAX_TOTAL_IMAGE_BYTES:
                dropped_top_level_names.append(file_name)
                continue
            attached_image_bytes += size
            image_parts.append(
                {
                    "file_name": file_name,
                    "data_url": (
                        f"data:{normalized_mime};base64,"
                        + base64.b64encode(content).decode("ascii")
                    ),
                }
            )
        for index, document in enumerate(adapted):
            dropped_names: list[str] = []
            for image in document.embedded_images:
                size = len(image.data)
                if size > MAX_EMBEDDED_IMAGE_BYTES:
                    continue
                part_name = f"{document.file_name}#{image.file_name}"
                if attached_image_bytes + size > MAX_TOTAL_IMAGE_BYTES:
                    dropped_names.append(part_name)
                    continue
                attached_image_bytes += size
                image_parts.append(
                    {
                        "file_name": part_name,
                        "data_url": (
                            f"data:{image.mime_type};base64,"
                            + base64.b64encode(image.data).decode("ascii")
                        ),
                    }
                )
            if dropped_names and index < len(payload["sources"]):
                # 被总护栏丢弃的嵌入图在所属文档正文末尾改口（占位符已承诺附上）
                payload["sources"][index]["content"] += "\n" + _image_budget_note(dropped_names)
        if dropped_top_level_names and payload["sources"]:
            # 顶层被弃图统一标注到最后一个来源末尾（无来源则静默，同生成口径）
            payload["sources"][-1]["content"] += "\n" + _image_budget_note(dropped_top_level_names)
        if image_parts:
            payload["images"] = image_parts
        return payload

    def _run_field_draft_stream(
        self,
        bus: GenerationEventBus,
        context: FieldDraftContext,
        payload: dict[str, Any],
    ) -> FieldDraftResultData:
        """调用 Provider 流式通道逐 delta 转发到总线，返回已校验的最终草稿。

        - Provider 按任务固定 Binding 解析（与工作流节点同口径：未注册/版本
          漂移统一 PROVIDER_TASK_BINDING_UNAVAILABLE）；
        - delta 原文逐条转发（不预制不加工；seq 由总线分配，StreamEvent 的
          delta 载荷即 {seq, text}）；
        - Provider 的 response_schema 为模型面 FieldDraftModelOutput（只含
          draft_text——模型不回显信封 ID，真实模型无法可靠复述 UUID）；信封
          FieldDraftResultData 由服务端以执行上下文组装（task_id/field_id 恒与
          请求一致，无需比对模型回显）；流未以 final 收尾归一
          PROVIDER_INVALID_OUTPUT。
        """
        provider = self._resolve_field_draft_provider(context)
        model_final: FieldDraftModelOutput | None = None
        stream = provider.structured_generate_stream(
            operation="field_draft",
            payload=payload,
            response_schema=FieldDraftModelOutput,
        )
        try:
            for event in stream:
                if isinstance(event, StreamFinal):
                    model_final = event.result
                    continue
                if not isinstance(event, StreamDelta):
                    # 防御：协议事件只有 delta|final 两种，未知形状不转发
                    continue
                bus.publish_delta(event.text)
        finally:
            # 中止或耗尽后显式关闭上游流（httpx 连接确定性释放，口径同生成节点）
            close_stream = getattr(stream, "close", None)
            if close_stream is not None:
                close_stream()
        if not isinstance(model_final, FieldDraftModelOutput):
            raise EasyFillError(
                CODE_PROVIDER_INVALID_OUTPUT,
                FIELD_DRAFT_STREAM_FINAL_MISSING_MESSAGE,
                status_code=502,
                retryable=False,
                details={"reason": "stream_final_missing", "field_id": context.field_id},
            )
        # 信封服务端组装（模型面输出不含 ID）：task_id/field_id 恒取执行上下文。
        # 字段级 max_length 在此确定性截断（AI 草稿批次审查修复 L4）：真实模型
        # 对提示词里的长度约束只有自觉、可能超限，截断让 real 与 Mock 口径一致
        # （Mock 构建侧已截断），也避免超限草稿进入人工输入框；max_length ≥ 1
        # 保证截断后非空。
        draft_text = model_final.draft_text
        if context.max_length is not None and len(draft_text) > context.max_length:
            draft_text = draft_text[: context.max_length]
        return FieldDraftResultData(
            task_id=context.task_id,
            field_id=context.field_id,
            draft_text=draft_text,
        )

    def _resolve_field_draft_provider(self, context: FieldDraftContext) -> LLMProvider:
        """按任务固定 Binding 解析草稿调用的 Provider 实例（与工作流同口径）。

        Registry 按次构建（适配器构造无 IO，草稿是低频操作，不值得进程缓存）；
        默认 providers 集合来自 DevConfig（mock 恒可用，bailian 凭据读环境变量
        ——与工作流 runner 的惰性注册表同源，Key 读取位不因配置实例不同而漂移）。
        """
        registry = ProviderRegistry(self._session_factory, config=DevConfig())
        return registry.resolve_binding(ProviderBinding(**context.provider_binding))

    # ---- 状态查询 / 取消 ----------------------------------------------------

    def get_status(self, user_id: str, task_id: str) -> dict[str, Any]:
        """脱敏状态视图：状态/指纹/绑定四元组，无提示词原文、无文件内容、无路径。

        analysis_result 恢复通道（阶段 6 步骤 9）：form_fill 且 analyzed 的任务
        附加该版本最近 analyzed 检查点中的决策快照（SSE done 事件丢失窗口期的
        客户端对账兜底）。_status_payload 保持纯函数——SSE 开流前的归属守卫也
        经过本方法，检查点查询只在命中 form_fill+analyzed 条件时才发起，既有
        消费方与常见路径零额外查询。
        """
        task = self._owned_task(task_id, user_id)
        payload = _status_payload(task)
        if task.task_type == TASK_TYPE_FORM_FILL and task.status == STATUS_ANALYZED:
            result = self._load_analysis_result(task)
            if result is not None:
                # exclude_none 口径（与 SSE done 事件同源，波次 3 登记的偏离 ⑥）：
                # 可选字段不输出 null 键——前端冻结 Zod 为 optional 非 nullable，
                # null 键会在契约校验处整载荷被拒
                payload["analysis_result"] = result.model_dump(exclude_none=True)
        # 临时文件台账摘要（阶段 8 步骤 4）：存在登记行时附加脱敏
        # temporary_files（无行不附加，既有消费方零破坏）；查询与归属守卫
        # 同入口，越权请求在 _owned_task 即被 403 拦截、不会触达本组装
        temporary_files = self._temporary_files.list_summaries(task_id)
        if temporary_files:
            payload["temporary_files"] = temporary_files
        return payload

    def cancel_task(self, user_id: str, task_id: str) -> dict[str, Any]:
        """取消任务：任意状态可取消（completed → 409；cancelled 幂等成功）。

        取消同时清空该任务的暂存文件（内存 + 磁盘兜底目录）并收口台账行
        （阶段 8 步骤 4：清理入口收敛到 cleanup_task 单点，TaskFileStore
        物理清理语义不变）。
        """
        task = self._owned_task(task_id, user_id)
        ensure_cancel_transition(task.status)
        if task.status != STATUS_CANCELLED:
            self._tasks.update_status(task_id, status=STATUS_CANCELLED, error_code=None)
        self._cleanup_task_files(task_id)
        return {"task_id": task.id, "status": STATUS_CANCELLED}

    # ---- 人工审核提交收口（resume，阶段 7 步骤 3） ---------------------------

    def resume_task(
        self,
        user_id: str,
        task_id: str,
        *,
        payload: ResumeTriggerData,
        request_id: str,
    ) -> dict[str, Any]:
        """提交人工审核结果并收口任务：守卫链 → resumed 检查点 → completed。

        守卫链（任一失败零写入，任务保持原状）：
        - 归属守卫：不存在 404 / 他人任务 403（_owned_task 同口径）；
        - 类型守卫：仅服务 form_fill（generate → 409）；
        - 状态守卫：analyzed（首次确认）或 completed（重开审核再确认），其余 409；
        - 版本守卫：payload.analysis_version 必须等于任务当前 Analysis Version（409）；
        - 字段集合复核：对该版本最近 analyzed 检查点决策逐 field_id 比对——集合
          必须完全一致（缺一/多一/决策为空均 400，reason=fields_mismatch），
          白名单事实源在服务端，不信任客户端自述。

        通过后写 resumed 检查点（``user_input_json`` 列的首个写入方：fields
        裸列表 + output 产物事实；不含来源正文、提示词与完整决策快照），再经
        状态机唯一新增边 analyzed → completed 收口。两步写入在同一 session
        事务内原子提交（M1：消除"检查点已落、状态未更"的崩溃半写窗口），
        且事务内先重读任务行校验状态仍为 analyzed|completed——并发取消等
        流转 → 409 整笔回滚零写入。

        幂等与再确认（阶段 7 契约点 2 + M1 放宽）：
        - 该版本最近检查点为 resumed 且存储的 user_input_json 与本次载荷
          等价（fields 按 field_id 排序的规范化形态比对，字段重排视为等价）
          → 直接返回同一 200，不写新检查点。短路不依赖任务行状态——同时
          覆盖"completed 后重发同载荷"与"检查点已落、状态未更"的崩溃窗口
          残留（后者顺带把 analyzed 补收口为 completed，返回载荷不说谎）；
        - completed 但载荷不同（重开审核改值再确认）→ append 新 resumed
          检查点（version = 该（任务，分析版本）既有最大序号 + 1），仍 200；
        - 并发同载荷双提交时后到事务撞检查点唯一约束 → 重读做等价判定：
          等价按幂等短路收尾、真不同输入按当前最大序号重算 +1 重新 append，
          绝不以 IntegrityError 裸 500 收场。

        本链路不触碰 Provider 与执行服务（Excel 写入在客户端完成，服务端只
        收口与留痕）：无 markdown 产物语义、不发布任何总线事件，日志与
        request_summary 只落标识与计数、不落字段值（负向断言约束）。
        """
        task = self._owned_task(task_id, user_id)
        if task.task_type != TASK_TYPE_FORM_FILL:
            raise EasyFillError(
                CODE_TASK_INVALID_STATE,
                RESUME_FOR_GENERATE_MESSAGE,
                status_code=409,
                retryable=False,
                details={"current_status": task.status, "task_type": task.task_type},
            )
        if task.status not in (STATUS_ANALYZED, STATUS_COMPLETED):
            raise EasyFillError(
                CODE_TASK_INVALID_STATE,
                RESUME_STATE_MESSAGE,
                status_code=409,
                retryable=False,
                details={
                    "current_status": task.status,
                    "reason": "resume_requires_analyzed_or_completed",
                },
            )
        if payload.analysis_version != task.analysis_version:
            raise EasyFillError(
                CODE_TASK_INVALID_STATE,
                RESUME_VERSION_MISMATCH_MESSAGE,
                status_code=409,
                retryable=False,
                details={
                    "reason": "analysis_version_mismatch",
                    "current_analysis_version": task.analysis_version,
                    "payload_analysis_version": payload.analysis_version,
                },
            )

        # 字段集合复核：决策事实源是该版本最近 analyzed 检查点（_load_analysis_
        # result 对快照缺失/损坏如实降级为 None——此时决策集合为空，任何非空
        # 载荷都判 fields_mismatch；analyzed 行与检查点由工作流先行落库保证，
        # 该分支只防御漂移，不 500）
        result = self._load_analysis_result(task)
        decision_ids = {field.field_id for field in result.fields} if result is not None else set()
        if {field.field_id for field in payload.fields} != decision_ids:
            raise EasyFillError(
                CODE_INVALID_REQUEST,
                RESUME_FIELDS_MISMATCH_MESSAGE,
                status_code=400,
                retryable=False,
                details={"reason": "fields_mismatch"},
            )

        # 规范化存储形态：fields 按 field_id 排序（客户端重试时的字段重排视为
        # 等价载荷），条目只留 field_id/action/final_value/user_modified 四键 +
        # output 产物事实（审计锚点：文件名 + 内容 Hash）——载荷最小化原则，
        # 来源正文/提示词/完整决策快照禁入 user_input_json
        user_input: dict[str, Any] = {
            "fields": [
                {
                    "field_id": field.field_id,
                    "action": field.action,
                    "final_value": field.final_value,
                    "user_modified": field.user_modified,
                }
                for field in sorted(payload.fields, key=lambda item: item.field_id)
            ],
            "output": {
                "file_name": payload.output.file_name,
                "content_hash": payload.output.content_hash,
            },
        }

        checkpoints = self._checkpoints.list_by_task_version(task.id, task.analysis_version)
        # 幂等短路（M1 放宽口径，不依赖任务行状态）：该（任务，分析版本）最近
        # 检查点（仓储按 version 升序返回，末位即最大序号行）为 resumed 且存储
        # 的 user_input_json 与本次载荷等价（fields 已按 field_id 排序的规范化
        # 形态比对，字段重排视为等价）→ 直接返回同一 200，不追加检查点行。
        # 除既有"completed 后重发同载荷"场景外，重点覆盖崩溃窗口残留：检查点
        # 已落而状态未更（单事务化之前的历史半写）时重试同样短路，不再追加
        # 重复行；completed 且载荷不同 → append 语义照旧（走下方写路径）。
        if checkpoints and self._is_equivalent_resumed(checkpoints[-1], user_input):
            # 状态自愈：短路命中但任务行仍处 analyzed（崩溃窗口残留）时，补走
            # 唯一前进边 analyzed → completed——检查点已证明该次确认被受理，
            # 返回载荷的 status=completed 不对数据库说谎；自愈事务内同样重读
            # 校验状态（并发取消 → 409，与写路径同口径）
            if task.status == STATUS_ANALYZED:
                self._heal_resume_status(task.id)
            return _resume_accepted_payload(task)

        # 写路径（M1 单事务原子提交）：resumed 检查点落库与 analyzed →
        # completed 状态收口合并到同一 session 事务（仓储方法均传入该
        # session，提交/回滚由本层 with_transaction 统一裁决），任一步失败
        # 整体回滚，消除"检查点已落、状态未更"的崩溃窗口；并发同载荷双
        # 提交时后到者撞唯一约束，由 _append_resumed_with_retry 容错收尾。
        next_version = self._append_resumed_with_retry(task, user_input, request_id)
        # 日志只落标识与计数：任务/版本/字段数/检查点序号，不落任何字段值
        # （置于事务提交之后，避免回滚路径留下虚假的"收口完成"日志）
        _logger.info(
            "resume 收口完成：task=%s analysis_version=%s fields=%d checkpoint_version=%d",
            task.id,
            task.analysis_version,
            len(payload.fields),
            next_version,
        )
        return _resume_accepted_payload(task)

    # ---- resume 收口内部工具（M1：事务边界、幂等与并发容错） -----------------

    @staticmethod
    def _is_equivalent_resumed(checkpoint: WorkflowCheckpoint, user_input: dict[str, Any]) -> bool:
        """判定检查点是否为"与本次载荷等价的 resumed 确认"（幂等短路条件）。

        user_input 双方都是规范化形态（存储侧由本链路写入时按 field_id 排序，
        本次侧刚完成同样规范化），字典等值比较与键序无关——字段重排视为等价。
        """
        return (
            checkpoint.workflow_state == RESUME_CHECKPOINT_STATE
            and checkpoint.user_input_json == user_input
        )

    def _require_resumable_fresh(self, task_id: str, session: Session) -> RemoteTask:
        """写事务内重读任务行并校验仍处于可收口状态（D1 去重：heal 与 append
        两路径共用的 cancel 交错防线）。

        任务不存在 → 404；状态已被并发流转出 analyzed|completed（如取消）→
        409 零写入，防止 resume 把已取消任务覆盖为 completed。restart_version
        派生新 Analysis Version 必经 created 态重置，状态校验同时覆盖了分析
        版本漂移（版本漂移时状态必不在合法集），无需重复比对版本列。
        """
        fresh = self._tasks.find_by_id(task_id, session=session)
        if fresh is None:
            raise EasyFillError(
                CODE_TASK_NOT_FOUND,
                TASK_NOT_FOUND_MESSAGE,
                status_code=404,
                retryable=False,
            )
        if fresh.status not in (STATUS_ANALYZED, STATUS_COMPLETED):
            raise EasyFillError(
                CODE_TASK_INVALID_STATE,
                RESUME_STATE_MESSAGE,
                status_code=409,
                retryable=False,
                details={
                    "current_status": fresh.status,
                    "reason": "resume_requires_analyzed_or_completed",
                },
            )
        return fresh

    def _heal_resume_status(self, task_id: str) -> None:
        """幂等短路命中且任务行仍处 analyzed 时的状态补收口（崩溃窗口自愈）。

        单独开一个事务只做状态更新（不追加检查点——等价行已存在）：事务内
        先重读任务行，状态已被并发流转出 analyzed|completed（如取消）→ 409
        零写入；仍是 analyzed → 补走状态机唯一前进边；已 completed → 幂等
        跳过（不重复写状态行）。
        """
        with self._session_factory() as session, with_transaction(session):
            fresh = self._require_resumable_fresh(task_id, session)
            if fresh.status == STATUS_ANALYZED:
                ensure_transition(fresh.status, STATUS_COMPLETED)
                self._tasks.update_status(
                    task_id, status=STATUS_COMPLETED, error_code=None, session=session
                )

    def _append_resumed_with_retry(
        self,
        task: RemoteTask,
        user_input: dict[str, Any],
        request_id: str,
    ) -> int:
        """resumed 检查点 + 状态收口的追加写入（含唯一约束撞号容错），返回序号。

        并发容错语义（M1）：并发 resume 使后提交事务撞
        uq_workflow_checkpoint_task_version_step（事务已被 with_transaction
        整笔回滚）→ 重读最近检查点做等价判定：
        - 等价（并发同载荷）→ 按幂等短路收尾（200，零追加；analyzed 残留时
          自愈状态），绝不让并发同载荷以 IntegrityError 裸 500 收场；
        - 不等价（真不同输入并发撞号）→ 下一轮按事务内当前最大序号重算 +1
          重新 append；连续 _RESUME_APPEND_MAX_ATTEMPTS 次撞号或非重复键类
          完整性异常（外键等）→ 如实上抛。
        """
        attempt = 0
        while True:
            attempt += 1
            try:
                return self._append_resumed_once(task, user_input, request_id)
            except IntegrityError as error:
                if not _is_duplicate_entry_error(error) or attempt >= _RESUME_APPEND_MAX_ATTEMPTS:
                    raise
                latest_rows = self._checkpoints.list_by_task_version(task.id, task.analysis_version)
                if latest_rows and self._is_equivalent_resumed(latest_rows[-1], user_input):
                    # 并发同载荷：先提交方已落等价检查点，后到者短路收尾
                    if task.status == STATUS_ANALYZED:
                        self._heal_resume_status(task.id)
                    return latest_rows[-1].version
                # 真不同输入撞号：进入下一轮（重读当前最大序号后重新 append）

    def _append_resumed_once(
        self,
        task: RemoteTask,
        user_input: dict[str, Any],
        request_id: str,
    ) -> int:
        """resumed 检查点与状态收口的单事务写入（一次尝试），返回检查点序号。

        事务内顺序：重读任务行校验 → 检查点插入 → 状态更新，任一步失败整体
        回滚（半写不落库）。version 在事务内重读该（任务，分析版本）当前
        最大序号后 +1（纯插入语义，不做覆盖）——并发撞号由唯一约束暴露，
        由调用方的重试/短路逻辑收尾。
        """
        with self._session_factory() as session, with_transaction(session):
            # cancel 交错防线（写前重读，不复用请求开始时的内存快照），404/409
            # 校验收敛于 _require_resumable_fresh（与 heal 路径共用）
            fresh = self._require_resumable_fresh(task.id, session)
            existing = self._checkpoints.list_by_task_version(
                task.id, task.analysis_version, session=session
            )
            next_version = max((row.version for row in existing), default=0) + 1
            self._checkpoints.save(
                remote_task_id=task.id,
                analysis_version=task.analysis_version,
                version=next_version,
                workflow_state=RESUME_CHECKPOINT_STATE,
                user_input_json=user_input,
                # 请求摘要只落标识（request_id），字段值禁入（纯度负向断言约束）
                request_summary_json={"request_id": request_id},
                session=session,
            )
            # 状态收口：首次确认经状态机唯一新增边 analyzed → completed（显式过
            # 转移表守卫，防转移表未来变更悄悄放过非法方向）；completed 再确认
            # 已是终态，幂等/追加语义不经转移表（终态封闭，不重复写状态行）
            if fresh.status == STATUS_ANALYZED:
                ensure_transition(fresh.status, STATUS_COMPLETED)
                self._tasks.update_status(
                    task.id, status=STATUS_COMPLETED, error_code=None, session=session
                )
            return next_version

    # ---- 内部工具 -----------------------------------------------------------

    def _cleanup_task_files(self, task_id: str) -> None:
        """任务暂存清理统一入口（阶段 8 步骤 4）：台账行收口 + 物理清理。

        全部清理触发点（create 重开新版本、generate completed/failed 收口、
        analyze analyzed/failed 收口、cancel）收敛到本方法——TaskFileStore
        物理清理语义不变（幂等 remove），台账行按状态机如实流转。

        失败路径暂存留存语义盘点结论（2026-09-07 冻结）：generate/analyze
        执行段失败立即落终态 failed，失败重试经任务重建（新 Analysis Version
        重新上传）不消费旧暂存；analyzed 暂停（阶段 6.5 裁决）、字段草稿
        （材料 multipart 过境）与人工审核均不依赖暂存——因此暂存最多留存至
        任务终态，各清理点台账行如实流转（pending → deleted / failed）。

        尽力而为：清理自身异常只记警告不上抛——任务终态已先行落库，清理
        失败不得覆盖终态事件语义，遗留 pending/failed 行由启动期过期扫描
        兜底重试（台账与日志均可观测，不谎报成功）。
        """
        try:
            self._temporary_files.cleanup_task(task_id)
        except Exception:
            _logger.exception("任务暂存清理失败（待启动扫描兜底）：task=%s", task_id)

    def _load_analysis_result(self, task: RemoteTask) -> AnalysisResultData | None:
        """从该（任务，分析版本）最近 analyzed 检查点读取决策快照并补齐信封。

        信封补齐口径（阶段 6 步骤 9 冻结）：检查点 ``field_decisions_json``
        只存 fields 裸列表（graph.py 的写入方裁决——信封字段 task_id/status/
        analysis_version 不落库），此处以任务行为权威来源补齐后经
        AnalysisResultData 复核（防御快照形状漂移）。

        异常态如实降级（不 500）：检查点缺失、快照为空/形状漂移或读取异常
        时记警告并返回 None——状态视图本身仍有效，调用方按无快照省略
        analysis_result 键。
        """
        try:
            checkpoints = self._checkpoints.list_by_task_version(task.id, task.analysis_version)
            # "analyzed" 是填表工作流成功终态检查点的 workflow_state 冻结值
            # （graph.py CHECKPOINT_ANALYZED）；graph 只读复用本模块的协议与
            # 常量（反向依赖），import 该常量会成环——与 generation_execution
            # 同口径以字面量 + 注释锚定。仓储按 version 升序返回，取末位即
            # 该版本最近的 analyzed 快照。
            analyzed = [row for row in checkpoints if row.workflow_state == "analyzed"]
            if not analyzed:
                _logger.warning(
                    "analyzed 任务缺少决策检查点，GET 省略 analysis_result：task=%s version=%s",
                    task.id,
                    task.analysis_version,
                )
                return None
            decisions = analyzed[-1].field_decisions_json
            # 快照形状归一：权威写入方存 fields 裸列表；恢复链路的种子夹具为
            # {"fields": [...]} 字典形——两种形状均按 fields 列表取值
            if isinstance(decisions, dict) and isinstance(decisions.get("fields"), list):
                fields = decisions["fields"]
            elif isinstance(decisions, list):
                fields = decisions
            else:
                fields = None
            if not fields:
                _logger.warning(
                    "决策检查点快照为空或形状漂移，GET 省略 analysis_result：task=%s version=%s",
                    task.id,
                    task.analysis_version,
                )
                return None
            return AnalysisResultData.model_validate(
                {
                    "task_id": task.id,
                    "status": STATUS_ANALYZED,
                    "analysis_version": task.analysis_version,
                    "fields": fields,
                }
            )
        except Exception:
            # 快照损坏（校验失败/形状漂移/存储异常）不击穿状态视图：记警告并
            # 按无快照处理（日志只含任务标识与版本，不含快照内容）
            _logger.exception(
                "决策快照复核失败，GET 省略 analysis_result：task=%s version=%s",
                task.id,
                task.analysis_version,
            )
            return None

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


def _analysis_accepted_payload(task: RemoteTask) -> dict[str, Any]:
    """POST /api/tasks/{id}/analyze 的 202 受理载荷（AnalysisAcceptedData 同构）。

    只表示"分析已受理"：字段决策改由 stream_path 指向的 SSE 端点以 done 事件
    携带（阶段 6 冻结契约；填表流不发布 delta）。幂等命中与首次受理共用本
    载荷构造，保证重复触发返回的 202 完全一致。
    """
    return {
        "task_id": task.id,
        "status": STATUS_ANALYZING,
        "stream_path": f"/api/tasks/{task.id}/events",
        "analysis_version": task.analysis_version,
    }


def _field_draft_accepted_payload(
    task: RemoteTask, field_id: str, request_id: str
) -> dict[str, Any]:
    """POST /api/tasks/{id}/field-draft 的 202 受理载荷（FieldDraftAcceptedData 同构）。

    request_id 是客户端绑定流防错接的锚点：同字段幂等重触发返回在跑草稿的
    原 request_id（首条 meta 的 request_id 与之匹配），异字段触发被仲裁挡在
    409——保证客户端订阅到的流必属其请求的字段。任务状态零迁移（载荷不含
    status 键，analyzed 恒保持）。
    """
    return {
        "task_id": task.id,
        "field_id": field_id,
        "request_id": request_id,
        "stream_path": f"/api/tasks/{task.id}/events",
    }


def _is_duplicate_entry_error(error: IntegrityError) -> bool:
    """判定 IntegrityError 是否为 MySQL 重复键（1062）——检查点唯一约束撞号。

    本写事务只插入 workflow_checkpoint 一张表，1062 即并发 resume 撞
    uq_workflow_checkpoint_task_version_step 的可容错信号；其余完整性异常
    （外键缺失等）返回 False，由调用方原样上抛，不做静默吞并。
    """
    args = getattr(error.orig, "args", ())
    return bool(args) and args[0] == _MYSQL_DUPLICATE_ENTRY_CODE


def _resume_accepted_payload(task: RemoteTask) -> dict[str, Any]:
    """POST /api/tasks/{id}/resume 成功载荷（ResumeAcceptedData 同构，200）。

    status 固定为 completed（收口语义）；analysis_version 取任务行当前值
    （守卫已保证与本次载荷一致）。首次确认、幂等重发与 completed 再确认
    共用本构造，保证重复 resume 返回的 200 完全一致。
    """
    return {
        "task_id": task.id,
        "status": STATUS_COMPLETED,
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
