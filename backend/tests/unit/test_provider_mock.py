"""确定性 Mock Provider 单元测试。

覆盖（阶段 5 步骤 7 + SSE 流式改造批次验收口径）：
- 描述符与能力声明（max_context=32000 / max_output=8192 对齐前端 mock 口径）；
- 生成语义复刻前端引擎：回显排序来源清单 + 提示词 + 版本号，同输入必同输出、
  非空且长度受确定性上限约束；
- 检查链五步全部即时通过；
- 失败注入：构造级开关与来源文件名标记（模拟AI超时/模拟结构化异常）分别
  触发 PROVIDER_TIMEOUT（retryable）与 PROVIDER_INVALID_OUTPUT；
- 文件生命周期空集语义：prepare_file 内容寻址引用、删除/取消幂等；
- 流式生成（SSE 批次）：按行切块确定性、累积全文 == 非流式基线、末块
  final 已过校验、images 分片忽略、块间延时注入默认 0。
"""

import time

import pytest
from pydantic import BaseModel

from src.agent.providers.base import (
    ProviderFileRef,
    StreamDelta,
    StreamFinal,
    WholeFileInput,
)
from src.agent.providers.mock import (
    AI_TIMEOUT_FILE_MARKER,
    GENERATION_MARKDOWN_MAX_LENGTH,
    INVALID_OUTPUT_FILE_MARKER,
    MOCK_ADAPTER_VERSION,
    MOCK_CAPABILITY_VERSION,
    MOCK_DISPLAY_NAME,
    MOCK_MAX_CONTEXT,
    MOCK_MAX_OUTPUT,
    MOCK_MODEL_ID,
    MOCK_PROVIDER_ID,
    MockProvider,
    build_generation_markdown,
)
from src.errors import (
    CODE_PROVIDER_INVALID_OUTPUT,
    CODE_PROVIDER_TIMEOUT,
    EasyFillError,
)


class GenerationOutput(BaseModel):
    """生成任务的最小输出模型（markdown 正文 + 分析版本）。"""

    markdown: str
    analysis_version: int


def _source(name: str) -> dict[str, str]:
    """构造 WholeFileInput 形状的来源条目（file_name 是回显语义的唯一消费键）。"""
    return {
        "task_file_id": f"tf-{name}",
        "source_id": f"source-{name}",
        "file_name": name,
        "mime_type": "text/plain",
        "content_transport": "full_text",
        "content_ref": f"ref-{name}",
        "content_hash": "b" * 64,
    }


def _payload(*sources: str, prompt: str = "请生成项目摘要", version: int = 1) -> dict:
    return {
        "task_id": "task-1",
        "analysis_version": version,
        "prompt": prompt,
        "sources": [_source(name) for name in sources],
    }


class TestDescriptor:
    def test_descriptor_aligned_with_frontend_mock_profile(self):
        descriptor = MockProvider().descriptor()
        assert descriptor.provider_id == MOCK_PROVIDER_ID
        assert descriptor.display_name == MOCK_DISPLAY_NAME
        assert descriptor.adapter_version == MOCK_ADAPTER_VERSION
        assert descriptor.capability_version == MOCK_CAPABILITY_VERSION
        assert descriptor.model_id == MOCK_MODEL_ID
        # 能力口径冻结值：32000 / 8192
        assert descriptor.capabilities.max_context == MOCK_MAX_CONTEXT == 32_000
        assert descriptor.capabilities.max_output == MOCK_MAX_OUTPUT == 8_192
        assert descriptor.capabilities.context_unit == "token"
        assert descriptor.capabilities.supports_cancellation is True
        assert descriptor.capabilities.supports_temporary_file_delete is True
        assert descriptor.health == "healthy"
        assert descriptor.auth_status == "valid"


class TestCheckChain:
    def test_all_five_checks_pass_immediately(self):
        provider = MockProvider()
        results = [
            provider.validate_config(),
            provider.health_check(),
            provider.auth_check(),
            provider.structured_output_check(),
            provider.direct_context_check(),
        ]
        assert all(result.config_valid for result in results)
        assert all(result.health == "healthy" for result in results)
        assert all(result.auth_status == "valid" for result in results)
        assert all(result.structured_output_valid for result in results)
        assert all(result.direct_context_valid for result in results)
        assert all(result.error is None for result in results)


