"""确定性 Mock Provider 单元测试。

覆盖（阶段 5 步骤 7 + SSE 流式改造批次 + 阶段 6 步骤 6 填表分析分支）：
- 描述符与能力声明（max_context=32000 / max_output=8192 对齐前端 mock 口径）；
- 生成语义复刻前端引擎：回显排序来源清单 + 提示词 + 版本号，同输入必同输出、
  非空且长度受确定性上限约束；
- 检查链五步全部即时通过；
- 失败注入：构造级开关与来源文件名标记（模拟AI超时/模拟结构化异常）分别
  触发 PROVIDER_TIMEOUT（retryable）与 PROVIDER_INVALID_OUTPUT（两分支同口径）；
- 文件生命周期空集语义：prepare_file 内容寻址引用、删除/取消幂等；
- 流式生成（SSE 批次）：按行切块确定性、累积全文 == 非流式基线、末块
  final 已过校验、images 分片忽略、块间延时注入默认 0；
- 填表分析分支（阶段 6 步骤 6）：payload 含 form_schema 时产出确定性四状态
  决策夹具（field_id 集合自洽、Confirmed 带来源、Conflict 双候选）、五类
  来源 location 形态、同输入同输出、AnalysisModelOutput 校验通过、流式退化
  为单块 final（无 delta）。
"""

