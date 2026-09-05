"""tasks 模块 service 子包：业务编排按功能拆分（backend-structure.md §4）。

已含：task_service（任务状态机、文件暂存、生成执行器协议与五端点编排）与
generation_execution（生成事件总线与后台执行服务，SSE 流式改造批次步骤 2）；
analysis_service 等填表链路服务随阶段 6 追加。本 __init__ 只做转发导出，
不承载业务逻辑。容量精算服务（capacity_service）已按产品决策移除
（2026-09：1M 上下文模型下容量门禁不再有意义，图片类材料也无法估算）。
"""

from src.api.tasks.service.generation_execution import (
    GENERATION_EXECUTION_EXTENSION_KEY,
    GenerationEventBus,
    GenerationExecutionService,
)
from src.api.tasks.service.task_service import (
    ALLOWED_TRANSITIONS,
    STATUS_CANCELLED,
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
    "GENERATION_EXECUTION_EXTENSION_KEY",
    "GenerationContext",
    "GenerationEventBus",
    "GenerationExecutionService",
    "GenerationOutput",
    "GenerationRunner",
    "MockBackedGenerationRunner",
    "STATUS_CANCELLED",
    "STATUS_COMPLETED",
    "STATUS_CREATED",
    "STATUS_FAILED",
    "STATUS_FILES_RECEIVED",
    "STATUS_GENERATING",
    "TASK_STATUSES",
    "TaskFileStore",
    "TaskService",
    "build_default_generation_runner",
    "can_transition",
    "ensure_cancel_transition",
    "ensure_transition",
    "get_task_file_store",
    "hash_prompt",
    "reset_task_file_store",
    "resolve_provider_runtime",
]
