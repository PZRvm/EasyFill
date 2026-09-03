"""tasks 模块 schema 子包：模块私有请求/响应模型按文件拆分。

阶段 5 已含：budget.py（容量预算明细，步骤 6）、task_io.py（创建/上传/
状态/取消 DTO，步骤 4）、generation.py（生成触发/结果 DTO，步骤 4）；
direct_analysis.py 等填表链路模型随阶段 6 在此追加。本 __init__ 只做
转发导出，不承载校验逻辑。
"""

from src.api.tasks.schema.budget import CapacityBudget, FileTokenUsage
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
    "CapacityBudget",
    "FileTokenUsage",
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
