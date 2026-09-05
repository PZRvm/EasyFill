"""确定性 Mock Provider：生成语义复刻前端 analysis-mock-engine 的口径。

职责（阶段 5 计划步骤 7）：
- ``structured_generate`` 对生成任务输出确定性 Markdown——回显"排序后的来源
  清单 + 任务提示词 + 分析版本号"三要素，同输入必同输出（不掺随机数、不读时钟）；
- ``structured_generate_stream``（SSE 流式改造批次 2026-09-05）把同一份确定性
  Markdown 按行切块逐块 yield delta、末块 yield final——累积全文与非流式基线
  逐字符一致；块间延时默认 0（E2E 稳定），测试可经构造参数注入观察真·流式；
- 失败注入与前端引擎同源：构造参数 failure 或来源文件名标记（"模拟AI超时" /
  "模拟结构化异常"）触发 ``PROVIDER_TIMEOUT`` / ``PROVIDER_INVALID_OUTPUT``，
  供工作流与集成测试复现失败路径；
- 能力声明对齐前端 Mock 口径：max_context=32000 / max_output=8192；
- Mock 无真实上传：``prepare_file`` 返回内容寻址的本地引用（登记空集语义，
  由工作流决定不写 provider_temporary_file），删除/取消为幂等成功。

确定性口径与前端引擎的两处有意偏差（均不破坏"同输入同输出"契约）：
- 来源清单排序采用 Unicode 码点序（前端为 zh-Hans-CN locale 排序）；
- 检查时间戳经 now_fn 注入（默认北京墙钟），不影响生成产物内容。
"""

import time
from collections.abc import Callable, Iterator, Mapping, Sequence
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ValidationError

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
    CODE_PROVIDER_TIMEOUT,
    EasyFillError,
)
from src.persistence.models import beijing_now

# ---- 固定标识与能力口径（对齐前端 mockProvider 夹具） ------------------------

MOCK_PROVIDER_ID = "mock"
MOCK_DISPLAY_NAME = "易填通直接上下文 Mock Provider"
MOCK_ADAPTER_VERSION = "1.0.0"
MOCK_CAPABILITY_VERSION = "direct-context-v1"
MOCK_MODEL_ID = "easyfill-direct-mock-v1"
# 容量口径：max_context 对齐前端 32000；max_output 取 8192（阶段 5 步骤 7 冻结值）
MOCK_MAX_CONTEXT = 32_000
MOCK_MAX_OUTPUT = 8_192
MOCK_MAX_FILES_PER_REQUEST = 8
MOCK_MAX_FILE_BYTES = 10_485_760
MOCK_SUPPORTED_MIME_TYPES = (
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/pdf",
    "text/plain",
    "image/png",
    "image/jpeg",
)

# 生成 Markdown 的确定性长度上限（对齐前端 GENERATION_MARKDOWN_MAX_LENGTH）：
# 既约束绕过契约的超长输入，也让"输出为空或超长"校验有确定性合格线
GENERATION_MARKDOWN_MAX_LENGTH = 20_000

# 失败注入模式：none=正常；timeout=抛 PROVIDER_TIMEOUT；invalid_output=抛
# PROVIDER_INVALID_OUTPUT（构造参数级注入，供测试直接控制）
MockFailureMode = Literal["none", "timeout", "invalid_output"]

# 来源文件名标记注入（与前端 analysis-mock-engine 的标记逐字一致）：
# 文件名包含标记时按同名场景失败，保证 E2E/集成测试可用真实文件名触发
AI_TIMEOUT_FILE_MARKER = "模拟AI超时"
INVALID_OUTPUT_FILE_MARKER = "模拟结构化异常"

# 对外固定脱敏文案（契约测试断言的稳定值）
TIMEOUT_MESSAGE = "AI 服务响应超时，请重试同一输入集"
INVALID_OUTPUT_MESSAGE = "Provider 返回的结构化结果不合法"


