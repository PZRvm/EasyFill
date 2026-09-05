"""tasks 模块 schema 子包：模块私有请求/响应模型按文件拆分。

阶段 5 已含：task_io.py（创建/上传/状态/取消 DTO）、generation.py（生成
触发/结果 DTO）；direct_analysis.py 等填表链路模型随阶段 6 在此追加。本
__init__ 只做转发导出，不承载校验逻辑。容量预算明细模型（budget.py）已按
产品决策随 capacity-check 端点一并移除（2026-09）。
"""

from src.api.tasks.schema.generation import (
    GenerateTriggerData,
    GenerationArtifactMeta,
    GenerationResultData,
)
from src.api.tasks.schema.task_io import (
    FilesUploadedData,
    ProviderBindingData,
    TaskCancelledData,
    TaskCreateData,
    TaskStatusData,
    UploadedFileInfo,
)

__all__ = [
    "FilesUploadedData",
    "GenerateTriggerData",
    "GenerationArtifactMeta",
    "GenerationResultData",
    "ProviderBindingData",
    "TaskCancelledData",
    "TaskCreateData",
    "TaskStatusData",
    "UploadedFileInfo",
]
