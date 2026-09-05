"""百炼 Provider 单元测试：全部经 httpx.MockTransport 注入，绝不外呼真实百炼。

覆盖（阶段 5 步骤 7 + SSE 流式改造批次验收口径）：
- chat completions 成功路径：JSON 模式与 Markdown 原文模式均通过 response_schema
  校验返回（同输入同断言，与 Mock Provider 共享生成语义契约）；
- 错误归一：超时/网络不可达/429/5xx → PROVIDER_TIMEOUT（retryable）；
  401/403 → PROVIDER_TASK_BINDING_UNAVAILABLE；其余 4xx 与解析失败 →
  PROVIDER_INVALID_OUTPUT；
- 检查链：validate_config（无网络）、health/auth（/models 探针）、
  structured_output（最小 JSON 探针）；
- 流式生成（SSE 批次）：stream=true 逐行解析 SSE 增量（含多模态 content
  分片原样携带）、累积全文 == 非流式基线、中途传输错误归一
  PROVIDER_TIMEOUT、final 校验失败归一 PROVIDER_INVALID_OUTPUT；
- 安全断言：API Key 只出现在请求头，任何错误对象与文案中不出现 Key 原值；
  base_url 可配置。
"""

import base64
import json

import httpx
import pytest
from pydantic import BaseModel, Field

from src.agent.providers.auth.api_key import ApiKeyMaterial
from src.agent.providers.bailian import BailianProvider
from src.agent.providers.base import StreamDelta, StreamFinal
from src.errors import (
    CODE_PROVIDER_INVALID_OUTPUT,
    CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
    CODE_PROVIDER_TIMEOUT,
    EasyFillError,
)

# 测试用哨兵 Key：仅用于断言"Key 不泄露"，不是任何真实凭据
SENTINEL_KEY = "sk-test-sentinel-not-a-real-key-000000"

CHAT_COMPLETIONS_URL_PATH = "/chat/completions"
MODELS_URL_PATH = "/models"


class Answer(BaseModel):
    """JSON 模式最小输出模型。"""

    answer: int


class GenerationOutput(BaseModel):
    """Markdown 原文模式输出模型（与 Mock Provider 测试同契约）。"""

    markdown: str
    analysis_version: int


def _chat_response(content: str) -> httpx.Response:
    """构造 OpenAI 兼容 chat completions 应答。"""

    return httpx.Response(
        200,
        json={"choices": [{"message": {"role": "assistant", "content": content}}]},
    )


def _sse_chunk_line(delta_content: str) -> str:
    """构造单条 OpenAI 兼容 SSE data 行（choices[0].delta.content 形状）。"""
    payload = json.dumps({"choices": [{"delta": {"content": delta_content}}]}, ensure_ascii=False)
    return f"data: {payload}\n\n"


def _sse_response(*pieces: str, extra_lines: tuple[str, ...] = ()) -> httpx.Response:
    """构造流式应答：pieces 为增量文本序列，末尾补 [DONE] 终止标记。

    extra_lines 允许在增量行之间插入非增量行（注释保活/role 声明/usage 汇总），
    验证解析器的容忍口径。
    """
    body = ""
    for piece in pieces:
        body += _sse_chunk_line(piece)
        body += "".join(f"{line}\n\n" for line in extra_lines)
    body += "data: [DONE]\n\n"
    return httpx.Response(200, content=body.encode("utf-8"))


def _provider(handler, **overrides) -> BailianProvider:
    """用 MockTransport 构造 Provider；overrides 覆盖构造参数。"""
    transport = httpx.MockTransport(handler)
    values = {"transport": transport}
    values.update(overrides)
    return BailianProvider(ApiKeyMaterial(SENTINEL_KEY), **values)


