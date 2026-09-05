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

安全规则：
- API Key 经 auth/api_key.py 从服务端配置读取，仅内存持有；请求头组装是
  唯一取值出口，Key 永不出现在日志、异常文本与错误载荷中；
- 日志只记录状态码与异常类型名，不记录响应正文与请求体。
"""

import json
import logging
from collections.abc import Callable, Mapping, Sequence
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
        except httpx.TimeoutException as error:
            _logger.warning("百炼请求超时：%s %s（%s）", method, path, type(error).__name__)
            raise EasyFillError(
                CODE_PROVIDER_TIMEOUT, TIMEOUT_MESSAGE, status_code=504, retryable=True
            ) from error
        except httpx.TransportError as error:
            _logger.warning("百炼网络不可达：%s %s（%s）", method, path, type(error).__name__)
            raise EasyFillError(
                CODE_PROVIDER_TIMEOUT, UNAVAILABLE_MESSAGE, status_code=504, retryable=True
            ) from error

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
                user_content=_PROBE_OPERATION,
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

    def _chat_completion_content(
        self,
        *,
        system_instruction: str,
        user_content: str,
        force_json_mode: bool,
        image_data_urls: Sequence[str] = (),
    ) -> str:
        """调用 chat completions 并取回首条应答文本；上游失败已在 _request 归一。

        image_data_urls 非空时（多模态【2026-09】）用户消息改为 content 分片数组：
        文本分片在前、图片分片（base64 data URL）随后——OpenAI 兼容多模态格式，
        与官方视觉文档示例同形；纯文本路径保持 content 为字符串不变。
        """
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
        body: dict[str, Any] = {
            "model": self._model_id,
            "messages": [
                {"role": "system", "content": system_instruction},
                {"role": "user", "content": user_message_content},
            ],
        }
        if force_json_mode:
            # OpenAI 兼容 JSON 模式：要求应答为可解析 JSON 对象
            body["response_format"] = {"type": "json_object"}
        # 混合思考模型（qwen3.x 系列）默认开启思维链：非流式直连下推理耗时显著
        # 拉长并触发超时；生成任务只消费正文，显式关闭思考（非 OpenAI 标准参数，
        # DashScope 兼容端点按顶层 body 字段接受；旧文本模型忽略该参数）。
        if self._model_id.startswith("qwen3"):
            body["enable_thinking"] = False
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
        raw_text_mode = "markdown" in response_schema.model_fields
        # 原文模式追加图片关联口径【2026-09 多模态】：适配文本中的 [图片k：…]
        # 占位符与随请求附上的同名图片分片一一对应，提示模型图文结合理解。该口径
        # 通用成立——纯文本请求没有占位符时自然不生效，故无需按 images 分支。
        system_instruction = (
            f"你是文档生成助手，执行操作 {operation}：按用户提供的任务材料输出 Markdown 正文。"
            "材料文本中的 [图片k：…] 占位符对应随请求附上的同名图片分片，图片内容与其所在文档相关，"
            "请结合两者理解后作答。"
            if raw_text_mode
            else f"你是结构化数据助手，执行操作 {operation}：只输出一个 JSON 对象，不输出解释文本。"
        )
        # 图片分片【2026-09 多模态】：payload.images 由生成节点组装（file_name +
        # base64 data URL），不进入文本 JSON（避免 base64 撑爆文本分片），改为
        # 独立 image_url 内容分片随请求进入模型。
        images = payload.get("images") or []
        image_data_urls = [item["data_url"] for item in images if isinstance(item, dict)]
        text_payload = {key: value for key, value in payload.items() if key != "images"}
        user_content = json.dumps(text_payload, ensure_ascii=False, sort_keys=True)
        content = self._chat_completion_content(
            system_instruction=system_instruction,
            user_content=user_content,
            force_json_mode=not raw_text_mode,
            image_data_urls=image_data_urls,
        )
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
        try:
            return response_schema.model_validate(candidate)
        except ValidationError as error:
            raise EasyFillError(
                CODE_PROVIDER_INVALID_OUTPUT,
                INVALID_OUTPUT_MESSAGE,
                status_code=502,
                retryable=False,
            ) from error
