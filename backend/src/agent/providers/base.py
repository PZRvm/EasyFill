"""LLM Provider 抽象基座：Protocol、Descriptor、能力声明与检查/文件引用模型。

权威来源：backend-structure.md §7 与 spec §4.12 AI Provider Contract。
本模块是 Provider 层的单一契约出口：

- ``LLMProvider`` Protocol（十一个方法：descriptor / 五个检查 / prepare_file /
  structured_generate / structured_generate_stream / cancel /
  delete_temporary_file）——Mock、百炼、School 三个适配器与后续新增 Provider
  都必须结构化满足本协议；
- ``StreamDelta`` / ``StreamFinal``（SSE 流式改造批次 2026-09-05）：流式方法
  的标签联合事件 ``StreamEvent``——delta 携带模型增量原文，final 携带已通过
  ``response_schema`` 校验的模型实例，消费方用 isinstance / match 简单分派；
- ``ProviderDescriptor`` + ``ProviderCapabilities``（骨架 §7 必含字段清单：
  Provider/模型/适配器与能力版本、上下文上限、最大输出与计量单位、MIME/
  大小/数量/图片能力、结构化输出/取消/临时文件删除能力、健康与认证状态）；
- ``ProviderCheckResult``（检查链五步共用的统一结果形状）；
- ``WholeFileInput`` / ``ProviderFileRef``（spec §4.6 整文件输入与 Provider 侧
  临时文件引用；引用的任务归属由 Registry 登记时补全，Provider 只保证
  内容寻址一致性）。

安全规则：本模块任何模型都不得承载凭据值；能力声明中的 auth_modes 只是
鉴权模式声明位（api_key / service_token / delegated_user_token），不是密钥。
"""

from collections.abc import Iterator
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Literal, Protocol, TypeVar, runtime_checkable

from pydantic import BaseModel, ConfigDict, Field

from src.persistence.models import beijing_now
from src.schemas.responses import ApiError

# ---- spec §4.12 / §4.6 取值域（Literal 单一来源） ----------------------------

# 上下文计量单位：token 或 Provider 自定义单位（非 token 时 Descriptor 必须显式声明）
ContextUnit = Literal["token", "provider_unit"]
# 鉴权模式声明位：api_key=固定密钥（百炼类）；service_token / delegated_user_token=
# 校级 API 阶段的服务凭证与用户委托凭证（School 占位声明，未实现）
AuthMode = Literal["api_key", "service_token", "delegated_user_token"]
# 健康状态：unknown=未探测；healthy/degraded/unavailable=探测结果梯度
HealthStatus = Literal["unknown", "healthy", "degraded", "unavailable"]
# 认证状态：unknown=未检查；valid=有效；expired=过期；invalid=无效
AuthCheckStatus = Literal["unknown", "valid", "expired", "invalid"]
# 内容传输模式（spec §4.6）：native_file=原生文件；full_text=完整文本；
# full_workbook=整工作簿；image=图片
ContentTransport = Literal["native_file", "full_text", "full_workbook", "image"]

# 结构化生成的返回类型变量：response_schema 决定具体模型，返回同类型实例
GeneratedModel = TypeVar("GeneratedModel", bound=BaseModel)


# ---- 流式生成事件（SSE 流式改造批次 2026-09-05 冻结） ------------------------
#
# StreamEvent 是 delta | final 的标签联合：消费方按 isinstance（或 match 的
# 类模式）分派，两种事件都只承载单一字段，保持事件信封轻量不可变。
# 协议义务：
# - delta.text 是模型增量原文，不预制、不加工（诚实性原则）；
# - final.result 必须已通过 response_schema 校验（未校验/校验失败的载荷
#   不得出现在 final 事件中，失败统一归一 PROVIDER_INVALID_OUTPUT 抛出）。


@dataclass(frozen=True, slots=True)
class StreamDelta:
    """流式增量事件：模型本次产出的增量原文（拼接后应可还原完整输出）。"""

    text: str