class TestGenerationDeterminism:
    def test_same_input_produces_identical_output(self):
        provider = MockProvider()
        payload = _payload("简历.docx", "成绩单.pdf", prompt="请生成摘要", version=3)
        first = provider.structured_generate(
            operation="generate_output", payload=payload, response_schema=GenerationOutput
        )
        second = provider.structured_generate(
            operation="generate_output", payload=dict(payload), response_schema=GenerationOutput
        )
        assert isinstance(first, GenerationOutput)
        # 确定性契约：同输入逐字符一致（不掺随机数、不读时钟）
        assert first.markdown == second.markdown
        assert first.analysis_version == 3

    def test_markdown_echoes_sorted_sources_prompt_and_version(self):
        markdown = build_generation_markdown(["成绩单.pdf", "简历.docx"], "  请生成摘要  ", 2)
        # 版本号与提示词（trim 后）回显
        assert "分析版本：v2" in markdown
        assert "请生成摘要" in markdown
        # 来源清单按 Unicode 码点序排序后编号回显（顺序无关性）：
        # 成(U+6210) < 简(U+7B80)，与调用方传入顺序无关
        assert markdown.index("1. 成绩单.pdf") < markdown.index("2. 简历.docx")
        assert "来源材料：2 份" in markdown
        assert markdown.startswith("# 易填通生成结果")

    def test_input_order_does_not_change_output(self):
        # 调用方数组顺序不影响产物（排序是确定性契约的一部分）
        left = build_generation_markdown(["b.txt", "a.txt"], "p", 1)
        right = build_generation_markdown(["a.txt", "b.txt"], "p", 1)
        assert left == right

    def test_empty_prompt_and_empty_sources_echo_placeholders(self):
        markdown = build_generation_markdown([], "", 1)
        assert "（本次执行未携带任务提示词）" in markdown
        assert "（无来源材料）" in markdown
        assert "来源材料：0 份" in markdown

    def test_output_is_non_empty_and_length_bounded(self):
        # 超长提示词确定性截断到上限；产物始终非空
        huge = build_generation_markdown(["a.txt"], "长" * 50_000, 9)
        assert 0 < len(huge) <= GENERATION_MARKDOWN_MAX_LENGTH
        assert (
            len(build_generation_markdown(["a.txt"], "短提示", 1)) <= GENERATION_MARKDOWN_MAX_LENGTH
        )

    def test_different_version_changes_output(self):
        first = build_generation_markdown(["a.txt"], "p", 1)
        second = build_generation_markdown(["a.txt"], "p", 2)
        assert first != second


class TestFailureInjection:
    def test_constructor_timeout_injection(self):
        provider = MockProvider(failure="timeout")
        with pytest.raises(EasyFillError) as excinfo:
            provider.structured_generate(
                operation="generate_output",
                payload=_payload("a.txt"),
                response_schema=GenerationOutput,
            )
        assert excinfo.value.code == CODE_PROVIDER_TIMEOUT
        assert excinfo.value.retryable is True
        assert excinfo.value.status_code == 504

    def test_constructor_invalid_output_injection(self):
        provider = MockProvider(failure="invalid_output")
        with pytest.raises(EasyFillError) as excinfo:
            provider.structured_generate(
                operation="generate_output",
                payload=_payload("a.txt"),
                response_schema=GenerationOutput,
            )
        assert excinfo.value.code == CODE_PROVIDER_INVALID_OUTPUT
        assert excinfo.value.status_code == 502

    def test_filename_marker_triggers_timeout(self):
        # 与前端引擎同源的文件名标记注入
        provider = MockProvider()
        with pytest.raises(EasyFillError) as excinfo:
            provider.structured_generate(
                operation="generate_output",
                payload=_payload(f"报告{AI_TIMEOUT_FILE_MARKER}.docx"),
                response_schema=GenerationOutput,
            )
        assert excinfo.value.code == CODE_PROVIDER_TIMEOUT

    def test_filename_marker_triggers_invalid_output(self):
        provider = MockProvider()
        with pytest.raises(EasyFillError) as excinfo:
            provider.structured_generate(
                operation="generate_output",
                payload=_payload(f"表格{INVALID_OUTPUT_FILE_MARKER}.xlsx"),
                response_schema=GenerationOutput,
            )
        assert excinfo.value.code == CODE_PROVIDER_INVALID_OUTPUT

    def test_schema_with_unsatisfiable_field_maps_invalid_output(self):
        class ImpossibleOutput(BaseModel):
            markdown: str
            # Mock 无法确定性提供该必填字段 → 校验失败归一 PROVIDER_INVALID_OUTPUT
            real_model_confidence: float

        provider = MockProvider()
        with pytest.raises(EasyFillError) as excinfo:
            provider.structured_generate(
                operation="generate_output",
                payload=_payload("a.txt"),
                response_schema=ImpossibleOutput,
            )
        assert excinfo.value.code == CODE_PROVIDER_INVALID_OUTPUT