class TestStructuredGenerate:
    def test_json_mode_returns_validated_model(self):
        captured: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            captured.append(request)
            return _chat_response(json.dumps({"answer": 42}))

        provider = _provider(handler)
        result = provider.structured_generate(
            operation="extract",
            payload={"task_id": "t1", "prompt": "计算", "sources": []},
            response_schema=Answer,
        )
        assert isinstance(result, Answer)
        assert result.answer == 42
        # 请求形状：POST /chat/completions + Bearer 头 + json_object 模式 + 模型名
        request = captured[0]
        assert request.method == "POST"
        # base_url 自带路径前缀（/compatible-mode/v1），端点以后缀断言
        assert request.url.path.endswith(CHAT_COMPLETIONS_URL_PATH)
        assert request.headers["Authorization"] == f"Bearer {SENTINEL_KEY}"
        body = json.loads(request.content)
        assert body["model"] == "qwen-plus"
        assert body["response_format"] == {"type": "json_object"}
        assert body["messages"][0]["role"] == "system"
        # JSON 模式系统提示【阶段 6 修正】：必须携带目标 JSON Schema（不给结构
        # 模型只能猜键形，填表分析嵌套决策首次真实调用即解析失败），且不携带
        # 原文模式的图片占位符关联口径。
        system_content = body["messages"][0]["content"]
        assert system_content.startswith("你是结构化数据助手，执行操作 extract：")
        assert "只输出一个符合下方 JSON Schema 的 JSON 对象" in system_content
        assert "目标 JSON Schema：" in system_content
        assert '"answer"' in system_content  # Schema 序列化包含字段名
        assert "占位符对应随请求附上的同名图片" not in system_content

    def test_json_mode_truncates_overlong_strings_to_schema_max_length(self):
        """输出卫生【阶段 6 实测教训】：模型对 maxLength 遵从度低（excerpt 整段
        复制 600+ 字符），适配器按 Schema maxLength 截断后再交校验——只影响
        Schema 显式声明上限的字符串，未声明上限的字符串原样保留。可空字段
        （Optional[str]）的约束藏在 anyOf 分支里，同样必须截断（实测首版
        漏下探 anyOf 导致填表分析 excerpt 仍超限）。"""

        class Capped(BaseModel):
            excerpt: str = Field(max_length=10)
            optional_excerpt: str | None = Field(default=None, max_length=10)
            note: str

        provider = _provider(
            lambda request: _chat_response(
                json.dumps(
                    {
                        "excerpt": "x" * 25,
                        "optional_excerpt": "o" * 25,
                        "note": "y" * 25,
                    }
                )
            )
        )
        result = provider.structured_generate(
            operation="analyze",
            payload={"task_id": "t1", "sources": []},
            response_schema=Capped,
        )
        assert isinstance(result, Capped)
        assert result.excerpt == "x" * 10  # 超长截断到 Schema 上限
        assert result.optional_excerpt == "o" * 10  # anyOf 可空分支同样截断
        assert result.note == "y" * 25  # 无上限声明的字符串不截断

    def test_markdown_mode_returns_raw_content(self):
        captured: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            captured.append(request)
            # 原文模式：应答即 Markdown，不要求 JSON
            return _chat_response("# 生成结果\n\n正文内容")

        provider = _provider(handler)
        result = provider.structured_generate(
            operation="generate_output",
            payload={"task_id": "t1", "analysis_version": 2, "prompt": "p", "sources": []},
            response_schema=GenerationOutput,
        )
        assert isinstance(result, GenerationOutput)
        assert result.markdown.startswith("# 生成结果")
        assert result.analysis_version == 2
        # 系统提示：既有任务口径保留，并补充图片占位符关联口径（多模态计划步骤 5）
        body = json.loads(captured[0].content)
        system_content = body["messages"][0]["content"]
        assert body["messages"][0]["role"] == "system"
        assert "按用户提供的任务材料输出 Markdown 正文" in system_content
        assert "占位符对应随请求附上的同名图片" in system_content
        # 原文模式不启用 json_object 强制格式
        assert "response_format" not in body

    def test_markdown_mode_with_images_sends_multimodal_content_array(self):
        """多模态【2026-09】：payload.images → image_url 内容分片数组，图片
        base64 不进文本 JSON；纯文本载荷保持 content 为字符串。"""
        captured: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            captured.append(request)
            return _chat_response("# 生成结果")

        provider = _provider(handler)
        data_url = "data:image/jpeg;base64," + base64.b64encode(b"img-bytes").decode()
        provider.structured_generate(
            operation="generate",
            payload={
                "task_id": "t1",
                "analysis_version": 1,
                "prompt": "生成简历",
                "sources": [{"file_name": "材料.txt", "content": "正文"}],
                "images": [{"file_name": "个人照.jpg", "data_url": data_url}],
            },
            response_schema=GenerationOutput,
        )

        body = json.loads(captured[0].content)
        user_message = body["messages"][1]
        # 多模态形态：content 是分片数组（文本在前、图片随后）
        assert isinstance(user_message["content"], list)
        text_part = user_message["content"][0]
        # 文本分片承载文本载荷 JSON（提示词/来源正文）；图片 base64 不在文本内
        assert text_part["type"] == "text"
        assert "生成简历" in text_part["text"]
        assert "个人照.jpg" not in text_part["text"]
        assert "base64" not in text_part["text"]
        assert user_message["content"][1] == {
            "type": "image_url",
            "image_url": {"url": data_url},
        }

    def test_text_only_payload_keeps_plain_string_content(self):
        """无 images 键：用户消息 content 保持纯字符串（既有契约不回归）。"""
        captured: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            captured.append(request)
            return _chat_response("# 生成结果")

        provider = _provider(handler)
        provider.structured_generate(
            operation="generate",
            payload={
                "task_id": "t1",
                "analysis_version": 1,
                "prompt": "生成",
                "sources": [{"file_name": "a.txt", "content": "正文"}],
            },
            response_schema=GenerationOutput,
        )

        body = json.loads(captured[0].content)
        assert isinstance(body["messages"][1]["content"], str)
        assert "base64" not in body["messages"][1]["content"]

    def test_base_url_is_configurable(self):
        captured: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            captured.append(request)
            return _chat_response(json.dumps({"answer": 1}))

        provider = _provider(handler, base_url="https://example.test/v2")
        provider.structured_generate(operation="op", payload={}, response_schema=Answer)
        assert str(captured[0].url) == "https://example.test/v2/chat/completions"

    def test_timeout_maps_to_provider_timeout_retryable(self):
        def handler(request: httpx.Request) -> httpx.Response:
            raise httpx.ReadTimeout("模拟上游超时")

        provider = _provider(handler)
        with pytest.raises(EasyFillError) as excinfo:
            provider.structured_generate(operation="op", payload={}, response_schema=Answer)
        assert excinfo.value.code == CODE_PROVIDER_TIMEOUT
        assert excinfo.value.retryable is True
        assert excinfo.value.status_code == 504
        # 安全断言：错误信息不携带 Key 原值
        assert SENTINEL_KEY not in excinfo.value.message

    def test_transport_error_maps_to_provider_timeout(self):
        def handler(request: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("模拟网络不可达")

        provider = _provider(handler)
        with pytest.raises(EasyFillError) as excinfo:
            provider.structured_generate(operation="op", payload={}, response_schema=Answer)
        assert excinfo.value.code == CODE_PROVIDER_TIMEOUT
        assert excinfo.value.retryable is True

    @pytest.mark.parametrize("status", [401, 403])
    def test_auth_failure_maps_to_binding_unavailable(self, status):
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(status, json={"error": {"message": "bad key"}})

        provider = _provider(handler)
        with pytest.raises(EasyFillError) as excinfo:
            provider.structured_generate(operation="op", payload={}, response_schema=Answer)
        assert excinfo.value.code == CODE_PROVIDER_TASK_BINDING_UNAVAILABLE
        assert excinfo.value.retryable is False
        assert excinfo.value.status_code == 503
        # 厂商错误文本不透出
        assert "bad key" not in excinfo.value.message

    @pytest.mark.parametrize("status", [429, 500, 503])
    def test_upstream_unavailable_maps_to_provider_timeout(self, status):
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(status, json={"error": "unavailable"})

        provider = _provider(handler)
        with pytest.raises(EasyFillError) as excinfo:
            provider.structured_generate(operation="op", payload={}, response_schema=Answer)
        # 限流/5xx 与超时同为"上游暂不可用、可重试同一输入"语义
        assert excinfo.value.code == CODE_PROVIDER_TIMEOUT
        assert excinfo.value.retryable is True

    def test_other_client_error_maps_to_invalid_output(self):
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(400, json={"error": "bad request"})

        provider = _provider(handler)
        with pytest.raises(EasyFillError) as excinfo:
            provider.structured_generate(operation="op", payload={}, response_schema=Answer)
        assert excinfo.value.code == CODE_PROVIDER_INVALID_OUTPUT

    @pytest.mark.parametrize(
        "content",
        ["这不是 JSON", '["数组不是对象"]', '{"answer": "非整数"}'],
    )
    def test_unparsable_content_maps_to_invalid_output(self, content):
        def handler(request: httpx.Request) -> httpx.Response:
            return _chat_response(content)

        provider = _provider(handler)
        with pytest.raises(EasyFillError) as excinfo:
            provider.structured_generate(operation="op", payload={}, response_schema=Answer)
        assert excinfo.value.code == CODE_PROVIDER_INVALID_OUTPUT
        assert excinfo.value.status_code == 502

    def test_malformed_response_shape_maps_to_invalid_output(self):
        def handler(request: httpx.Request) -> httpx.Response:
            # 缺失 choices 结构：应答形状异常
            return httpx.Response(200, json={"unexpected": True})

        provider = _provider(handler)
        with pytest.raises(EasyFillError) as excinfo:
            provider.structured_generate(operation="op", payload={}, response_schema=Answer)
        assert excinfo.value.code == CODE_PROVIDER_INVALID_OUTPUT


class TestCheckChain:
    def test_validate_config_without_network(self):
        # 空 Key → 配置无效（无任何网络请求）
        provider = BailianProvider(ApiKeyMaterial(""))
        result = provider.validate_config()
        assert result.config_valid is False
        assert result.error is not None
        # 已配置 Key → 配置有效
        configured = BailianProvider(ApiKeyMaterial(SENTINEL_KEY))
        assert configured.validate_config().config_valid is True

    def test_health_check_200_is_healthy(self):
        def handler(request: httpx.Request) -> httpx.Response:
            assert request.url.path.endswith(MODELS_URL_PATH)
            return httpx.Response(200, json={"data": []})

        result = _provider(handler).health_check()
        assert result.health == "healthy"
        assert result.error is None

    def test_health_check_auth_failure_is_degraded(self):
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(401, json={})

        result = _provider(handler).health_check()
        assert result.health == "degraded"

    def test_health_check_unreachable_is_unavailable(self):
        def handler(request: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("模拟不可达")

        result = _provider(handler).health_check()
        assert result.health == "unavailable"

    def test_auth_check_statuses(self):
        def ok_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, json={"data": []})

        def denied_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(403, json={})

        def unreachable_handler(request: httpx.Request) -> httpx.Response:
            raise httpx.ReadTimeout("模拟超时")

        assert _provider(ok_handler).auth_check().auth_status == "valid"
        assert _provider(denied_handler).auth_check().auth_status == "invalid"
        assert _provider(unreachable_handler).auth_check().auth_status == "unknown"

    def test_structured_output_check_round_trip(self):
        def handler(request: httpx.Request) -> httpx.Response:
            # 探针走 JSON 模式：返回可解析 JSON 即通过
            return _chat_response(json.dumps({"ok": True}))

        result = _provider(handler).structured_output_check()
        assert result.structured_output_valid is True

    def test_structured_output_check_failure(self):
        def handler(request: httpx.Request) -> httpx.Response:
            return _chat_response("not-json")

        result = _provider(handler).structured_output_check()
        assert result.structured_output_valid is False
        assert result.error is not None

    def test_direct_context_check_is_local_consistency(self):
        # 直接上下文自检不发起网络请求
        provider = BailianProvider(ApiKeyMaterial(SENTINEL_KEY))
        result = provider.direct_context_check()
        assert result.direct_context_valid is True


class TestFileCapabilities:
    def test_prepare_file_rejects_native_transport(self):
        from src.agent.providers.base import WholeFileInput

        provider = BailianProvider(ApiKeyMaterial(SENTINEL_KEY))
        native = WholeFileInput.model_validate(
            {
                "task_file_id": "tf-1",
                "file_name": "a.xlsx",
                "mime_type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                "content_transport": "native_file",
                "content_ref": "ref-1",
                "content_hash": "c" * 64,
            }
        )
        with pytest.raises(EasyFillError) as excinfo:
            provider.prepare_file(native)
        assert excinfo.value.code == "FILE_UNSUPPORTED"

    def test_prepare_file_accepts_full_text_inline(self):
        from src.agent.providers.base import WholeFileInput

        provider = BailianProvider(ApiKeyMaterial(SENTINEL_KEY))
        text_input = WholeFileInput.model_validate(
            {
                "task_file_id": "tf-1",
                "file_name": "a.txt",
                "mime_type": "text/plain",
                "content_transport": "full_text",
                "content_ref": "ref-1",
                "content_hash": "c" * 64,
            }
        )
        ref = provider.prepare_file(text_input)
        assert ref.provider_file_id.startswith("bailian-inline-")
        assert ref.expires_at is None  # 文本通道无远端对象，无过期时间

    def test_cancel_not_supported(self):
        provider = BailianProvider(ApiKeyMaterial(SENTINEL_KEY))
        with pytest.raises(NotImplementedError):
            provider.cancel("req-1")

    def test_delete_temporary_file_is_noop(self):
        provider = BailianProvider(ApiKeyMaterial(SENTINEL_KEY))
        provider.delete_temporary_file("any")  # 幂等成功，不抛错

    def test_descriptor_declares_no_native_file_no_cancel(self):
        capabilities = BailianProvider(ApiKeyMaterial(SENTINEL_KEY)).descriptor().capabilities
        # qwen3.6+ 原生多模态【2026-09】：图片以 image_url 内容分片进入请求
        assert capabilities.image_input is True
        assert capabilities.native_file_input is False
        assert capabilities.supports_cancellation is False
        assert capabilities.supports_temporary_file_delete is False
        assert capabilities.auth_modes == ["api_key"]


def _consume_stream(provider, *, payload, response_schema):
    """收集流式事件：中途抛错时先返回已收到的部分（供"中断前已收到增量"断言）。"""
    events = []
    for event in provider.structured_generate_stream(
        operation="generate_output", payload=payload, response_schema=response_schema
    ):
        events.append(event)
    return events


class TestStructuredGenerateStream:
    """流式生成（SSE 批次）：stream=true 解析/多模态携带/错误归一/基线等价。"""

    def test_stream_accumulates_deltas_and_yields_validated_final(self):
        full_text = "# 生成结果\n\n正文第一段\n\n结论"
        captured: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            captured.append(request)
            # 额外插入：注释保活行与 role 声明块（均不产生增量，验证容忍口径）
            return _sse_response(
                "# 生成结果\n\n",
                "正文第一段\n\n",
                "结论",
                extra_lines=(
                    ": keep-alive",
                    json.dumps({"choices": [{"delta": {"role": "assistant"}}]}),
                ),
            )

        provider = _provider(handler)
        events = _consume_stream(
            provider,
            payload={
                "task_id": "t1",
                "analysis_version": 2,
                "prompt": "p",
                "sources": [{"file_name": "a.txt", "content": "正文"}],
            },
            response_schema=GenerationOutput,
        )

        deltas = [event for event in events if isinstance(event, StreamDelta)]
        finals = [event for event in events if isinstance(event, StreamFinal)]
        # 增量拼接 == 完整应答；非增量行不产生 delta
        assert [delta.text for delta in deltas] == ["# 生成结果\n\n", "正文第一段\n\n", "结论"]
        assert len(finals) == 1
        assert events[-1] is finals[0]
        final = finals[0].result
        assert isinstance(final, GenerationOutput)
        assert final.markdown == full_text
        assert final.analysis_version == 2
        # 请求形状：POST /chat/completions + stream 位 + Bearer 头
        request = captured[0]
        assert request.method == "POST"
        assert request.url.path.endswith(CHAT_COMPLETIONS_URL_PATH)
        assert request.headers["Authorization"] == f"Bearer {SENTINEL_KEY}"
        body = json.loads(request.content)
        assert body["stream"] is True
        # 原文模式不强制 JSON 格式
        assert "response_format" not in body

    def test_stream_request_carries_multimodal_content_parts(self):
        """多模态流式请求：用户消息仍为 image_url 内容分片数组，原样携带。"""
        captured: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            captured.append(request)
            return _sse_response("# 生成结果")

        provider = _provider(handler)
        data_url = "data:image/jpeg;base64," + base64.b64encode(b"img-bytes").decode()
        _consume_stream(
            provider,
            payload={
                "task_id": "t1",
                "analysis_version": 1,
                "prompt": "生成简历",
                "sources": [{"file_name": "材料.txt", "content": "正文"}],
                "images": [{"file_name": "个人照.jpg", "data_url": data_url}],
            },
            response_schema=GenerationOutput,
        )

        body = json.loads(captured[0].content)
        assert body["stream"] is True
        user_message = body["messages"][1]
        # 多模态形态与非流式同形：content 是分片数组（文本在前、图片随后）
        assert isinstance(user_message["content"], list)
        text_part = user_message["content"][0]
        assert text_part["type"] == "text"
        assert "生成简历" in text_part["text"]
        assert "base64" not in text_part["text"]
        assert user_message["content"][1] == {
            "type": "image_url",
            "image_url": {"url": data_url},
        }

    def test_stream_accumulation_equals_nonstream_baseline(self):
        """核心契约：流式累积全文 == 同输入的非流式基线。"""
        full_text = "# 标题\n\n第一段正文\n\n第二段正文\n\n结论段"

        def stream_handler(request: httpx.Request) -> httpx.Response:
            return _sse_response("# 标题\n\n", "第一段正文\n\n", "第二段正文\n\n", "结论段")

        def nonstream_handler(request: httpx.Request) -> httpx.Response:
            return _chat_response(full_text)

        stream_provider = _provider(stream_handler)
        nonstream_provider = _provider(nonstream_handler)
        payload = {
            "task_id": "t1",
            "analysis_version": 5,
            "prompt": "p",
            "sources": [{"file_name": "a.txt", "content": "正文"}],
        }

        events = _consume_stream(stream_provider, payload=payload, response_schema=GenerationOutput)
        accumulated = "".join(event.text for event in events if isinstance(event, StreamDelta))
        baseline = nonstream_provider.structured_generate(
            operation="generate_output", payload=payload, response_schema=GenerationOutput
        )
        assert accumulated == full_text == baseline.markdown

    def test_stream_json_mode_parses_accumulated_json(self):
        # JSON 模式流式：跨增量撕裂的 JSON 文本累积后仍可解析
        json_text = json.dumps({"answer": 42}, ensure_ascii=False)
        middle = len(json_text) // 2
        captured: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            captured.append(request)
            return _sse_response(json_text[:middle], json_text[middle:])

        provider = _provider(handler)
        events = _consume_stream(
            provider,
            payload={"task_id": "t1", "prompt": "计算", "sources": []},
            response_schema=Answer,
        )
        finals = [event for event in events if isinstance(event, StreamFinal)]
        assert len(finals) == 1
        assert isinstance(finals[0].result, Answer)
        assert finals[0].result.answer == 42
        # JSON 模式流式请求同时携带 json_object 与 stream 位
        body = json.loads(captured[0].content)
        assert body["stream"] is True
        assert body["response_format"] == {"type": "json_object"}

    def test_stream_midstream_transport_error_maps_to_provider_timeout(self):
        """中途传输错误归一 PROVIDER_TIMEOUT：中断前已收到的增量保持可见。"""

        def interrupted_content():
            # 首块正常送达，第二块读取时上游断流（读超时/连接中断同型）
            yield _sse_chunk_line("第一段\n\n").encode("utf-8")
            raise httpx.ReadTimeout("模拟流中途断开")

        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, content=interrupted_content())

        provider = _provider(handler)
        received = []
        with pytest.raises(EasyFillError) as excinfo:
            for event in provider.structured_generate_stream(
                operation="generate_output",
                payload={"task_id": "t1", "analysis_version": 1, "prompt": "p", "sources": []},
                response_schema=GenerationOutput,
            ):
                received.append(event)
        # 中断前已收到增量，随后归一为 PROVIDER_TIMEOUT（retryable、不裸抛 httpx）
        assert [event.text for event in received] == ["第一段\n\n"]
        assert excinfo.value.code == CODE_PROVIDER_TIMEOUT
        assert excinfo.value.retryable is True
        assert excinfo.value.status_code == 504
        assert SENTINEL_KEY not in excinfo.value.message

    @pytest.mark.parametrize("status", [429, 500])
    def test_stream_upstream_unavailable_maps_to_provider_timeout(self, status):
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(status, json={"error": "unavailable"})

        provider = _provider(handler)
        with pytest.raises(EasyFillError) as excinfo:
            _consume_stream(
                provider,
                payload={"task_id": "t1", "analysis_version": 1, "prompt": "p", "sources": []},
                response_schema=GenerationOutput,
            )
        # 与非流式同口径：429/5xx → PROVIDER_TIMEOUT（上游暂不可用）
        assert excinfo.value.code == CODE_PROVIDER_TIMEOUT
        assert excinfo.value.retryable is True

    def test_stream_auth_failure_maps_to_binding_unavailable(self):
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(401, json={"error": {"message": "bad key"}})

        provider = _provider(handler)
        with pytest.raises(EasyFillError) as excinfo:
            _consume_stream(
                provider,
                payload={"task_id": "t1", "analysis_version": 1, "prompt": "p", "sources": []},
                response_schema=GenerationOutput,
            )
        assert excinfo.value.code == CODE_PROVIDER_TASK_BINDING_UNAVAILABLE
        assert "bad key" not in excinfo.value.message

    def test_stream_final_validation_failure_maps_to_invalid_output(self):
        class ImpossibleOutput(BaseModel):
            markdown: str
            # 上游无法满足的必填字段 → final 校验失败
            real_model_confidence: float

        def handler(request: httpx.Request) -> httpx.Response:
            return _sse_response("# 有正文但 schema 无法满足")

        provider = _provider(handler)
        received = []
        with pytest.raises(EasyFillError) as excinfo:
            for event in provider.structured_generate_stream(
                operation="generate_output",
                payload={"task_id": "t1", "analysis_version": 1, "prompt": "p", "sources": []},
                response_schema=ImpossibleOutput,
            ):
                received.append(event)
        # 增量可先流出，final 校验失败归一 PROVIDER_INVALID_OUTPUT
        assert received and isinstance(received[0], StreamDelta)
        assert excinfo.value.code == CODE_PROVIDER_INVALID_OUTPUT
        assert excinfo.value.status_code == 502

    def test_stream_empty_content_maps_to_invalid_output(self):
        def handler(request: httpx.Request) -> httpx.Response:
            # 只有 [DONE] 终止标记：累积为空，无法产出目标结构
            return _sse_response()

        provider = _provider(handler)
        with pytest.raises(EasyFillError) as excinfo:
            _consume_stream(
                provider,
                payload={"task_id": "t1", "analysis_version": 1, "prompt": "p", "sources": []},
                response_schema=GenerationOutput,
            )
        assert excinfo.value.code == CODE_PROVIDER_INVALID_OUTPUT
