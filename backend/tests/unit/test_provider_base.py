"""Provider 抽象基座单元测试：契约模型形状与 Protocol 结构化满足。

覆盖：能力/描述符/检查结果/文件输入与引用模型的取值域校验、
三个适配器（Mock/百炼/School）对 LLMProvider Protocol 的结构化满足
（SSE 批次起为十一方法，含 structured_generate_stream）、
流式事件标签联合 StreamDelta/StreamFinal 的形状与模式匹配、
能力未定稿标记语义。
"""

from dataclasses import FrozenInstanceError
from datetime import datetime

import pytest
from pydantic import ValidationError

from src.agent.providers.auth.api_key import ApiKeyMaterial
from src.agent.providers.bailian import BailianProvider
from src.agent.providers.base import (
    LLMProvider,
    ProviderCapabilities,
    ProviderCheckResult,
    ProviderDescriptor,
    ProviderFileRef,
    StreamDelta,
    StreamEvent,
    StreamFinal,
    WholeFileInput,
)
from src.agent.providers.mock import MockProvider
from src.agent.providers.school import SchoolProvider


def _capabilities(**overrides: object) -> ProviderCapabilities:
    """构造合法能力声明的测试工厂；overrides 覆盖个别字段。"""
    values: dict[str, object] = {
        "structured_output": True,
        "text_input": True,
        "image_input": True,
        "native_file_input": True,
        "supported_mime_types": ["text/plain"],
        "max_files_per_request": 8,
        "max_file_bytes": 1024,
        "max_context": 32_000,
        "max_output": 8_192,
        "context_unit": "token",
        "supports_cancellation": True,
        "supports_temporary_file_delete": True,
        "auth_modes": ["api_key"],
    }
    values.update(overrides)
    return ProviderCapabilities.model_validate(values)


class TestProviderCapabilities:
    def test_valid_capabilities_round_trip(self):
        capabilities = _capabilities()
        dumped = capabilities.model_dump()
        assert dumped["max_context"] == 32_000
        assert dumped["context_unit"] == "token"
        assert dumped["auth_modes"] == ["api_key"]

    def test_negative_limits_rejected(self):
        # 上限不允许负数（0 是"占位未定稿"合法值）
        with pytest.raises(ValidationError):
            _capabilities(max_context=-1)
        with pytest.raises(ValidationError):
            _capabilities(max_output=-1)

    def test_zero_means_unfinalized_placeholder(self):
        # School 类占位：0 = 能力未定稿
        placeholder = _capabilities(max_context=0, max_output=0)
        assert placeholder.max_context == 0

    def test_unknown_context_unit_rejected(self):
        with pytest.raises(ValidationError):
            _capabilities(context_unit="char")

    def test_unknown_auth_mode_rejected(self):
        with pytest.raises(ValidationError):
            _capabilities(auth_modes=["oauth"])

    def test_extra_fields_forbidden(self):
        with pytest.raises(ValidationError):
            ProviderCapabilities.model_validate(
                {**_capabilities().model_dump(), "unexpected": True}
            )


class TestProviderDescriptor:
    def test_descriptor_defaults_unknown_statuses(self):
        descriptor = ProviderDescriptor(
            provider_id="p1",
            display_name="示例",
            adapter_version="1.0.0",
            capability_version="v1",
            model_id="m1",
            capabilities=_capabilities(),
        )
        assert descriptor.health == "unknown"
        assert descriptor.auth_status == "unknown"
        assert descriptor.checked_at is None
        assert descriptor.is_capability_finalized() is True

    def test_unfinalized_capability_flag(self):
        descriptor = ProviderDescriptor(
            provider_id="school",
            display_name="占位",
            adapter_version="0",
            capability_version="0",
            model_id="m",
            capabilities=_capabilities(max_context=0, max_output=0),
        )
        # 能力未定稿：容量精算与激活链应拒绝其参与
        assert descriptor.is_capability_finalized() is False

    def test_invalid_health_value_rejected(self):
        with pytest.raises(ValidationError):
            ProviderDescriptor(
                provider_id="p1",
                display_name="示例",
                adapter_version="1",
                capability_version="1",
                model_id="m",
                capabilities=_capabilities(),
                health="broken",
            )


class TestProviderCheckResult:
    def test_check_result_defaults(self):
        result = ProviderCheckResult(provider_id="p1")
        assert result.config_valid is False
        assert result.health == "unknown"
        assert result.auth_status == "unknown"
        assert result.structured_output_valid is False
        assert result.direct_context_valid is False
        assert isinstance(result.checked_at, datetime)
        assert result.error is None

    def test_check_result_error_payload_shape(self):
        result = ProviderCheckResult.model_validate(
            {
                "provider_id": "p1",
                "config_valid": False,
                "error": {"code": "CONFIG_INVALID", "message": "配置缺失", "retryable": False},
            }
        )
        assert result.error is not None
        assert result.error.code == "CONFIG_INVALID"


