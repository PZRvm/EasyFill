"""百炼 Provider：OpenAI 兼容 chat completions 端点的受控 httpx 客户端。

阶段 5 计划步骤 7 口径：
- 同步 ``httpx.Client`` + OpenAI 兼容端点（默认
  ``https://dashscope.aliyuncs.com/compatible-mode/v1``，base_url/model 可经
  provider_config.service_config_json 覆盖）；不引入 dashscope SDK；
- 真实网络调用必须可注入替换：构造参数 ``transport`` 供测试传入
  ``httpx.MockTransport``，仓库测试绝不外呼真实百炼；
- 超时归一 ``PROVIDER_TIMEOUT``（504、retryable）；输出解析失败归一
  ``PROVIDER_INVALID_OUTPUT``（502）；非 2xx 按骨架 §11 已启用错误码归一
  （鉴权失败 → PROVIDER_TASK_BINDING_UNAVAILABLE；限流/5xx/网络不可达 →
  PROVIDER_TIMEOUT，语义为"上游暂不可用，可重试同一输入"）。

SSE 流式改造批次（2026-09-05）新增 ``structured_generate_stream``：
- ``httpx.Client.stream`` + 请求体 ``stream: true``，逐行解析上游 SSE
  ``choices[0].delta.content`` 累积并转发 delta，流毕按非流式同口径校验后
  yield final（payload 形状与 ``structured_generate`` 完全一致，多模态
  images 分片仍为 ``image_url`` 内容分片数组原样携带）；
- 错误归一沿用 ``_request`` 口径：读超时 = chunk 间空闲 60s，连接/传输
  错误与流中断同样归一，不裸抛 httpx 异常。

安全规则：
- API Key 经 auth/api_key.py 从服务端配置读取，仅内存持有；请求头组装是
  唯一取值出口，Key 永不出现在日志、异常文本与错误载荷中；
- 日志只记录状态码与异常类型名，不记录响应正文与请求体。
"""

import json
import logging
from collections.abc import Callable, Iterator, Mapping
from datetime import datetime
from typing import Any

import httpx
from pydantic import BaseModel, ValidationError

from src.agent.providers.auth.api_key import ApiKeyMaterial
from src.agent.providers.base import (
    ProviderCapabilities,
    ProviderCheckResult,
    ProviderDescriptor,
    ProviderFileRef,
    StreamDelta,
    StreamEvent,
    StreamFinal,
    WholeFileInput,
)
from src.errors import (
    CODE_PROVIDER_INVALID_OUTPUT,
    CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
    CODE_PROVIDER_TIMEOUT,
    EasyFillError,
)
from src.persistence.models import beijing_now

_logger = logging.getLogger(__name__)

# ---- 固定标识与默认口径 ------------------------------------------------------

BAILIAN_PROVIDER_ID = "bailian"
BAILIAN_DISPLAY_NAME = "阿里云百炼（OpenAI 兼容）"
BAILIAN_ADAPTER_VERSION = "1.0.0"
BAILIAN_CAPABILITY_VERSION = "direct-context-v1"
# 默认模型与保守能力口径：均可经构造参数（来自 provider_config 的
# service_config_json / capability_snapshot_json）覆盖；默认值是服务端保守声明，
# 不代表厂商对特定模型的最终规格
BAILIAN_DEFAULT_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1"
BAILIAN_DEFAULT_MODEL_ID = "qwen-plus"
BAILIAN_DEFAULT_MAX_CONTEXT = 131_072
BAILIAN_DEFAULT_MAX_OUTPUT = 8_192
# 生成任务（多模态大载荷 + 长正文）实测约 50s，60s 贴边导致偶发 504；
# 120s 为非流式通道的保守上限。
BAILIAN_DEFAULT_TIMEOUT_SECONDS = 120.0
# 流式通道读超时口径（SSE 改造批次冻结）：httpx read timeout 作用于"两次
# chunk 之间"的空闲等待——流式生成整体可远超非流式上限，但相邻增量之间
# 不应静默超过 60s，超时按 PROVIDER_TIMEOUT 归一。连接/写入/池等待仍沿用
# 非流式保守上限（timeout_seconds）。
BAILIAN_STREAM_READ_TIMEOUT_SECONDS = 60.0
# SSE 上游终止标记（OpenAI 兼容流式协议约定）
_SSE_DONE_MARKER = "[DONE]"
_SSE_DATA_PREFIX = "data:"
# 文本通道支持的 MIME（内容经 MarkItDown 适配为 full_text 后进入请求）
BAILIAN_SUPPORTED_MIME_TYPES = (
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/pdf",
    "text/plain",
    "image/png",
    "image/jpeg",
)

