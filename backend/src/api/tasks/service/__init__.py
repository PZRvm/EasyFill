"""tasks 模块 service 子包：业务编排按功能拆分（backend-structure.md §4）。

已含：capacity_service（容量精算，步骤 6）、task_service（任务状态机、
文件暂存、生成执行器协议与六端点编排，步骤 4）；analysis_service 等
填表链路服务随阶段 6 追加。本 __init__ 只做转发导出，不承载业务逻辑。
"""

from src.api.tasks.service.capacity_service import (
    AdaptedFileLike,
    ProviderCapabilityLike,
    build_capacity_budget,
    estimate_tokens,
    evaluate_capacity,
)
from src.api.tasks.service.task_service import (
    ALLOWED_TRANSITIONS,
    STATUS_CANCELLED,
    STATUS_CAPACITY_CHECKED,
    STATUS_COMPLETED,
    STATUS_CREATED,
    STATUS_FAILED,
    STATUS_FILES_RECEIVED,
    STATUS_GENERATING,
    TASK_STATUSES,
    GenerationContext,
    GenerationOutput,
    GenerationRunner,
    MockBackedGenerationRunner,
    TaskFileStore,
    TaskService,
    build_default_generation_runner,
    can_transition,
    ensure_cancel_transition,
    ensure_transition,
    get_task_file_store,
    hash_prompt,
    reset_task_file_store,
    resolve_provider_runtime,
)

__all__ = [
    "ALLOWED_TRANSITIONS",
    "AdaptedFileLike",
    "GenerationContext",
    "GenerationOutput",
    "GenerationRunner",
    "MockBackedGenerationRunner",
    "ProviderCapabilityLike",
    "STATUS_CANCELLED",
    "STATUS_CAPACITY_CHECKED",
    "STATUS_COMPLETED",
    "STATUS_CREATED",
    "STATUS_FAILED",
    "STATUS_FILES_RECEIVED",
    "STATUS_GENERATING",
    "TASK_STATUSES",
    "TaskFileStore",
    "TaskService",
    "build_capacity_budget",
    "build_default_generation_runner",
    "can_transition",
    "ensure_cancel_transition",
    "ensure_transition",
    "estimate_tokens",
    "evaluate_capacity",
    "get_task_file_store",
    "hash_prompt",
    "reset_task_file_store",
    "resolve_provider_runtime",
]