@dataclass(frozen=True, slots=True)
class StreamFinal:
    """流式终态事件：已通过 response_schema 校验的最终模型实例。

    一个完整的流以恰好一个 final 事件收尾；不可流式的实现允许退化为
    不发 delta、只发单个 final（协议可用但不流式）。
    """

    result: BaseModel


StreamEvent = StreamDelta | StreamFinal


class ProviderCapabilities(BaseModel):
    """Provider 能力声明（spec §4.12 ProviderCapabilities 的 Python 承载）。

    max_context / max_output 为 0 时表示"占位未定稿"（School 类占位 Provider
    专用）；正式接入的 Provider 必须声明正数上限，容量精算以本声明为准。
    """

    model_config = ConfigDict(extra="forbid")

    structured_output: bool = Field(description="是否支持结构化（JSON Schema）输出")
    text_input: bool = Field(description="是否支持纯文本输入")
    image_input: bool = Field(description="是否支持图片输入")
    native_file_input: bool = Field(description="是否支持原生文件直传")
    supported_mime_types: list[str] = Field(default_factory=list, description="支持的 MIME 白名单")
    max_files_per_request: int | None = Field(default=None, description="单次请求最大文件数")
    max_file_bytes: int | None = Field(default=None, description="单文件最大字节数")
    max_context: int = Field(
        default=0, ge=0, description="上下文上限（0 表示占位未定稿，正式 Provider 必须为正）"
    )
    max_output: int = Field(
        default=0, ge=0, description="最大输出量（0 表示占位未定稿，正式 Provider 必须为正）"
    )
    context_unit: ContextUnit = Field(description="计量单位：token 或 provider_unit")
    supports_cancellation: bool = Field(description="是否支持请求取消")
    supports_temporary_file_delete: bool = Field(description="是否支持主动删除临时文件")
    auth_modes: list[AuthMode] = Field(default_factory=list, description="鉴权模式声明位")


class ProviderDescriptor(BaseModel):
    """Provider 描述符（骨架 §7 必含字段 + 健康与认证状态）。

    健康与认证状态随检查链推进更新；checked_at 记录最近一次探测时间
    （未探测为 None）。
    """

    model_config = ConfigDict(extra="forbid")

    provider_id: str = Field(min_length=1, max_length=64, description="Provider 标识")
    display_name: str = Field(min_length=1, description="展示名（面向用户的中文文案）")
    adapter_version: str = Field(description="适配器版本")
    capability_version: str = Field(description="能力声明版本")
    model_id: str = Field(description="模型 ID")
    capabilities: ProviderCapabilities = Field(description="能力声明")
    health: HealthStatus = Field(default="unknown", description="健康状态")
    auth_status: AuthCheckStatus = Field(default="unknown", description="认证状态")
    checked_at: datetime | None = Field(default=None, description="最近检查时间（CST naive）")

    def is_capability_finalized(self) -> bool:
        """能力是否已定稿：max_context/max_output 均为正数才可参与容量精算。"""
        return self.capabilities.max_context > 0 and self.capabilities.max_output > 0


class ProviderCheckResult(BaseModel):
    """检查链五步（config/health/auth/structured output/direct context）的统一结果。

    error 携带脱敏错误载荷（code/message/retryable）；检查通过时为 None。
    各布尔位只在对应检查执行后置位，检查链短路时后续字段保持默认 False。
    """

    model_config = ConfigDict(extra="forbid")

    provider_id: str = Field(description="被检查的 Provider 标识")
    config_valid: bool = Field(default=False, description="服务端配置是否有效")
    health: HealthStatus = Field(default="unknown", description="健康状态")
    auth_status: AuthCheckStatus = Field(default="unknown", description="认证状态")
    structured_output_valid: bool = Field(default=False, description="结构化输出是否可用")
    direct_context_valid: bool = Field(default=False, description="直接上下文是否可用")
    checked_at: datetime = Field(default_factory=beijing_now, description="检查时间（CST naive）")
    error: ApiError | None = Field(default=None, description="脱敏错误载荷；通过时为 None")