class TestWholeFileInput:
    def _valid_input(self) -> dict[str, str]:
        return {
            "task_file_id": "tf-1",
            "source_id": "source-1",
            "file_name": "简历.docx",
            "mime_type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "content_transport": "full_text",
            "content_ref": "temp-obj-1",
            "content_hash": "a" * 64,
        }

    def test_valid_input_accepts_optional_source(self):
        model = WholeFileInput.model_validate(self._valid_input())
        assert model.source_id == "source-1"
        without_source = {k: v for k, v in self._valid_input().items() if k != "source_id"}
        assert WholeFileInput.model_validate(without_source).source_id is None

    def test_content_hash_must_be_sha256_hex_length(self):
        values = self._valid_input() | {"content_hash": "short"}
        with pytest.raises(ValidationError):
            WholeFileInput.model_validate(values)

    def test_unknown_content_transport_rejected(self):
        values = self._valid_input() | {"content_transport": "snippet"}
        with pytest.raises(ValidationError):
            WholeFileInput.model_validate(values)


class TestProviderFileRef:
    def test_minimal_ref(self):
        ref = ProviderFileRef(provider_file_id="f-1", content_hash="a" * 64)
        # 任务归属由 Registry 登记时补全：Provider 侧可以为空
        assert ref.task_id is None
        assert ref.analysis_version is None
        assert ref.expires_at is None


class TestProtocolConformance:
    """三个内建适配器都必须结构化满足 LLMProvider Protocol（runtime 检查方法存在性）。"""

    def test_mock_satisfies_protocol(self):
        assert isinstance(MockProvider(), LLMProvider)

    def test_bailian_satisfies_protocol(self):
        # 显式注入测试 Key：TestConfig 自迁移批次起隔离 BAILIAN_API_KEY（恒空），
        # from_config 不再适用于构造"已配置"形态
        provider = BailianProvider(ApiKeyMaterial("easyfill-test-only-key"))
        assert isinstance(provider, LLMProvider)

    def test_school_satisfies_protocol(self):
        assert isinstance(SchoolProvider(), LLMProvider)

    def test_all_adapters_expose_stream_method(self):
        # SSE 批次：十一方法协议含 structured_generate_stream，三适配器齐备
        providers = (
            MockProvider(),
            BailianProvider(ApiKeyMaterial("easyfill-test-only-key")),
            SchoolProvider(),
        )
        for provider in providers:
            assert callable(provider.structured_generate_stream)

    def test_api_key_material_never_leaks_in_repr(self):
        material = ApiKeyMaterial("sk-live-confidential-value-000000")
        # repr/str 只暴露 configured 与引用名，Key 原值绝不出现
        assert "sk-live-confidential-value-000000" not in repr(material)
        assert "sk-live-confidential-value-000000" not in str(material)
        assert material.configured is True


class TestStreamEvent:
    """流式事件标签联合（SSE 改造批次冻结）：轻量、不可变、可简单模式匹配。"""

    def test_delta_and_final_construction(self):
        delta = StreamDelta(text="增量原文")
        final = StreamFinal(result=ProviderCheckResult(provider_id="p1"))
        assert delta.text == "增量原文"
        assert isinstance(final.result, ProviderCheckResult)

    def test_stream_event_union_accepts_both_variants(self):
        events: list[StreamEvent] = [
            StreamDelta(text="第一块"),
            StreamFinal(result=ProviderCheckResult(provider_id="p1")),
        ]
        assert isinstance(events[0], StreamDelta)
        assert isinstance(events[1], StreamFinal)

    def test_match_statement_dispatch(self):
        # 消费方约定：match 类模式即可分派（dataclass 位置/关键字模式均可用）
        def render(event: StreamEvent) -> str:
            match event:
                case StreamDelta(text=text):
                    return f"delta:{text}"
                case StreamFinal():
                    return "final"

        assert render(StreamDelta(text="片段")) == "delta:片段"
        assert render(StreamFinal(result=ProviderCheckResult(provider_id="p1"))) == "final"

    def test_stream_events_are_immutable(self):
        # frozen dataclass：事件信封不允许就地改写（跨线程转发安全）
        delta = StreamDelta(text="原文")
        with pytest.raises(FrozenInstanceError):
            delta.text = "改写"  # type: ignore[misc]