def build_generation_markdown(source_file_names: Sequence[str], prompt: str, version: int) -> str:
    """构建生成任务的确定性 Markdown（复刻前端 buildGenerationMarkdown 语义）。

    - 来源清单按 Unicode 码点序排序后编号（顺序无关性是确定性契约的一部分）；
    - 提示词 trim 后回显，空提示词回显固定占位文案；
    - 超长输入确定性截断到 GENERATION_MARKDOWN_MAX_LENGTH。
    """

    # Unicode 码点序：同输入必同序（确定性契约），调用方数组顺序不影响产物
    ordered = sorted(source_file_names)
    trimmed_prompt = prompt.strip()
    prompt_echo = trimmed_prompt if trimmed_prompt else "（本次执行未携带任务提示词）"
    lines: list[str] = [
        "# 易填通生成结果",
        "",
        "> 本文档由 Mock Provider 确定性生成，用于演示生成任务链路，不代表真实模型输出。",
        "",
        f"- 分析版本：v{version}",
        f"- 来源材料：{len(ordered)} 份",
        "",
        "## 任务提示词",
        "",
        prompt_echo,
        "",
        "## 来源材料清单",
        "",
    ]
    if not ordered:
        lines.append("（无来源材料）")
    else:
        lines.extend(f"{index + 1}. {name}" for index, name in enumerate(ordered))
    lines.extend(
        [
            "",
            "## 生成内容",
            "",
            "### 摘要",
            "",
            f"依据任务提示词与 {len(ordered)} 份来源材料（分析版本 v{version}），",
            "以下为 Mock 演示口径的结构化生成结果。",
            "",
            "### 材料要点",
            "",
        ]
    )
    if not ordered:
        lines.append("- 本次执行未纳入任何来源材料。")
    else:
        lines.extend(
            f"- {name}：已纳入本次生成上下文（Mock 演示要点，非真实解析结论）。" for name in ordered
        )
    lines.extend(
        [
            "",
            "### 结论",
            "",
            "本结果为确定性 Mock 夹具：来源文件集合、任务提示词与分析版本完全一致时，"
            "产出逐字符一致；修改任一输入并重新执行将产生新的分析版本，旧版本产物保持可查。",
            "",
        ]
    )
    markdown = "\n".join(lines)
    # 确定性截断：仅在绕过契约的超长输入下触达，正常输入体量远低于上限
    if len(markdown) > GENERATION_MARKDOWN_MAX_LENGTH:
        return markdown[:GENERATION_MARKDOWN_MAX_LENGTH]
    return markdown


def _extract_source_file_names(payload: Mapping[str, Any]) -> list[str]:
    """从 structured_generate 载荷提取来源文件名清单。

    兼容两种形态：WholeFileInput 模型导出的 dict（file_name 键）或最简
    {"file_name": ...} 映射；缺失文件名时回退确定性占位 source-N。
    """

    sources = payload.get("sources") or []
    names: list[str] = []
    for index, entry in enumerate(sources):
        if isinstance(entry, WholeFileInput):
            names.append(entry.file_name)
        elif isinstance(entry, Mapping) and entry.get("file_name"):
            names.append(str(entry["file_name"]))
        else:
            names.append(f"source-{index + 1}")
    return names