# ---- 对外固定脱敏文案（不透出响应正文与厂商错误文本） ------------------------

TIMEOUT_MESSAGE = "百炼服务响应超时，请稍后重试同一输入集"
UNAVAILABLE_MESSAGE = "百炼服务暂时不可用，请稍后重试"
AUTH_FAILED_MESSAGE = "百炼鉴权失败，请检查服务端 API Key 配置"
REQUEST_REJECTED_MESSAGE = "百炼拒绝了本次请求，请调整输入后重试"
INVALID_OUTPUT_MESSAGE = "百炼返回内容无法解析为目标结构"
FILE_TRANSPORT_UNSUPPORTED_MESSAGE = "百炼文本通道不支持该内容传输模式，文件需先完成内容适配"

# 结构化探针（structured_output_check）用的最小请求与期望应答
_PROBE_OPERATION = "structured_output_probe"
_PROBE_EXPECTED_JSON = '{"ok": true}'


class BailianProvider:
    """百炼 Provider：实现 LLMProvider 协议的 OpenAI 兼容 HTTP 适配器。"""

    def __init__(
        self,
        api_key_material: ApiKeyMaterial,
        *,
        base_url: str = BAILIAN_DEFAULT_BASE_URL,
        model_id: str | None = BAILIAN_DEFAULT_MODEL_ID,
        timeout_seconds: float = BAILIAN_DEFAULT_TIMEOUT_SECONDS,
        transport: httpx.BaseTransport | None = None,
        now_fn: Callable[[], datetime] = beijing_now,
    ) -> None:
        """构造不做任何网络请求；transport 为测试注入缝（MockTransport）。"""
        self._api_key_material = api_key_material
        self._base_url = base_url.rstrip("/")
        # None 时回退内置默认（registry 传 config.BAILIAN_MODEL_ID or None）
        self._model_id = model_id or BAILIAN_DEFAULT_MODEL_ID
        self._timeout_seconds = timeout_seconds
        self._transport = transport
        self._now_fn = now_fn

    # ---- 内部：请求执行与错误归一 ------------------------------------------

    def _normalize_transport_error(
        self, method: str, path: str, error: httpx.TransportError
    ) -> EasyFillError:
        """httpx 超时/传输异常 → PROVIDER_TIMEOUT（非流式/流式共用同一脱敏口径）。

        TimeoutException 细分超时文案，其余 TransportError（连接失败/流中断/
        协议错误）按"上游暂不可用"文案；两者均 retryable。
        """
        if isinstance(error, httpx.TimeoutException):
            _logger.warning("百炼请求超时：%s %s（%s）", method, path, type(error).__name__)
            return EasyFillError(
                CODE_PROVIDER_TIMEOUT, TIMEOUT_MESSAGE, status_code=504, retryable=True
            )
        _logger.warning("百炼网络不可达：%s %s（%s）", method, path, type(error).__name__)
        return EasyFillError(
            CODE_PROVIDER_TIMEOUT, UNAVAILABLE_MESSAGE, status_code=504, retryable=True
        )

    def _raise_for_status(self, method: str, path: str, response: httpx.Response) -> None:
        """按骨架 §11 归一非 2xx 应答（非流式请求与流式响应共用同一口径）。

        - 401/403 → PROVIDER_TASK_BINDING_UNAVAILABLE（凭据失效，绑定不可服务）；
        - 429/5xx → PROVIDER_TIMEOUT（上游暂不可用或需要稍后重试）；
        - 其余 4xx → PROVIDER_INVALID_OUTPUT（请求被上游拒绝）。
        日志仅记录方法/路径/状态码，不含请求体与响应体。
        """
        if response.status_code in (401, 403):
            _logger.warning("百炼鉴权失败：%s %s -> %d", method, path, response.status_code)
            raise EasyFillError(
                CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
                AUTH_FAILED_MESSAGE,
                status_code=503,
                retryable=False,
            )
        if response.status_code == 429 or response.status_code >= 500:
            _logger.warning("百炼上游暂不可用：%s %s -> %d", method, path, response.status_code)
            raise EasyFillError(
                CODE_PROVIDER_TIMEOUT, UNAVAILABLE_MESSAGE, status_code=504, retryable=True
            )
        if response.status_code >= 400:
            _logger.warning("百炼拒绝请求：%s %s -> %d", method, path, response.status_code)
            raise EasyFillError(
                CODE_PROVIDER_INVALID_OUTPUT,
                REQUEST_REJECTED_MESSAGE,
                status_code=502,
                retryable=False,
            )

    def _request(
        self, method: str, path: str, *, json_body: dict[str, Any] | None
    ) -> httpx.Response:
        """执行一次受控 HTTP 请求并归一上游失败。

        归一口径（全部落在骨架 §11 已启用错误码内）：
        - httpx.TimeoutException / TransportError 与 429/5xx → PROVIDER_TIMEOUT
          （上游暂不可用或需要稍后重试，retryable=true）；
        - 401/403 → PROVIDER_TASK_BINDING_UNAVAILABLE（凭据失效，绑定不可服务）；
        - 其余非 2xx → PROVIDER_INVALID_OUTPUT（请求被上游拒绝）。
        日志仅记录方法/路径/状态码/异常类型，不含请求体、响应体与凭据。
        """
        try:
            with httpx.Client(
                transport=self._transport,
                base_url=self._base_url,
                timeout=self._timeout_seconds,
            ) as client:
                response = client.request(
                    method,
                    path,
                    json=json_body,
                    headers=self._api_key_material.authorization_header(),
                )
        except httpx.TransportError as error:
            # TimeoutException 是 TransportError 子类：细分文案在助手内判定
            raise self._normalize_transport_error(method, path, error) from error

        self._raise_for_status(method, path, response)
        return response

    # ---- 描述与能力 ---------------------------------------------------------

    def descriptor(self) -> ProviderDescriptor:
        """返回百炼能力声明；健康/认证为声明快照（真实状态由检查链探测）。"""
        capabilities = ProviderCapabilities(
            structured_output=True,
            text_input=True,
            # qwen3.6/3.7/3.8 系列为原生多模态【2026-09】：OpenAI 兼容端点直接
            # 接受 image_url（base64 data URL）内容分片，图片随请求进入模型。
            image_input=True,
            native_file_input=False,
            supported_mime_types=list(BAILIAN_SUPPORTED_MIME_TYPES),
            max_files_per_request=8,
            max_file_bytes=10_485_760,
            max_context=BAILIAN_DEFAULT_MAX_CONTEXT,
            max_output=BAILIAN_DEFAULT_MAX_OUTPUT,
            context_unit="token",
            supports_cancellation=False,
            supports_temporary_file_delete=False,
            auth_modes=["api_key"],
        )
        return ProviderDescriptor(
            provider_id=BAILIAN_PROVIDER_ID,
            display_name=BAILIAN_DISPLAY_NAME,
            adapter_version=BAILIAN_ADAPTER_VERSION,
            capability_version=BAILIAN_CAPABILITY_VERSION,
            model_id=self._model_id,
            capabilities=capabilities,
            health="unknown",
            auth_status="valid" if self._api_key_material.configured else "unknown",
            checked_at=self._now_fn(),
        )

    # ---- 检查链五步 ---------------------------------------------------------

    def _check_result(self, **overrides: Any) -> ProviderCheckResult:
        """构造检查结果；overrides 覆盖探测结论位与可选 error 载荷。"""
        result: dict[str, Any] = {
            "provider_id": BAILIAN_PROVIDER_ID,
            "checked_at": self._now_fn(),
        }
        result.update(overrides)
        return ProviderCheckResult.model_validate(result)

    def _error_payload(self, error: EasyFillError) -> dict[str, Any]:
        """EasyFillError → ProviderCheckResult.error 载荷（脱敏 code/message/retryable）。"""
        return {
            "error": {
                "code": error.code,
                "message": error.message,
                "retryable": error.retryable,
            }
        }

    def validate_config(self) -> ProviderCheckResult:
        """配置校验（无网络）：Key 已配置、base_url 与 model_id 非空。"""
        valid = self._api_key_material.configured and bool(self._base_url) and bool(self._model_id)
        overrides: dict[str, Any] = {
            "config_valid": valid,
            "auth_status": "valid" if valid else "unknown",
        }
        if not valid:
            overrides.update(
                self._error_payload(
                    EasyFillError(
                        CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
                        "百炼服务端配置不完整（API Key 未配置）",
                        status_code=503,
                        retryable=False,
                    )
                )
            )
        return self._check_result(**overrides)

    def health_check(self) -> ProviderCheckResult:
        """健康探针：GET /models；200=healthy，鉴权失败=degraded，不可达=unavailable。"""
        base = {"config_valid": self._api_key_material.configured}
        try:
            self._request("GET", "/models", json_body=None)
        except EasyFillError as error:
            # 401/403 → 服务可达但凭据无效（degraded）；网络/超时/上游故障 → unavailable
            auth_failed = error.code == CODE_PROVIDER_TASK_BINDING_UNAVAILABLE
            health = "degraded" if auth_failed else "unavailable"
            return self._check_result(**base, health=health, **self._error_payload(error))
        return self._check_result(**base, health="healthy", auth_status="valid")

    def auth_check(self) -> ProviderCheckResult:
        """认证探针：GET /models；200=valid，401/403=invalid，其余=unknown。"""
        base = {"config_valid": self._api_key_material.configured}
        try:
            self._request("GET", "/models", json_body=None)
        except EasyFillError as error:
            if error.code == CODE_PROVIDER_TASK_BINDING_UNAVAILABLE:
                return self._check_result(
                    **base, auth_status="invalid", **self._error_payload(error)
                )
            return self._check_result(**base, auth_status="unknown", **self._error_payload(error))
        return self._check_result(**base, auth_status="valid")

    def structured_output_check(self) -> ProviderCheckResult:
        """结构化输出探针：发一次最小 json_object 请求并解析应答 JSON。"""
        base = {
            "config_valid": self._api_key_material.configured,
            "auth_status": "valid" if self._api_key_material.configured else "unknown",
        }
        try:
            content = self._chat_completion_content(
                system_instruction="你是结构化输出探针：只输出 JSON。",
                user_message_content=_PROBE_OPERATION,
                force_json_mode=True,
            )
            self._parse_json_content(content)
        except EasyFillError as error:
            # 探针失败：健康/认证维度由前序检查判定，这里只报告结构化输出不可用
            return self._check_result(**base, **self._error_payload(error))
        return self._check_result(**base, health="healthy", structured_output_valid=True)

    def direct_context_check(self) -> ProviderCheckResult:
        """直接上下文自检（无网络）：能力声明自洽（正数上下文/输出上限 + 文本输入）。"""
        descriptor = self.descriptor()
        capabilities = descriptor.capabilities
        valid = (
            capabilities.max_context > 0
            and capabilities.max_output > 0
            and capabilities.text_input
            and capabilities.structured_output
        )
        overrides: dict[str, Any] = {
            "config_valid": self._api_key_material.configured,
            "health": "healthy",
            "auth_status": "valid" if self._api_key_material.configured else "unknown",
            "structured_output_valid": True,
            "direct_context_valid": valid,
        }
        if not valid:
            overrides.update(
                self._error_payload(
                    EasyFillError(
                        CODE_PROVIDER_INVALID_OUTPUT,
                        "百炼能力声明不自洽，无法执行直接上下文工作流",
                        status_code=502,
                        retryable=False,
                    )
                )
            )
        return self._check_result(**overrides)

    # ---- 文件准备 / 取消 / 临时文件删除 ------------------------------------

    def prepare_file(self, file_input: WholeFileInput) -> ProviderFileRef:
        """文本通道文件准备：适配后的文本内容直接进入请求体，无远端临时对象。

        native_file/image 传输模式不被文本通道支持 → FILE_UNSUPPORTED（整批
        原子语义由上层保证）；文本模式返回内容寻址的 inline 引用（无过期时间）。
        """
        if file_input.content_transport not in ("full_text", "full_workbook"):
            raise EasyFillError(
                "FILE_UNSUPPORTED",
                FILE_TRANSPORT_UNSUPPORTED_MESSAGE,
                status_code=400,
                retryable=False,
            )
        return ProviderFileRef(
            provider_file_id=f"{BAILIAN_PROVIDER_ID}-inline-{file_input.content_hash[:16]}",
            task_id=None,
            analysis_version=None,
            content_hash=file_input.content_hash,
            expires_at=None,
        )

    def cancel(self, request_id: str) -> None:
        """OpenAI 兼容端点无请求级取消 API：能力声明 supports_cancellation=False，
        调用即视为协议误用（由工作流在能力位上分流，不应到达这里）。"""
        raise NotImplementedError(
            "百炼 OpenAI 兼容端点不支持请求取消（supports_cancellation=False）"
        )

    def delete_temporary_file(self, file_id: str) -> None:
        """无远端临时对象可删（能力声明 supports_temporary_file_delete=False）：
        幂等成功，由生命周期登记侧记录能力限制与预计过期。"""

    # ---- 结构化生成 ---------------------------------------------------------

    def _build_generation_messages(
        self,
        *,
        operation: str,
        payload: Mapping[str, Any],
        response_schema: type[BaseModel],
    ) -> tuple[str, str | list[dict[str, Any]], bool]:
        """构建 system 提示与用户消息内容（流式/非流式共用，载荷形状零变更）。

        返回 (system_instruction, user_message_content, raw_text_mode)：
        - raw_text_mode（schema 含 markdown 字段）→ 应答即 Markdown 的原文
          模式提示词（含图片占位符关联口径），否则为 JSON 模式提示词；
        - 图片分片【2026-09 多模态】：payload.images 由生成节点组装（file_name
          + base64 data URL），不进入文本 JSON（避免 base64 撑爆文本分片），
          改为独立 image_url 内容分片随请求进入模型——文本分片在前、图片
          分片随后；纯文本载荷 content 保持字符串（既有契约不回归）。
        """
        raw_text_mode = "markdown" in response_schema.model_fields
        # 填表分析的条件性契约（2026-09-06 实测）：ANL-005/006/DEC-002 的"字段集合
        # 一致、Confirmed 必须带来源、Conflict ≥2 候选"无法用 JSON Schema 表达，
        # 模型不点名就会违反（首测 B6 证件类型 Confirmed 零来源被校验拒绝；修正后
        # 又出现自造 source_id="target"）。声明集合来自输入 sources，逐字点名。
        analyze_rules = ""
        if operation == "analyze":
            declared_ids = [
                str(source.get("source_id"))
                for source in (payload.get("sources") or [])
                if isinstance(source, Mapping) and source.get("source_id")
            ]
            analyze_rules = (
                "\n填表分析追加约束：fields 的字段集合必须与输入 form_schema.fields 完全"
                "一致（逐个 field_id 对应，不得遗漏或新增）；status 为 Confirmed 的字段"
                "必须有非空 proposed_value 且在 sources 中至少引用一个来源——给不出"
                "可靠来源引用的字段应改标 Inferred（带 proposed_value 与 reason，来源"
                "引用可省）或 Missing（无值无候选），绝不允许输出缺少来源的 Confirmed；"
                "status 为 Conflict 的字段必须提供至少 2 个各带来源的 alternatives，"
                "且不给出 proposed_value。来源引用的 source_id 只能取以下输入声明值，"
                "不得引用目标表或自造标识："
                f"{json.dumps(declared_ids, ensure_ascii=False)}。"
                "target（目标工作簿）不是来源，source_id 绝不能填 target 或目标文件名；"
                "form_schema 里的 existing_value 只是原表已有内容快照，不构成证据，"
                "引用来源必须指向输入 sources 中的材料。proposed_value 必须符合该字段"
                "的 data_type：number → 纯数字字符串（可被小数解析，不带单位与文字）；"
                "boolean → true/false；date → YYYY-MM-DD；不符合时改标 Inferred 或 "
                "Missing，不要硬填。"
            )
        # 字段草稿的操作段规则（风险字段 AI 草稿批次步骤 2）：草稿只依据来源材料
        # 撰写、不编造；尊重字段声明的 data_type 与长度上限；无来源引用要求、
        # 不输出解释文本（草稿最终经人工确认保存，输出即内容本身）
        field_draft_rules = ""
        if operation == "field_draft":
            field_draft_rules = (
                "\n字段草稿追加约束：draft_text 只能依据输入 sources 中的材料内容为目标"
                "字段撰写草稿，材料给不出的信息如实留白给用户补充，不得编造；尊重 field"
                "声明的 data_type 与 max_length（超长内容自行精简到上限内，宁短勿超）；"
                "无来源引用要求，draft_text 不携带引用标记、前言与解释文本，只输出"
                "字段建议内容本身。"
            )
        # 操作段规则统一拼装：JSON 模式系统提示末尾追加 + 用户消息末尾重复一遍
        # （收尾指令注意力更强，口径见下方 user_content 注释）
        operation_rules = f"{analyze_rules}{field_draft_rules}"
        system_instruction = (
            f"你是文档生成助手，执行操作 {operation}：按用户提供的任务材料输出 Markdown 正文。"
            "材料文本中的 [图片k：…] 占位符对应随请求附上的同名图片分片，图片内容与其所在文档相关，"
            "请结合两者理解后作答。"
            if raw_text_mode
            # JSON 模式必须随提示下发目标结构【阶段 6 实测教训，2026-09-06】：
            # 只说"输出一个 JSON 对象"而不给 Schema，模型只能猜测键形——
            # 填表分析的嵌套决策结构（fields[].sources[].location）首次真实
            # 调用即解析失败（PROVIDER_INVALID_OUTPUT）。原文模式不受影响。
            # 长度上限要点名强调：模型对 Schema 内的 maxLength 约束遵从度低
            # （excerpt 超 500 被校验拒绝的同批实测），显式重申可显著降低违规率。
            else (
                f"你是结构化数据助手，执行操作 {operation}：只输出一个符合下方 JSON Schema 的"
                " JSON 对象，不输出解释文本，不用 Markdown 代码块包裹。"
                "严格遵守 Schema 的字段名、类型、枚举取值与长度约束——"
                "任何字符串不得超过 Schema 标注的 maxLength，超长内容必须自行精简。\n"
                "目标 JSON Schema："
                f"{json.dumps(response_schema.model_json_schema(), ensure_ascii=False)}"
                f"{operation_rules}"
            )
        )
        images = payload.get("images") or []
        image_data_urls = [item["data_url"] for item in images if isinstance(item, dict)]
        text_payload = {key: value for key, value in payload.items() if key != "images"}
        user_content = json.dumps(text_payload, ensure_ascii=False, sort_keys=True)
        if operation_rules:
            # 追加约束在用户消息末尾重复一遍（收尾指令注意力更强）：实测 qwen 对
            # 系统提示里的来源白名单遵从不稳定（仍自造 source_id="target"）。
            user_content = f"{user_content}\n{operation_rules.strip()}"
        if image_data_urls:
            user_message_content: str | list[dict[str, Any]] = [
                {"type": "text", "text": user_content},
                *[
                    {"type": "image_url", "image_url": {"url": data_url}}
                    for data_url in image_data_urls
                ],
            ]
        else:
            user_message_content = user_content
        return system_instruction, user_message_content, raw_text_mode

    def _chat_request_body(
        self,
        *,
        system_instruction: str,
        user_message_content: str | list[dict[str, Any]],
        force_json_mode: bool,
        stream: bool,
    ) -> dict[str, Any]:
        """组装 chat completions 请求体（流式/非流式共用，仅 stream 位不同）。"""
        body: dict[str, Any] = {
            "model": self._model_id,
            "messages": [
                {"role": "system", "content": system_instruction},
                {"role": "user", "content": user_message_content},
            ],
        }
        if stream:
            # OpenAI 兼容流式开关：应答改为 SSE 分片（data: {...} … data: [DONE]）
            body["stream"] = True
        if force_json_mode:
            # OpenAI 兼容 JSON 模式：要求应答为可解析 JSON 对象
            body["response_format"] = {"type": "json_object"}
        # 混合思考模型（qwen3.x 系列）默认开启思维链：直连下推理耗时显著拉长
        # 并触发超时；生成任务只消费正文，显式关闭思考（非 OpenAI 标准参数，
        # DashScope 兼容端点按顶层 body 字段接受；旧文本模型忽略该参数）。
        if self._model_id.startswith("qwen3"):
            body["enable_thinking"] = False
        return body

    def _chat_completion_content(
        self,
        *,
        system_instruction: str,
        user_message_content: str | list[dict[str, Any]],
        force_json_mode: bool,
    ) -> str:
        """调用 chat completions 并取回首条应答文本；上游失败已在 _request 归一。

        user_message_content 已按多模态口径组装完毕（分片数组或纯字符串）。
        """
        body = self._chat_request_body(
            system_instruction=system_instruction,
            user_message_content=user_message_content,
            force_json_mode=force_json_mode,
            stream=False,
        )
        response = self._request("POST", "/chat/completions", json_body=body)
        try:
            content = response.json()["choices"][0]["message"]["content"]
        except (KeyError, IndexError, TypeError, ValueError) as error:
            _logger.warning("百炼应答形状异常（%s）", type(error).__name__)
            raise EasyFillError(
                CODE_PROVIDER_INVALID_OUTPUT,
                INVALID_OUTPUT_MESSAGE,
                status_code=502,
                retryable=False,
            ) from error
        if not isinstance(content, str) or not content.strip():
            raise EasyFillError(
                CODE_PROVIDER_INVALID_OUTPUT,
                INVALID_OUTPUT_MESSAGE,
                status_code=502,
                retryable=False,
            )
        return content

    @staticmethod
    def _parse_json_content(content: str) -> Mapping[str, Any]:
        """解析应答 JSON；失败归一 PROVIDER_INVALID_OUTPUT。"""
        try:
            parsed = json.loads(content)
        except ValueError as error:
            raise EasyFillError(
                CODE_PROVIDER_INVALID_OUTPUT,
                INVALID_OUTPUT_MESSAGE,
                status_code=502,
                retryable=False,
            ) from error
        if not isinstance(parsed, dict):
            raise EasyFillError(
                CODE_PROVIDER_INVALID_OUTPUT,
                INVALID_OUTPUT_MESSAGE,
                status_code=502,
                retryable=False,
            )
        return parsed

    @staticmethod
    def _extract_sse_delta(line: str) -> str | None:
        """从上游 SSE 单行提取本块增量文本；非增量行返回 None。

        容忍口径（OpenAI 兼容流式协议）：空行与 ``:`` 注释行（保活）跳过；
        仅识别 ``data:`` 前缀行；``[DONE]`` 终止标记与无 content 的分片
        （首块 role 声明 / finish_reason / usage 汇总等）以及形状异常的行一律
        返回 None——单行异常不中断整流，整体无效由流毕的空文/校验裁决。
        """
        stripped = line.strip()
        if not stripped or stripped.startswith(":"):
            return None
        if not stripped.startswith(_SSE_DATA_PREFIX):
            return None
        data_text = stripped[len(_SSE_DATA_PREFIX) :].strip()
        if data_text == _SSE_DONE_MARKER:
            return None
        try:
            delta = json.loads(data_text)["choices"][0]["delta"].get("content")
        except (KeyError, IndexError, TypeError, ValueError):
            return None
        if not isinstance(delta, str) or not delta:
            return None
        return delta

    @staticmethod
    def _truncate_to_schema(value: Any, schema: Mapping[str, Any], defs: Mapping[str, Any]) -> Any:
        """JSON 模式输出卫生【阶段 6 实测教训】：按 Schema 的 maxLength 截断超长字符串。

        实测（2026-09-06，qwen3.7-flash 填表分析）：excerpt 类"摘录"字段模型常整段
        复制原文（600+ 字符），提示词重申上限仍不遵从——属于厂商模型对长度约束的
        已知弱项。截断发生在 response_schema 校验之前（适配器职责），只作用于
        Schema 显式声明 maxLength 的字符串，摘录语义保持（截断仍是摘录）；
        业务校验器（DEC-005 上限拦截）不做任何放宽，仍按原口径执行。
        """
        if not isinstance(schema, Mapping):
            return value
        if "$ref" in schema:
            ref = str(schema["$ref"]).split("/")[-1]
            return BailianProvider._truncate_to_schema(value, defs.get(ref, {}), defs)
        # 可空字段（Optional[…]）在 JSON Schema 中以 anyOf/oneOf 包装约束分支
        # （如 excerpt 的 anyOf=[{string, maxLength}, {null}]）：按值类型匹配
        # 同型分支下探，null 分支自然不命中任何值类型。
        union_branches = schema.get("anyOf") or schema.get("oneOf")
        if isinstance(union_branches, list) and union_branches:
            for branch in union_branches:
                if not isinstance(branch, Mapping):
                    continue
                branch_type = branch.get("type")
                if isinstance(value, str) and branch_type == "string":
                    return BailianProvider._truncate_to_schema(value, branch, defs)
                if isinstance(value, list) and branch_type == "array":
                    return BailianProvider._truncate_to_schema(value, branch, defs)
                if isinstance(value, dict) and (branch_type == "object" or "$ref" in branch):
                    return BailianProvider._truncate_to_schema(value, branch, defs)
            return value
        if isinstance(value, str):
            max_length = schema.get("maxLength")
            if isinstance(max_length, int) and max_length > 0 and len(value) > max_length:
                return value[:max_length]
            return value
        if isinstance(value, list):
            items = schema.get("items")
            if isinstance(items, Mapping):
                return [BailianProvider._truncate_to_schema(item, items, defs) for item in value]
            return value
        if isinstance(value, dict):
            properties = schema.get("properties")
            if isinstance(properties, Mapping):
                return {
                    key: (
                        BailianProvider._truncate_to_schema(item, properties[key], defs)
                        if isinstance(properties.get(key), Mapping)
                        else item
                    )
                    for key, item in value.items()
                }
        return value

    def _validated_model(
        self,
        *,
        content: str,
        payload: Mapping[str, Any],
        response_schema: type[BaseModel],
        raw_text_mode: bool,
    ) -> BaseModel:
        """按模式构建候选载荷并做 response_schema 校验（流式/非流式共用）。

        校验失败统一归一 PROVIDER_INVALID_OUTPUT（502），不透出厂商文本。
        """
        if raw_text_mode:
            # 原文模式：应答即 Markdown；schema 声明的其余确定性字段（版本/任务
            # 标识等）从载荷回填，与 Mock Provider 的候选口径保持一致
            candidate: dict[str, Any] = {
                field_name: value
                for field_name, value in {
                    "markdown": content,
                    "version": payload.get("analysis_version"),
                    "analysis_version": payload.get("analysis_version"),
                    "task_id": payload.get("task_id"),
                }.items()
                if field_name in response_schema.model_fields and value is not None
            }
        else:
            candidate = dict(self._parse_json_content(content))
            # 输出卫生：按 Schema maxLength 截断超长字符串后再交校验（见方法注释）
            json_schema = response_schema.model_json_schema()
            candidate = self._truncate_to_schema(
                candidate, json_schema, json_schema.get("$defs", {})
            )
        try:
            return response_schema.model_validate(candidate)
        except ValidationError as error:
            raise EasyFillError(
                CODE_PROVIDER_INVALID_OUTPUT,
                INVALID_OUTPUT_MESSAGE,
                status_code=502,
                retryable=False,
            ) from error

    def structured_generate(
        self,
        *,
        operation: str,
        payload: dict[str, Any],
        response_schema: type[BaseModel],
    ) -> BaseModel:
        """结构化生成：chat completions + response_schema 校验。

        - response_schema 含 markdown 字段 → 按原文模式（应答文本即 Markdown，
          对齐生成任务的产物语义）；否则按 JSON 模式（json_object + 解析）。
        - 校验失败统一归一 PROVIDER_INVALID_OUTPUT（502），不透出厂商文本。
        """
        system_instruction, user_message_content, raw_text_mode = self._build_generation_messages(
            operation=operation, payload=payload, response_schema=response_schema
        )
        content = self._chat_completion_content(
            system_instruction=system_instruction,
            user_message_content=user_message_content,
            force_json_mode=not raw_text_mode,
        )
        return self._validated_model(
            content=content,
            payload=payload,
            response_schema=response_schema,
            raw_text_mode=raw_text_mode,
        )

    def structured_generate_stream(
        self,
        *,
        operation: str,
        payload: dict[str, Any],
        response_schema: type[BaseModel],
    ) -> Iterator[StreamEvent]:
        """流式结构化生成：stream=true 逐增量转发，流毕校验后 yield final。

        - 请求体与非流式同形（payload 含多模态 images 分片时，用户消息仍为
          ``image_url`` 内容分片数组原样携带），仅追加 ``stream: true``；
        - 逐行解析上游 SSE，``choices[0].delta.content`` 逐块累积并转发
          delta（增量原文不预制不加工），拼接即完整应答；
        - 错误归一沿用 ``_request`` 口径：读超时 = chunk 间空闲 60s；连接
          建立、读取等待与流中途断开的任何 httpx 传输异常归一
          PROVIDER_TIMEOUT（不裸抛 httpx 异常）；上游非 200 同口径归一；
        - 流毕：累积全文与非流式同口径构建候选并校验，final 事件携带已过
          response_schema 校验的模型实例；累积为空或校验失败归一
          PROVIDER_INVALID_OUTPUT。
        """
        system_instruction, user_message_content, raw_text_mode = self._build_generation_messages(
            operation=operation, payload=payload, response_schema=response_schema
        )
        body = self._chat_request_body(
            system_instruction=system_instruction,
            user_message_content=user_message_content,
            force_json_mode=not raw_text_mode,
            stream=True,
        )
        accumulated: list[str] = []
        # 流式超时口径：read 单独收紧为 chunk 间空闲上限，连接/写入/池等待
        # 沿用非流式保守上限（timeout_seconds）
        stream_timeout = httpx.Timeout(
            connect=self._timeout_seconds,
            read=BAILIAN_STREAM_READ_TIMEOUT_SECONDS,
            write=self._timeout_seconds,
            pool=self._timeout_seconds,
        )
        try:
            with httpx.Client(
                transport=self._transport,
                base_url=self._base_url,
                timeout=stream_timeout,
            ) as client:
                with client.stream(
                    "POST",
                    "/chat/completions",
                    json=body,
                    headers=self._api_key_material.authorization_header(),
                ) as response:
                    self._raise_for_status("POST", "/chat/completions", response)
                    for line in response.iter_lines():
                        delta_text = self._extract_sse_delta(line)
                        if delta_text is None:
                            continue
                        accumulated.append(delta_text)
                        yield StreamDelta(text=delta_text)
        except httpx.TransportError as error:
            # 连接建立/读取等待/流中途断开：与非流式同口径归一，绝不裸抛 httpx 异常
            raise self._normalize_transport_error("POST", "/chat/completions", error) from error

        content = "".join(accumulated)
        if not content.strip():
            # 与非流式空应答同口径：无有效内容，无法产出目标结构
            raise EasyFillError(
                CODE_PROVIDER_INVALID_OUTPUT,
                INVALID_OUTPUT_MESSAGE,
                status_code=502,
                retryable=False,
            )
        final_model = self._validated_model(
            content=content,
            payload=payload,
            response_schema=response_schema,
            raw_text_mode=raw_text_mode,
        )
        yield StreamFinal(result=final_model)