import json
import time
from pathlib import Path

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
    FIELD_DRAFT_CHUNK_SIZE,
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
    build_field_draft_text,
    build_generation_markdown,
)
from src.api.tasks.schema.analysis import AnalysisModelOutput
from src.api.tasks.schema.field_draft import (
    FIELD_DRAFT_MAX_TEXT_LENGTH,
    FieldDraftModelOutput,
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


# ---- 填表分析分支夹具（阶段 6 步骤 6，载荷形状与步骤 5 节点组装口径一致） ------


def _form_field(
    field_id: str,
    label: str,
    *,
    required: bool = False,
    generative: bool = False,
    data_type: str = "string",
    max_length: int | None = None,
) -> dict:
    """构造 FormFieldData 形状的字段声明（Mock 夹具消费 id/label/required/
    generative 与约束位 data_type/max_length——占位值按约束归一）。"""
    return {
        "id": field_id,
        "label": label,
        "semantic_type": None,
        "sheet": "汇总表",
        "target_range": f"B{len(field_id) + 1}",
        "data_type": data_type,
        "required": required,
        "max_length": max_length,
        "format": None,
        "existing_value": None,
        "generative": generative,
    }


def _analysis_source(source_id: str, file_name: str) -> dict:
    """构造分析载荷的声明来源条目（冻结形状：source_id/file_name/content）。"""
    return {"source_id": source_id, "file_name": file_name, "content": "适配正文（Mock 忽略）"}


def _analysis_payload(
    fields: list[dict],
    sources: list[dict],
    *,
    prompt: str = "",
    version: int = 1,
) -> dict:
    """构造填表分析分支载荷（含 form_schema 键即触发分析分支；Mock 忽略正文）。"""
    return {
        "task_id": "task-analysis-1",
        "analysis_version": version,
        "prompt": prompt,
        "form_schema": {
            "workbook_name": "个人信息与竞赛成果汇总表.xlsx",
            "schema_version": "form-schema-v1",
            "fields": fields,
            "unrecognized_regions": [],
        },
        "target": {
            "file_name": "个人信息与竞赛成果汇总表.xlsx",
            "content": "目标表适配正文（Mock 忽略）",
        },
        "sources": sources,
    }


def _default_analysis_fields() -> list[dict]:
    """五字段场景：覆盖冻结映射全部规则位（首个必填/第二/第三/generative/兜底）。"""
    return [
        _form_field("f-name", "姓名", required=True),
        _form_field("f-id-type", "证件类型"),
        _form_field("f-phone", "联系电话", required=True),
        _form_field("f-award", "竞赛获奖情况", generative=True),
        _form_field("f-school", "就读院校", required=True),
    ]


def _default_analysis_sources() -> list[dict]:
    """三份声明来源：pdf/xlsx/png 各一（支撑取位断言与三类 location 形态）。"""
    return [
        _analysis_source("src-pdf", "学籍在线验证报告.pdf"),
        _analysis_source("src-xlsx", "成绩表.xlsx"),
        _analysis_source("src-png", "金牌证书.png"),
    ]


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


# ---- 填表分析分支（阶段 6 步骤 6） ---------------------------------------------


class TestAnalysisFixtureMapping:
    """分析分支决策夹具：冻结状态映射 + ANL-005/006/DEC-002 自洽。"""

    def test_field_outputs_match_schema_with_frozen_status_distribution(self):
        provider = MockProvider()
        payload = _analysis_payload(_default_analysis_fields(), _default_analysis_sources())
        result = provider.structured_generate(
            operation="analyze", payload=payload, response_schema=AnalysisModelOutput
        )
        assert isinstance(result, AnalysisModelOutput)
        # ANL-005 自洽：输出字段集合与 Form Schema 完全一致（含声明顺序）
        assert [field.field_id for field in result.fields] == [
            "f-name",
            "f-id-type",
            "f-phone",
            "f-award",
            "f-school",
        ]
        # 冻结状态分布：首个必填 Confirmed / 第二 Conflict / 第三 Missing /
        # generative Inferred / 其余 Confirmed
        assert [field.status for field in result.fields] == [
            "Confirmed",
            "Conflict",
            "Missing",
            "Inferred",
            "Confirmed",
        ]

        confirmed = result.fields[0]
        # Confirmed：确定性占位值 + >=1 来源引用（ANL-006），指向第一份声明来源
        assert confirmed.proposed_value == "姓名（Mock 确认值）"
        assert len(confirmed.sources) >= 1
        assert confirmed.sources[0].source_id == "src-pdf"
        assert confirmed.sources[0].file_name == "学籍在线验证报告.pdf"
        assert confirmed.sources[0].excerpt

        conflict = result.fields[1]
        # Conflict（DEC-002）：不设 proposed_value，恰 2 个候选，候选来源取第 1、2 份
        assert conflict.proposed_value is None
        assert conflict.alternatives is not None
        assert len(conflict.alternatives) == 2
        assert conflict.alternatives[0].value == "证件类型候选一（Mock）"
        assert conflict.alternatives[1].value == "证件类型候选二（Mock）"
        assert conflict.alternatives[0].sources[0].source_id == "src-pdf"
        assert conflict.alternatives[1].sources[0].source_id == "src-xlsx"

        missing = result.fields[2]
        # Missing：无 proposed_value、无 sources、无 alternatives
        assert missing.proposed_value is None
        assert missing.sources == []
        assert missing.alternatives is None

        inferred = result.fields[3]
        # Inferred：确定性摘要 + reason + 第二份声明来源
        assert inferred.proposed_value == "依据3份材料归纳的竞赛获奖情况（Mock 推断）"
        assert inferred.reason
        assert inferred.sources[0].source_id == "src-xlsx"

        # 兜底 Confirmed（f-school，同首条规则口径）：占位值 + 第一份声明来源
        fallback = result.fields[4]
        assert fallback.proposed_value == "就读院校（Mock 确认值）"
        assert fallback.sources[0].source_id == "src-pdf"

    def test_short_schema_truncates_by_priority(self):
        # 仅 2 个字段：首个必填 Confirmed、第二个 Conflict（不足四状态按优先级截断）
        provider = MockProvider()
        fields = [_form_field("f-a", "字段甲", required=True), _form_field("f-b", "字段乙")]
        result = provider.structured_generate(
            operation="analyze",
            payload=_analysis_payload(fields, _default_analysis_sources()),
            response_schema=AnalysisModelOutput,
        )
        assert [field.status for field in result.fields] == ["Confirmed", "Conflict"]

    def test_single_declared_source_reused_across_statuses(self):
        # 仅 1 份声明来源：Conflict 两候选同源、Inferred 回退第一份（确定性降级）
        provider = MockProvider()
        fields = [
            _form_field("f-a", "字段甲", required=True),
            _form_field("f-b", "字段乙"),
            _form_field("f-c", "字段丙"),
            _form_field("f-d", "字段丁", generative=True),
        ]
        payload = _analysis_payload(fields, [_analysis_source("src-only", "唯一来源.txt")])
        result = provider.structured_generate(
            operation="analyze", payload=payload, response_schema=AnalysisModelOutput
        )
        conflict = result.fields[1]
        assert conflict.alternatives is not None
        assert [
            ref.source_id for alternative in conflict.alternatives for ref in alternative.sources
        ] == ["src-only", "src-only"]
        # Inferred 摘要按声明来源数计数（1 份），来源回退第一份
        assert result.fields[3].proposed_value == "依据1份材料归纳的字段丁（Mock 推断）"
        assert result.fields[3].sources[0].source_id == "src-only"

    def test_prompt_and_target_content_do_not_affect_fixture(self):
        # prompt 可为空串（填表选填）、target/sources 的 content 不参与夹具构建：
        # 改写这两个字段不改变决策产物
        provider = MockProvider()
        base = _analysis_payload(_default_analysis_fields(), _default_analysis_sources())
        variant = {
            **base,
            "prompt": "请认真填写",
            "target": {"file_name": "其它目标.xlsx", "content": "其它正文"},
        }
        variant["sources"] = [
            {**source, "content": f"{source['file_name']} 的其它适配正文"}
            for source in base["sources"]
        ]
        first = provider.structured_generate(
            operation="analyze", payload=base, response_schema=AnalysisModelOutput
        )
        second = provider.structured_generate(
            operation="analyze", payload=variant, response_schema=AnalysisModelOutput
        )
        assert first.model_dump() == second.model_dump()


class TestAnalysisDeterminism:
    """分析分支确定性：同输入必逐字段同输出（不读时钟、不掺随机数）。"""

    def test_same_payload_produces_identical_decisions(self):
        provider = MockProvider()
        payload = _analysis_payload(_default_analysis_fields(), _default_analysis_sources())
        first = provider.structured_generate(
            operation="analyze", payload=dict(payload), response_schema=AnalysisModelOutput
        )
        second = provider.structured_generate(
            operation="analyze", payload=dict(payload), response_schema=AnalysisModelOutput
        )
        assert first.model_dump() == second.model_dump()

    def test_fixture_round_trips_through_analysis_model_output(self):
        # response_schema=AnalysisModelOutput 校验通过：产物可再次独立 validate
        provider = MockProvider()
        result = provider.structured_generate(
            operation="analyze",
            payload=_analysis_payload(_default_analysis_fields(), _default_analysis_sources()),
            response_schema=AnalysisModelOutput,
        )
        reparsed = AnalysisModelOutput.model_validate(result.model_dump())
        assert reparsed == result


class TestAnalysisSourceLocationForms:
    """五类来源扩展名的 location 形态（服务五类来源定位验收）。"""

    # 冻结形态表（与 mock.py 模块注释一致）：文件名 → location 形状
    LOCATION_CASES = [
        ("学籍在线验证报告.pdf", {"page": 1}),
        ("成绩表.xlsx", {"sheet": "Sheet1", "range": "A1:B2"}),
        ("带图简历.docx", {"section": "基本信息"}),
        ("笔记.txt", {"line_start": 1, "line_end": 3}),
        ("说明.md", {"line_start": 1, "line_end": 3}),
        ("金牌证书.png", {"bbox": (0.0, 0.0, 1.0, 1.0)}),
        ("星光计划.jpg", {"bbox": (0.0, 0.0, 1.0, 1.0)}),
        ("证件照.jpeg", {"bbox": (0.0, 0.0, 1.0, 1.0)}),
    ]

    def test_location_shape_per_file_kind(self):
        provider = MockProvider()
        for file_name, expected in self.LOCATION_CASES:
            # 单必填字段 → Confirmed 引用第一份声明来源，逐扩展名断言形态
            payload = _analysis_payload(
                [_form_field("f-a", "字段甲", required=True)],
                [_analysis_source("src-1", file_name)],
            )
            result = provider.structured_generate(
                operation="analyze", payload=payload, response_schema=AnalysisModelOutput
            )
            reference = result.fields[0].sources[0]
            assert reference.file_name == file_name
            assert reference.location is not None
            assert reference.location.model_dump(exclude_none=True) == expected

    def test_unknown_extension_omits_location_but_keeps_excerpt(self):
        provider = MockProvider()
        payload = _analysis_payload(
            [_form_field("f-a", "字段甲", required=True)],
            [_analysis_source("src-1", "未知格式.dat")],
        )
        result = provider.structured_generate(
            operation="analyze", payload=payload, response_schema=AnalysisModelOutput
        )
        reference = result.fields[0].sources[0]
        # 未知扩展名：location 省略，excerpt 仍给（固定演示文案）
        assert reference.location is None
        assert reference.excerpt


class TestAnalysisFailureInjection:
    """分析分支失败注入：构造级开关与来源文件名标记沿用生成分支口径。"""

    def test_filename_marker_triggers_timeout(self):
        provider = MockProvider()
        payload = _analysis_payload(
            _default_analysis_fields(),
            [_analysis_source("src-1", f"报告{AI_TIMEOUT_FILE_MARKER}.pdf")],
        )
        with pytest.raises(EasyFillError) as excinfo:
            provider.structured_generate(
                operation="analyze", payload=payload, response_schema=AnalysisModelOutput
            )
        assert excinfo.value.code == CODE_PROVIDER_TIMEOUT
        assert excinfo.value.retryable is True
        assert excinfo.value.status_code == 504

    def test_filename_marker_triggers_invalid_output(self):
        provider = MockProvider()
        payload = _analysis_payload(
            _default_analysis_fields(),
            [_analysis_source("src-1", f"表格{INVALID_OUTPUT_FILE_MARKER}.xlsx")],
        )
        with pytest.raises(EasyFillError) as excinfo:
            provider.structured_generate(
                operation="analyze", payload=payload, response_schema=AnalysisModelOutput
            )
        assert excinfo.value.code == CODE_PROVIDER_INVALID_OUTPUT
        assert excinfo.value.status_code == 502
        assert excinfo.value.retryable is False

    def test_constructor_failure_modes_apply_to_analysis_branch(self):
        # 构造级开关对分析分支同样生效（与生成分支共用 _raise_injected_failure）
        payload = _analysis_payload(_default_analysis_fields(), _default_analysis_sources())
        with pytest.raises(EasyFillError) as timeout_info:
            MockProvider(failure="timeout").structured_generate(
                operation="analyze", payload=payload, response_schema=AnalysisModelOutput
            )
        assert timeout_info.value.code == CODE_PROVIDER_TIMEOUT
        with pytest.raises(EasyFillError) as invalid_info:
            MockProvider(failure="invalid_output").structured_generate(
                operation="analyze", payload=payload, response_schema=AnalysisModelOutput
            )
        assert invalid_info.value.code == CODE_PROVIDER_INVALID_OUTPUT

    def test_empty_declared_sources_maps_invalid_output(self):
        # 防御路径：无声明来源时无法构造满足 ANL-006 的 Confirmed 夹具，
        # 归一 PROVIDER_INVALID_OUTPUT（不产出无来源的 Confirmed）
        provider = MockProvider()
        payload = _analysis_payload(_default_analysis_fields(), [])
        with pytest.raises(EasyFillError) as excinfo:
            provider.structured_generate(
                operation="analyze", payload=payload, response_schema=AnalysisModelOutput
            )
        assert excinfo.value.code == CODE_PROVIDER_INVALID_OUTPUT

    def test_mismatched_response_schema_maps_invalid_output(self):
        # 生成语义的输出模型无法承载决策夹具 → 校验失败归一（与生成分支同口径）
        provider = MockProvider()
        payload = _analysis_payload(_default_analysis_fields(), _default_analysis_sources())
        with pytest.raises(EasyFillError) as excinfo:
            provider.structured_generate(
                operation="analyze", payload=payload, response_schema=GenerationOutput
            )
        assert excinfo.value.code == CODE_PROVIDER_INVALID_OUTPUT


class TestAnalysisStreamSingleFinal:
    """分析分支流式：退化为单块 final（填表流禁发 delta 契约）。"""

    def test_analysis_stream_emits_single_final_without_delta(self):
        provider = MockProvider()
        payload = _analysis_payload(_default_analysis_fields(), _default_analysis_sources())
        events = list(
            provider.structured_generate_stream(
                operation="analyze", payload=payload, response_schema=AnalysisModelOutput
            )
        )
        # 恰一个事件且为 final：不发任何 delta
        assert len(events) == 1
        assert isinstance(events[0], StreamFinal)
        assert not any(isinstance(event, StreamDelta) for event in events)
        # final 已过校验，且与非流式入口产出同一份确定性夹具
        baseline = provider.structured_generate(
            operation="analyze", payload=payload, response_schema=AnalysisModelOutput
        )
        assert isinstance(events[0].result, AnalysisModelOutput)
        assert events[0].result.model_dump() == baseline.model_dump()

    def test_analysis_stream_failure_raises_before_any_event(self):
        # 失败注入在流首生效：任何事件流出前抛出（标记注入走来源文件名）
        provider = MockProvider()
        payload = _analysis_payload(
            _default_analysis_fields(),
            [_analysis_source("src-1", f"材料{AI_TIMEOUT_FILE_MARKER}.docx")],
        )
        with pytest.raises(EasyFillError) as excinfo:
            list(
                provider.structured_generate_stream(
                    operation="analyze", payload=payload, response_schema=AnalysisModelOutput
                )
            )
        assert excinfo.value.code == CODE_PROVIDER_TIMEOUT
        assert excinfo.value.retryable is True


class TestAnalysisFixtureFieldConstraints:
    """占位值必须落在字段约束内（阶段 6 步骤 12 E2E 实测发现的保真度缺口回归：
    带 maxLength/dataType 约束的真实目标表上，夹具曾被自己的校验器拒绝）。"""

    def test_constrained_fixture_passes_validator(self):
        """带约束字段（maxLength=18 的 string、number、date、boolean）的夹具产物
        经 validate_analysis_output 全量复核通过。"""
        from src.agent.workflows.analysis_validation import validate_analysis_output
        from src.api.tasks.schema.analysis import (
            AnalysisModelOutput,
            FormSchemaData,
            SourceDeclaration,
        )

        fields = [
            _form_field("f0", "姓名*", required=True),
            _form_field("f1", "证件号码*（18位）", required=True, max_length=18),
            # 第三字段按冻结映射固定 Missing（dataType 断言避开该位）
            _form_field("f2", "就读院校*", required=True),
            _form_field("f3", "出生日期", data_type="date"),
            _form_field("f4", "积分", data_type="number"),
            _form_field("f5", "在籍", data_type="boolean"),
            _form_field("f6", "个人简介（≤300字）", generative=True, max_length=300),
        ]
        payload = _analysis_payload(fields, [_analysis_source("src-1", "材料.pdf")])
        provider = MockProvider()
        output = provider.structured_generate(
            operation="analyze", payload=payload, response_schema=AnalysisModelOutput
        )
        result = validate_analysis_output(
            FormSchemaData.model_validate(payload["form_schema"]),
            [
                SourceDeclaration.model_validate(
                    {"source_id": source["source_id"], "file_name": source["file_name"]}
                )
                for source in payload["sources"]
            ],
            output,
            task_id="task-analysis-1",
            analysis_version=1,
        )
        by_id = {field.field_id: field for field in result.fields}
        # maxLength=18 的第二字段（Conflict 候选）逐候选截断到位
        for alternative in by_id["f1"].alternatives or []:
            assert len(alternative.value) <= 18
        # dataType 归一：date/number/boolean 的占位值可解析（校验器复核通过的前提）
        assert by_id["f3"].proposed_value == "2026-01-01"
        assert by_id["f4"].proposed_value == "1"
        assert by_id["f5"].proposed_value == "true"

    def test_inferred_summary_respects_max_length(self):
        """generative 字段（个人简介 ≤300）的 Inferred 摘要截断到约束内。"""
        fields = [
            _form_field("f0", "姓名*", required=True),
            _form_field("f1", "备注"),
            _form_field("f2", "占位"),
            _form_field("f3", "个人简介（≤300字）", generative=True, max_length=10),
        ]
        payload = _analysis_payload(fields, [_analysis_source("src-1", "材料.docx")])
        fixture = MockProvider().structured_generate(
            operation="analyze", payload=payload, response_schema=AnalysisModelOutput
        )
        inferred = next(field for field in fixture.fields if field.field_id == "f3")
        assert len(inferred.proposed_value or "") <= 10


# ---- 字段草稿流式分支（风险字段 AI 草稿批次步骤 2） ----------------------------


def _draft_payload(*, max_length: int | None = None) -> dict:
    """构造草稿执行段组装口径的载荷：field 事实/约束 + sources 清单。

    与 task_service._build_field_draft_payload 的键形一致（Mock 只读不改）；
    来源正文不参与草稿夹具构建（确定性只依赖字段标签与来源份数）。
    """
    field_decl: dict = {
        "field_id": "field_intro",
        "label": "个人简介",
        "required": True,
    }
    if max_length is not None:
        field_decl["max_length"] = max_length
    return {
        "task_id": "task-draft-1",
        "analysis_version": 1,
        "field": field_decl,
        "sources": [
            {"file_name": "奖学金申请材料.txt", "content": "材料正文一"},
            {"file_name": "竞赛获奖证书.pdf", "content": "材料正文二"},
        ],
    }


def _collect_draft_stream(payload: dict) -> list:
    """收集 field_draft 流式事件（失败注入在流首抛出时直接冒泡）。"""
    return list(
        MockProvider().structured_generate_stream(
            operation="field_draft", payload=payload, response_schema=FieldDraftModelOutput
        )
    )


class TestFieldDraftTextFixtureParity:
    """双端草稿文本冻结夹具（审查修复 L1）：backend build_field_draft_text 与
    frontend buildFieldDraft 消费同一份 JSON 期望（tests/unit/fixtures/
    field_draft_text_cases.json），模板或截断口径漂移时双侧同红。"""

    FIXTURE_PATH = Path(__file__).resolve().parents[1] / "fixtures" / "field_draft_text_cases.json"

    def test_backend_implementation_matches_shared_fixture(self):
        cases = json.loads(self.FIXTURE_PATH.read_text())[0]["cases"]
        assert len(cases) >= 4
        for case in cases:
            got = build_field_draft_text(case["label"], case["source_count"], case["max_length"])
            assert got == case["expected"], (
                f"backend 草稿文本与共享夹具漂移：label={case['label']!r} got={got!r}"
            )


class TestFieldDraftStream:
    """字段草稿流式分支：确定性草稿 + 12 字符分段 + maxLength 尊重 + 演示口径。"""

    def test_draft_text_contains_label_source_count_and_demo_marker(self):
        """草稿文本含字段标签与来源份数，且明示"演示草稿"口径。"""
        events = _collect_draft_stream(_draft_payload())
        final = events[-1]
        assert isinstance(final, StreamFinal)
        # 模型面形状只含 draft_text（信封由服务端组装，模型不回显 ID）
        assert isinstance(final.result, FieldDraftModelOutput)
        text = final.result.draft_text
        assert "个人简介" in text
        assert "2份" in text
        assert "演示" in text

    def test_chunks_are_twelve_chars_and_join_equals_final(self):
        """切块口径：每段 ≤12 字符、全长段真实存在，段拼接与 final 逐字符一致。"""
        events = _collect_draft_stream(_draft_payload())
        deltas = [event for event in events if isinstance(event, StreamDelta)]
        finals = [event for event in events if isinstance(event, StreamFinal)]
        assert len(finals) == 1
        assert events[-1] is finals[0]
        assert len(deltas) >= 2
        assert all(len(delta.text) <= FIELD_DRAFT_CHUNK_SIZE for delta in deltas)
        # 全长段存在：切块粒度真实生效（非"整段单发"退化）
        assert any(len(delta.text) == FIELD_DRAFT_CHUNK_SIZE for delta in deltas)
        assert "".join(delta.text for delta in deltas) == finals[0].result.draft_text

    def test_max_length_respected(self):
        """字段长度约束尊重：max_length=20 时草稿截断到 20 字符内且非空。"""
        events = _collect_draft_stream(_draft_payload(max_length=20))
        final = events[-1]
        assert isinstance(final, StreamFinal)
        text = final.result.draft_text
        assert 1 <= len(text) <= 20
        # 截断后段拼接仍逐字符一致
        deltas = [event for event in events if isinstance(event, StreamDelta)]
        assert "".join(delta.text for delta in deltas) == text

    def test_same_payload_deterministic(self):
        """确定性契约：同载荷两次执行的事件序列与最终草稿逐字一致。"""
        payload = _draft_payload()
        first = _collect_draft_stream(payload)
        second = _collect_draft_stream(dict(payload))
        assert [type(event) for event in first] == [type(event) for event in second]
        assert [e.text for e in first if isinstance(e, StreamDelta)] == [
            e.text for e in second if isinstance(e, StreamDelta)
        ]
        assert first[-1].result.draft_text == second[-1].result.draft_text

    def test_draft_text_within_contract_upper_bound(self):
        """无约束时草稿文本落在冻结契约上限内（draft_text ≤ 2000）。"""
        events = _collect_draft_stream(_draft_payload())
        assert len(events[-1].result.draft_text) <= FIELD_DRAFT_MAX_TEXT_LENGTH

    def test_failure_marker_raises_before_any_delta(self):
        """失败注入与其余分支同源：来源名标记在流首生效，零 delta 收到。"""
        payload = _draft_payload()
        payload["sources"] = [{"file_name": f"材料{AI_TIMEOUT_FILE_MARKER}.txt", "content": "x"}]
        collected: list = []
        with pytest.raises(EasyFillError) as excinfo:
            for event in MockProvider().structured_generate_stream(
                operation="field_draft", payload=payload, response_schema=FieldDraftModelOutput
            ):
                collected.append(event)
        assert excinfo.value.code == CODE_PROVIDER_TIMEOUT
        assert collected == []