class MockProvider:
    """确定性 Mock Provider：实现 LLMProvider 协议的本地无网络适配器。"""

    def __init__(
        self,
        *,
        failure: MockFailureMode = "none",
        now_fn: Callable[[], datetime] = beijing_now,
        stream_chunk_delay_seconds: float = 0.0,
    ) -> None:
        """failure 为构造级注入开关；now_fn 供测试注入固定时钟（不进产物）。

        stream_chunk_delay_seconds 是流式方法的块间延时注入缝：默认 0 保证
        E2E 稳定（不读时钟语义不受影响），测试可设 0.005（5ms）观察真·流式；
        只影响流式产出的节奏，不影响产物内容（确定性输出契约不变）。
        """
        if stream_chunk_delay_seconds < 0:
            raise ValueError("stream_chunk_delay_seconds 必须为非负数（秒）")
        self._failure = failure
        self._now_fn = now_fn
        self._stream_chunk_delay_seconds = stream_chunk_delay_seconds
        # 已取消的请求 ID 集合：供测试断言 cancel 语义（进程内、非持久化）
        self._cancelled_request_ids: set[str] = set()

    # ---- 描述与能力 ---------------------------------------------------------

    def descriptor(self) -> ProviderDescriptor:
        """返回 Mock 能力声明：健康/认证恒为可用（本地实现无外部依赖）。"""
        capabilities = ProviderCapabilities(
            structured_output=True,
            text_input=True,
            image_input=True,
            native_file_input=True,
            supported_mime_types=list(MOCK_SUPPORTED_MIME_TYPES),
            max_files_per_request=MOCK_MAX_FILES_PER_REQUEST,
            max_file_bytes=MOCK_MAX_FILE_BYTES,
            max_context=MOCK_MAX_CONTEXT,
            max_output=MOCK_MAX_OUTPUT,
            context_unit="token",
            supports_cancellation=True,
            supports_temporary_file_delete=True,
            auth_modes=["api_key"],
        )
        return ProviderDescriptor(
            provider_id=MOCK_PROVIDER_ID,
            display_name=MOCK_DISPLAY_NAME,
            adapter_version=MOCK_ADAPTER_VERSION,
            capability_version=MOCK_CAPABILITY_VERSION,
            model_id=MOCK_MODEL_ID,
            capabilities=capabilities,
            health="healthy",
            auth_status="valid",
            checked_at=self._now_fn(),
        )

    # ---- 检查链五步：本地实现全部即时通过 ----------------------------------

    def _passing_check(self, **overrides: Any) -> ProviderCheckResult:
        """构造全绿的检查结果；overrides 允许测试定制个别字段。"""
        result: dict[str, Any] = {
            "provider_id": MOCK_PROVIDER_ID,
            "config_valid": True,
            "health": "healthy",
            "auth_status": "valid",
            "structured_output_valid": True,
            "direct_context_valid": True,
            "checked_at": self._now_fn(),
        }
        result.update(overrides)
        return ProviderCheckResult.model_validate(result)

    def validate_config(self) -> ProviderCheckResult:
        """Mock 无外部配置要求，配置恒有效。"""
        return self._passing_check()

    def health_check(self) -> ProviderCheckResult:
        """本地实现无健康依赖，恒 healthy。"""
        return self._passing_check()

    def auth_check(self) -> ProviderCheckResult:
        """Mock 不消费真实凭据，恒 valid。"""
        return self._passing_check()

    def structured_output_check(self) -> ProviderCheckResult:
        """确定性生成恒满足 response_schema 校验语义。"""
        return self._passing_check()

    def direct_context_check(self) -> ProviderCheckResult:
        """声明直接上下文能力（整批文本进入单次请求）。"""
        return self._passing_check()

    # ---- 文件准备 / 取消 / 临时文件删除 ------------------------------------

    def prepare_file(self, file_input: WholeFileInput) -> ProviderFileRef:
        """返回内容寻址的本地引用：Mock 无真实上传，引用即内容 Hash 派生。

        登记空集语义：工作流据此决定不写 provider_temporary_file 行。
        """
        return ProviderFileRef(
            provider_file_id=f"{MOCK_PROVIDER_ID}-file-{file_input.content_hash[:16]}",
            task_id=None,
            analysis_version=None,
            content_hash=file_input.content_hash,
            expires_at=None,
        )

    def cancel(self, request_id: str) -> None:
        """记录取消请求（幂等）：本地生成即时完成，取消仅作语义记录。"""
        self._cancelled_request_ids.add(request_id)

    def delete_temporary_file(self, file_id: str) -> None:
        """删除临时文件：Mock 无远端对象，幂等成功（不校验存在性）。"""

    @property
    def cancelled_request_ids(self) -> frozenset[str]:
        """已取消请求 ID 快照（测试观察口）。"""
        return frozenset(self._cancelled_request_ids)

    # ---- 结构化生成 ---------------------------------------------------------

    def _raise_injected_failure(self, payload: Mapping[str, Any]) -> None:
        """按构造级开关 + 来源文件名标记注入失败（与前端引擎触发机制同源）。"""
        source_names = _extract_source_file_names(payload)
        marker_timeout = any(AI_TIMEOUT_FILE_MARKER in name for name in source_names)
        marker_invalid = any(INVALID_OUTPUT_FILE_MARKER in name for name in source_names)
        should_timeout = self._failure == "timeout" or marker_timeout
        should_invalid = self._failure == "invalid_output" or marker_invalid
        if should_timeout:
            raise EasyFillError(
                CODE_PROVIDER_TIMEOUT,
                TIMEOUT_MESSAGE,
                status_code=504,
                retryable=True,
            )
        if should_invalid:
            raise EasyFillError(
                CODE_PROVIDER_INVALID_OUTPUT,
                INVALID_OUTPUT_MESSAGE,
                status_code=502,
                retryable=False,
            )

    @staticmethod
    def _deterministic_markdown(payload: Mapping[str, Any]) -> str:
        """按"来源清单 + 提示词 + 版本"构建确定性 Markdown（非流式/流式共用）。

        payload.images（多模态分片）按协议忽略：Mock 无真实模型，图片字节
        不参与确定性产物的构建与切块。
        """
        version = int(payload.get("analysis_version") or 1)
        prompt = str(payload.get("prompt") or "")
        return build_generation_markdown(_extract_source_file_names(payload), prompt, version)

    @staticmethod
    def _validated_model(
        payload: Mapping[str, Any],
        markdown: str,
        response_schema: type[BaseModel],
    ) -> BaseModel:
        """候选载荷构建 + response_schema 校验（非流式/流式两条路径共用）。

        候选值表的键为常见确定性字段名，仅当 schema 声明时才进入候选载荷；
        schema 声明了无法确定性提供的必填字段时校验失败，归一为
        PROVIDER_INVALID_OUTPUT（对外文案固定脱敏）。
        """
        version = int(payload.get("analysis_version") or 1)
        candidate_pool: dict[str, Any] = {
            "markdown": markdown,
            "content": markdown,
            "text": markdown,
            "version": version,
            "analysis_version": version,
            "task_id": payload.get("task_id"),
            "provider_id": MOCK_PROVIDER_ID,
        }
        candidate = {
            field_name: value
            for field_name, value in candidate_pool.items()
            if field_name in response_schema.model_fields and value is not None
        }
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
        """确定性生成：按 response_schema 字段名产出候选载荷并校验。

        Mock 只实现生成语义：任意 operation 都按"来源清单 + 提示词 + 版本"
        构建 Markdown；schema 声明了无法确定性提供的必填字段时校验失败，
        归一为 PROVIDER_INVALID_OUTPUT。
        """
        self._raise_injected_failure(payload)
        markdown = self._deterministic_markdown(payload)
        return self._validated_model(payload, markdown, response_schema)

    def structured_generate_stream(
        self,
        *,
        operation: str,
        payload: dict[str, Any],
        response_schema: type[BaseModel],
    ) -> Iterator[StreamEvent]:
        """确定性流式生成：Markdown 按行切块逐块 delta，末块 final。

        协议义务与口径：
        - 累积全文与非流式基线逐字符一致（同一确定性 Markdown 切块而来），
          切块用 ``splitlines(keepends=True)``——每块恰为"一行 + 行尾符"，
          拼接后无损还原原文（含换行以外的行边界字符场景）；
        - final 先行校验再流出（校验失败在首个事件前抛 PROVIDER_INVALID_OUTPUT，
          消费方不会收到"半流后失败"的歧义形态）；失败注入同非流式口径，
          在流首生效；
        - payload.images 按协议忽略（确定性产物不消费图片字节）；
        - 块间延时默认 0（构造注入），只影响节奏不影响内容。
        """
        # 失败注入与确定性产物在流首一次性求值：错误在任何 delta 之前抛出
        self._raise_injected_failure(payload)
        markdown = self._deterministic_markdown(payload)
        final_model = self._validated_model(payload, markdown, response_schema)
        for line in markdown.splitlines(keepends=True):
            if self._stream_chunk_delay_seconds > 0:
                time.sleep(self._stream_chunk_delay_seconds)
            yield StreamDelta(text=line)
        yield StreamFinal(result=final_model)
