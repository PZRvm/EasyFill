"""生成触发与生成结果的请求/响应模型（阶段 5 步骤 4 冻结）。

契约（spec §4.10 / 3.10 冻结口径）：
- ``GenerateTriggerData``：POST /api/tasks/{id}/generate 请求体。服务端不保存
  提示词原文（数据最小化），因此 generate 必须随请求重新提交 prompt——
  service 层将其 trim 后 SHA-256，与创建时落库的 prompt_hash 比对，
  不一致即拒绝（details.reason=prompt_mismatch），保证"同版本同输入"的
  幂等语义不被中途改写；
- ``GenerationArtifactMeta`` / ``GenerationResultData``：生成成功载荷。
  Markdown 产物内容只经响应返回、由客户端登记为 task_artifact，服务端
  不留档（计划 §2.3 数据原则），artifact_meta 携带产物指纹供客户端对账。
"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from src.api.tasks.schema.task_io import FINGERPRINT_LENGTH

# 产物类型值域：本阶段生成任务只产出 Markdown 文档
ArtifactType = Literal["markdown"]


class GenerateTriggerData(BaseModel):
    """POST /api/tasks/{id}/generate 请求体模型。

    prompt 原文只存在于请求处理栈内存：hash 比对完成后即随请求栈回收，
    任何表/日志/检查点不得出现原文。
    """

    model_config = ConfigDict(extra="forbid")

    prompt: str = Field(description="任务提示词原文（须与创建时的 prompt_hash 同源）")


class GenerationArtifactMeta(BaseModel):
    """生成产物元数据（不含产物正文，正文经 markdown 字段一次性返回）。"""

    model_config = ConfigDict(extra="forbid")

    artifact_type: ArtifactType = Field(description="产物类型：当前恒为 markdown")
    content_hash: str = Field(
        min_length=FINGERPRINT_LENGTH,
        max_length=FINGERPRINT_LENGTH,
        description="产物内容 SHA-256（客户端登记 task_artifact 的对账指纹）",
    )
    character_count: int = Field(ge=1, description="产物字符数（Python len() 口径）")


class GenerationResultData(BaseModel):
    """POST /api/tasks/{id}/generate 成功载荷：含 Markdown 内容。"""

    model_config = ConfigDict(extra="forbid")

    task_id: str = Field(description="远程任务 ID")
    status: str = Field(description="任务状态：生成成功后为 completed")
    analysis_version: int = Field(ge=1, description="本次产出的 Analysis Version")
    markdown: str = Field(
        min_length=1, description="生成的 Markdown 内容（仅经响应返回，服务端不留档）"
    )
    artifact_meta: GenerationArtifactMeta = Field(description="产物元数据（类型/指纹/字符数）")


__all__ = [
    "ArtifactType",
    "GenerateTriggerData",
    "GenerationArtifactMeta",
    "GenerationResultData",
]
