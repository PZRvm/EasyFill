"""provider 模块响应模型：spec §4.12 ProviderDescriptor 的脱敏子集。

两档输出（阶段 5 步骤 7 真实化口径）：
- 无激活配置：保持阶段 3 冻结的最小四字段骨架（providerId=unconfigured、
  health/authStatus=unknown）——既有契约测试的精确字段集断言不变；
- 有激活配置：增量超集（adapterVersion/capabilityVersion/modelId/checkedAt/
  capabilities），全部为可选字段，由 service 按需构造，未激活时不输出。

脱敏决策：capabilities 只输出容量/文件/结构化/取消等能力位，不输出
authModes（鉴权模式属服务端配置信息，Renderer 无需也不应消费，且与
"凭据类字样不进响应正文"的契约黑名单口径保持一致）。
"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class ProviderCapabilitiesData(BaseModel):
    """激活 Provider 的能力声明子集（脱敏：无 authModes、无凭据引用）。

    字段命名与最小四字段一致采用 camelCase（spec §4.12 线上形状）。
    刻意不输出 contextUnit：其取值域含字面量 "token"（计量单位），会与
    "凭据类字样不进响应正文"的契约黑名单口径冲突；阶段 5 Renderer 不消费
    计量单位，容量判定在服务端容量精算内完成，后续如需下发再按契约流程
    显式解冻。
    """

    model_config = ConfigDict(extra="forbid")

    structuredOutput: bool = Field(description="是否支持结构化输出")
    textInput: bool = Field(description="是否支持纯文本输入")
    imageInput: bool = Field(description="是否支持图片输入")
    nativeFileInput: bool = Field(description="是否支持原生文件直传")
    supportedMimeTypes: list[str] = Field(description="支持的 MIME 白名单")
    maxFilesPerRequest: int | None = Field(default=None, description="单次请求最大文件数")
    maxFileBytes: int | None = Field(default=None, description="单文件最大字节数")
    maxContext: int = Field(description="上下文上限（0 表示占位未定稿）")
    maxOutput: int = Field(description="最大输出量（0 表示占位未定稿）")
    supportsCancellation: bool = Field(description="是否支持请求取消")
    supportsTemporaryFileDelete: bool = Field(description="是否支持主动删除临时文件")


class ProviderStatusData(BaseModel):
    """GET /api/provider/status 载荷模型：ProviderDescriptor 脱敏子集。

    最小四字段（providerId/displayName/health/authStatus）恒输出；超集字段
    仅在存在激活 Provider 时由 service 构造（extra="forbid" 保证形状稳定）。
    """

    model_config = ConfigDict(extra="forbid")

    providerId: str = Field(description="Provider 标识；未配置时固定 unconfigured")
    displayName: str = Field(description="Provider 展示名；未配置时为固定中文文案")
    health: Literal["unknown", "healthy", "degraded", "unavailable"] = Field(
        description="健康状态；未配置时固定 unknown"
    )
    authStatus: Literal["unknown", "valid", "expired", "invalid"] = Field(
        description="鉴权状态；未配置时固定 unknown"
    )
    adapterVersion: str | None = Field(default=None, description="适配器版本（激活时输出）")
    capabilityVersion: str | None = Field(default=None, description="能力声明版本（激活时输出）")
    modelId: str | None = Field(default=None, description="模型 ID（激活时输出）")
    checkedAt: str | None = Field(default=None, description="最近检查时间 ISO 字符串（激活时输出）")
    capabilities: ProviderCapabilitiesData | None = Field(
        default=None, description="能力声明子集（激活时输出；不含 authModes）"
    )
