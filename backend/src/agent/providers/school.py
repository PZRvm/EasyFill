"""学校服务 Provider：接口占位（NotImplemented）。

阶段 5 只交付声明位：Descriptor 声明校级 API 的鉴权模式
（service_token 服务凭证 / delegated_user_token 用户委托凭证）与保守能力
占位（max_context/max_output=0 表示"能力未定稿"，容量精算会拒绝其参与）；
全部行为方法抛 NotImplementedError，激活检查链对其必然失败，
保证占位 Provider 不会被误激活或误调用（阶段 6+ 校级 API 接入时再实现）。
流式方法（SSE 改造批次）为协议占位：委托 structured_generate 退化为单块
final，当前同样维持 NotImplementedError 口径。
"""

from collections.abc import Iterator
from typing import Any

from pydantic import BaseModel

from src.agent.providers.base import (
    ProviderCapabilities,
    ProviderCheckResult,
    ProviderDescriptor,
    ProviderFileRef,
    StreamEvent,
    StreamFinal,
    WholeFileInput,
)

SCHOOL_PROVIDER_ID = "school"
SCHOOL_DISPLAY_NAME = "学校服务 Provider（占位）"
SCHOOL_ADAPTER_VERSION = "0.0.0-placeholder"
SCHOOL_CAPABILITY_VERSION = "school-api-unspecified"
SCHOOL_MODEL_ID = "school-model-unspecified"

# 未实现统一提示（对外/对日志一致的固定文案，不含实现细节）
SCHOOL_NOT_IMPLEMENTED_MESSAGE = "学校服务 Provider 属后续阶段接入：当前仅声明能力占位，未实现调用"


def _not_implemented() -> NotImplementedError:
    """构造统一的未实现异常（所有行为方法共用）。"""
    return NotImplementedError(SCHOOL_NOT_IMPLEMENTED_MESSAGE)


class SchoolProvider:
    """学校服务 Provider 占位：实现 LLMProvider 协议的签名，行为全部未实现。"""

    def descriptor(self) -> ProviderDescriptor:
        """返回占位 Descriptor：鉴权模式声明位 + 能力未定稿标记。

        max_context/max_output=0 是显式"未定稿"标记（base.py 约定），
        Registry 的容量与激活链会因能力未定稿/检查未实现而拒绝激活。
        """
        capabilities = ProviderCapabilities(
            structured_output=True,
            text_input=True,
            image_input=False,
            native_file_input=False,
            supported_mime_types=[],
            max_files_per_request=None,
            max_file_bytes=None,
            max_context=0,
            max_output=0,
            context_unit="token",
            supports_cancellation=False,
            supports_temporary_file_delete=False,
            # 校级 API 阶段的两种鉴权模式声明位（均未实现）
            auth_modes=["service_token", "delegated_user_token"],
        )
        return ProviderDescriptor(
            provider_id=SCHOOL_PROVIDER_ID,
            display_name=SCHOOL_DISPLAY_NAME,
            adapter_version=SCHOOL_ADAPTER_VERSION,
            capability_version=SCHOOL_CAPABILITY_VERSION,
            model_id=SCHOOL_MODEL_ID,
            capabilities=capabilities,
            health="unknown",
            auth_status="unknown",
            checked_at=None,
        )

    # ---- 检查链五步：占位 Provider 一律未实现（激活链必然拒绝） --------------

    def validate_config(self) -> ProviderCheckResult:
        raise _not_implemented()

    def health_check(self) -> ProviderCheckResult:
        raise _not_implemented()

    def auth_check(self) -> ProviderCheckResult:
        raise _not_implemented()

    def structured_output_check(self) -> ProviderCheckResult:
        raise _not_implemented()

    def direct_context_check(self) -> ProviderCheckResult:
        raise _not_implemented()

    # ---- 行为方法：同样未实现 ------------------------------------------------

    def prepare_file(self, file_input: WholeFileInput) -> ProviderFileRef:
        raise _not_implemented()

    def structured_generate(
        self,
        *,
        operation: str,
        payload: dict[str, Any],
        response_schema: type[BaseModel],
    ) -> BaseModel:
        raise _not_implemented()

    def structured_generate_stream(
        self,
        *,
        operation: str,
        payload: dict[str, Any],
        response_schema: type[BaseModel],
    ) -> Iterator[StreamEvent]:
        """流式占位（SSE 改造批次）：不可流式的实现退化为单块 final。

        直接委托 ``structured_generate`` 并以单一 ``StreamFinal`` 事件包装——
        协议义务不变（final 必须已过 response_schema 校验，由被委托方承担），
        校级 API 接入后本方法无需改动即自动获得"单块 final（不流式但协议
        可用）"形态；当前与 ``structured_generate`` 一致抛 NotImplementedError。
        """
        result = self.structured_generate(
            operation=operation,
            payload=payload,
            response_schema=response_schema,
        )
        yield StreamFinal(result=result)

    def cancel(self, request_id: str) -> None:
        raise _not_implemented()

    def delete_temporary_file(self, file_id: str) -> None:
        raise _not_implemented()