class WholeFileInput(BaseModel):
    """单份文件的完整输入表示（spec §4.6）。

    content_ref 可以是当前请求 multipart 标识、服务端临时对象或 Provider 临时
    文件 ID，但绝不允许是客户端绝对路径（由调用方保证，Registry 负责复核归属）。
    """

    model_config = ConfigDict(extra="forbid")

    task_file_id: str = Field(description="任务文件标识（服务端分配）")
    source_id: str | None = Field(default=None, description="来源文件标识；目标表为空")
    file_name: str = Field(description="文件名（展示与回显用）")
    mime_type: str = Field(description="MIME 类型")
    content_transport: ContentTransport = Field(description="内容传输模式")
    content_ref: str = Field(description="内容引用（multipart 标识/临时对象 ID，非绝对路径）")
    content_hash: str = Field(min_length=64, max_length=64, description="内容 SHA-256（hex）")


class ProviderFileRef(BaseModel):
    """Provider 侧临时文件引用（spec §4.12）。

    Provider 只保证 provider_file_id 的内容寻址确定性；任务归属
    （remote_task_id / analysis_version）由 Registry 登记 provider_temporary_file
    时补全，因此这两个字段在这里是可选的。
    """

    model_config = ConfigDict(extra="forbid")

    provider_file_id: str = Field(min_length=1, description="Provider 侧临时对象 ID")
    task_id: str | None = Field(default=None, description="任务 ID；由登记方补全")
    analysis_version: int | None = Field(default=None, description="分析版本；由登记方补全")
    content_hash: str = Field(min_length=1, description="对应输入的内容 SHA-256")
    expires_at: datetime | None = Field(
        default=None, description="Provider 侧预计过期时间；无远端对象时为空"
    )


@runtime_checkable
class LLMProvider(Protocol):
    """LLM Provider 统一抽象（backend-structure §7 十一方法协议）。

    分层约束（骨架 §4）：Provider 层只做文件准备、模型调用、取消、临时文件
    删除与错误归一化，不包含业务状态机或 Excel 写入规则。实现方约定：

    - 五个检查方法返回 ``ProviderCheckResult``，失败用脱敏 error 表达，不抛
      业务异常以外的未归一异常；
    - ``structured_generate`` 的返回值必须已通过 ``response_schema`` 校验，
      无法满足时抛 ``PROVIDER_INVALID_OUTPUT``；超时/上游不可达抛
      ``PROVIDER_TIMEOUT``（retryable）；
    - ``structured_generate_stream`` 的 payload 形状与 ``structured_generate``
      完全一致（含多模态 images 分片，实现方必须原样随流式请求携带，禁止
      重新组装或裁剪）；delta 是模型增量原文，final 必须已通过
      ``response_schema`` 校验；错误归一口径与非流式方法相同（校验失败 →
      ``PROVIDER_INVALID_OUTPUT``，超时/传输错误/流中断 →
      ``PROVIDER_TIMEOUT``，不允许裸抛 httpx 等传输层异常）；不可流式的
      实现允许退化为单块 final（不发 delta，协议仍可用）；
    - ``prepare_file`` / ``cancel`` / ``delete_temporary_file`` 与临时文件登记
      状态机协作，具体生命周期见 file_lifecycle.py。
    """

    def descriptor(self) -> ProviderDescriptor: ...

    def validate_config(self) -> ProviderCheckResult: ...

    def health_check(self) -> ProviderCheckResult: ...

    def auth_check(self) -> ProviderCheckResult: ...

    def structured_output_check(self) -> ProviderCheckResult: ...

    def direct_context_check(self) -> ProviderCheckResult: ...

    def prepare_file(self, file_input: WholeFileInput) -> ProviderFileRef: ...

    def structured_generate(
        self,
        *,
        operation: str,
        payload: dict[str, Any],
        response_schema: type[GeneratedModel],
    ) -> GeneratedModel: ...

    def structured_generate_stream(
        self,
        *,
        operation: str,
        payload: dict[str, Any],
        response_schema: type[GeneratedModel],
    ) -> Iterator[StreamEvent]: ...

    def cancel(self, request_id: str) -> None: ...

    def delete_temporary_file(self, file_id: str) -> None: ...