class TestFileLifecycleEmptySet:
    def test_prepare_file_returns_content_addressed_ref(self):
        provider = MockProvider()
        file_input = WholeFileInput.model_validate(_source("a.txt"))
        ref = provider.prepare_file(file_input)
        assert isinstance(ref, ProviderFileRef)
        assert ref.content_hash == file_input.content_hash
        # 同输入幂等：内容寻址引用稳定
        assert provider.prepare_file(file_input).provider_file_id == ref.provider_file_id

    def test_delete_and_cancel_are_idempotent(self):
        provider = MockProvider()
        # 删除临时文件：Mock 无远端对象，幂等成功
        provider.delete_temporary_file("any-file-id")
        provider.delete_temporary_file("any-file-id")
        # 取消：记录语义，重复取消幂等
        provider.cancel("req-1")
        provider.cancel("req-1")
        assert provider.cancelled_request_ids == {"req-1"}


def _collect_stream(provider, *, payload, response_schema):
    """收集流式事件：中途抛错时先返回已收到的事件（供"失败前零 delta"断言）。"""
    events = []
    for event in provider.structured_generate_stream(
        operation="generate_output", payload=payload, response_schema=response_schema
    ):
        events.append(event)
    return events


class TestStructuredGenerateStream:
    """流式生成（SSE 改造批次）：切块确定性 + 累积等价 + 协议义务。"""

    def test_accumulated_deltas_equal_nonstream_baseline(self):
        # 核心契约：流式累积全文与非流式基线逐字符一致
        provider = MockProvider()
        payload = _payload("简历.docx", "成绩单.pdf", prompt="请生成摘要", version=3)
        baseline = provider.structured_generate(
            operation="generate_output", payload=payload, response_schema=GenerationOutput
        )
        events = _collect_stream(provider, payload=payload, response_schema=GenerationOutput)

        deltas = [event for event in events if isinstance(event, StreamDelta)]
        finals = [event for event in events if isinstance(event, StreamFinal)]
        assert "".join(delta.text for delta in deltas) == baseline.markdown
        # 末块恰为一个 final，且是流的最后一个事件
        assert len(finals) == 1
        assert events[-1] is finals[0]
        # final 已过 response_schema 校验，内容与非流式基线一致
        assert isinstance(finals[0].result, GenerationOutput)
        assert finals[0].result.markdown == baseline.markdown
        assert finals[0].result.analysis_version == baseline.analysis_version == 3

    def test_chunking_is_line_based_and_deterministic(self):
        # 切块口径：每块恰为"一行 + 行尾符"（块内无内嵌换行），且重复执行逐块一致
        provider = MockProvider()
        payload = _payload("a.txt", "b.txt", prompt="p", version=1)
        first = _collect_stream(provider, payload=payload, response_schema=GenerationOutput)
        second = _collect_stream(provider, payload=dict(payload), response_schema=GenerationOutput)

        first_deltas = [event.text for event in first if isinstance(event, StreamDelta)]
        second_deltas = [event.text for event in second if isinstance(event, StreamDelta)]
        assert first_deltas == second_deltas
        # 行级切块：除末尾换行外块内无换行符；块数与行数一致
        assert all("\n" not in text[:-1] for text in first_deltas)
        markdown = (
            MockProvider()
            .structured_generate(
                operation="generate_output", payload=payload, response_schema=GenerationOutput
            )
            .markdown
        )
        assert len(first_deltas) == len(markdown.splitlines())

    def test_images_chunks_are_ignored_per_protocol(self):
        # images 分片按协议忽略：不参与产物构建，也不泄漏进增量文本
        provider = MockProvider()
        data_url = "data:image/png;base64," + "aGk=" * 4
        payload_with_images = {
            **_payload("材料.txt", prompt="生成摘要", version=1),
            "images": [{"file_name": "内嵌图.png", "data_url": data_url}],
        }
        events = _collect_stream(
            provider, payload=payload_with_images, response_schema=GenerationOutput
        )
        accumulated = "".join(event.text for event in events if isinstance(event, StreamDelta))
        # 与去掉 images 的同源载荷产物一致（图片字节零影响）
        baseline = provider.structured_generate(
            operation="generate_output",
            payload=_payload("材料.txt", prompt="生成摘要", version=1),
            response_schema=GenerationOutput,
        )
        assert accumulated == baseline.markdown
        assert "base64" not in accumulated
        assert "内嵌图" not in accumulated

    def test_timeout_injection_raises_before_any_delta(self):
        # 失败注入在流首生效：首个事件前抛出，消费方零 delta 收到
        provider = MockProvider(failure="timeout")
        with pytest.raises(EasyFillError) as excinfo:
            _collect_stream(provider, payload=_payload("a.txt"), response_schema=GenerationOutput)
        assert excinfo.value.code == CODE_PROVIDER_TIMEOUT
        assert excinfo.value.retryable is True

    def test_unsatisfiable_schema_raises_invalid_output_before_any_delta(self):
        class ImpossibleOutput(BaseModel):
            markdown: str
            # Mock 无法确定性提供的必填字段 → final 校验失败
            real_model_confidence: float

        provider = MockProvider()
        with pytest.raises(EasyFillError) as excinfo:
            _collect_stream(provider, payload=_payload("a.txt"), response_schema=ImpossibleOutput)
        assert excinfo.value.code == CODE_PROVIDER_INVALID_OUTPUT
        assert excinfo.value.status_code == 502

    def test_negative_stream_delay_rejected_at_construction(self):
        with pytest.raises(ValueError):
            MockProvider(stream_chunk_delay_seconds=-0.001)

    def test_stream_chunk_delay_is_injectable(self):
        # 延时注入：5ms 块间延时可观察（单调时钟下界断言，防 flake 用保守下界），
        # 且延时只影响节奏不影响产物（累积全文仍 == 非流式基线）
        provider = MockProvider(stream_chunk_delay_seconds=0.005)
        payload = _payload("a.txt", "b.txt", prompt="p", version=1)
        baseline = provider.structured_generate(
            operation="generate_output", payload=payload, response_schema=GenerationOutput
        )
        started = time.monotonic()
        events = _collect_stream(provider, payload=payload, response_schema=GenerationOutput)
        elapsed = time.monotonic() - started
        deltas = [event for event in events if isinstance(event, StreamDelta)]
        # 至少两块 × 5ms（保守下界取单块延时，规避调度抖动导致的 flake）
        assert len(deltas) >= 2
        assert elapsed >= 0.005
        assert "".join(delta.text for delta in deltas) == baseline.markdown

    def test_default_delay_is_zero_for_e2e_stability(self):
        # 默认 0 延时：整流几乎即时完成（E2E 稳定性要求），产物完整
        provider = MockProvider()
        started = time.monotonic()
        events = _collect_stream(
            provider, payload=_payload("a.txt"), response_schema=GenerationOutput
        )
        assert time.monotonic() - started < 1.0
        assert isinstance(events[-1], StreamFinal)
