"""provider 模块响应模型：spec §4.12 ProviderDescriptor 的最小子集（占位）。

阶段 3 步骤 7 只输出 providerId/displayName/health/authStatus 四个字段，
枚举取值域与 spec §4.12 的类型定义保持一致；其余字段
（adapterVersion/capabilityVersion/modelId/capabilities/checkedAt）
在阶段 4 Provider Registry 落地时冻结补全，占位期一律不输出。
"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class ProviderStatusData(BaseModel):
    """GET /api/provider/status 载荷模型：ProviderDescriptor 最小子集。

    占位语义：providerId 固定 "unconfigured"（未配置任何 Provider）、
    health 固定 "unknown"（占位期无真实探针）、authStatus 固定 "unknown"
    （不读取任何凭据、不做鉴权检查）。
    """

    model_config = ConfigDict(extra="forbid")

    providerId: str = Field(description="Provider 标识；占位期固定 unconfigured")
    displayName: str = Field(description="Provider 展示名；占位期为固定中文文案")
    health: Literal["unknown", "healthy", "degraded", "unavailable"] = Field(
        description="健康状态；占位期固定 unknown（无真实探针）"
    )
    authStatus: Literal["unknown", "valid", "expired", "invalid"] = Field(
        description="鉴权状态；占位期固定 unknown（不做任何凭据检查）"
    )
