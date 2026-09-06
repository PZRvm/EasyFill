"""确定性 Mock Provider：生成 / 填表分析双语义的本地无网络适配器。

生成语义复刻前端 analysis-mock-engine 的口径；填表分析语义为阶段 6 步骤 6
新增（载荷含 ``form_schema`` 键即走分析分支，Mock 只读不改载荷）。

职责（阶段 5 计划步骤 7 + 阶段 6 计划步骤 6）：
- ``structured_generate`` 对生成任务输出确定性 Markdown——回显"排序后的来源
  清单 + 任务提示词 + 分析版本号"三要素，同输入必同输出（不掺随机数、不读时钟）；
- ``structured_generate_stream``（SSE 流式改造批次 2026-09-05）把同一份确定性
  Markdown 按行切块逐块 yield delta、末块 yield final——累积全文与非流式基线
  逐字符一致；块间延时默认 0（E2E 稳定），测试可经构造参数注入观察真·流式；
- 填表分析分支（阶段 6 步骤 6）：payload 含 ``form_schema`` 键时按其 fields
  声明顺序产出确定性四状态决策夹具（首个必填 Confirmed / 第二字段 Conflict
  双候选 / 第三字段 Missing / generative 字段 Inferred / 其余 Confirmed），
  来源引用回填声明 ``sources`` 的真实 source_id/file_name，location 按来源
  扩展名给五类形态（形态表见 ``_location_for_source_file`` 注释）；流式对
  分析分支退化为单块 final（填表流禁发 delta）；
- 字段草稿分支（风险字段 AI 草稿批次 2026-09-06）：operation="field_draft"
  时按载荷 ``field``（field_id/label/max_length）与来源份数产出确定性演示
  草稿（明示演示口径、尊重 max_length 截断），按约 12 字符/段切 delta 逐段
  yield、末块 yield final（段拼接与 final.draft_text 逐字符一致）；失败
  注入与其余分支同源；
- 失败注入与前端引擎同源：构造参数 failure 或来源文件名标记（"模拟AI超时" /
  "模拟结构化异常"）触发 ``PROVIDER_TIMEOUT`` / ``PROVIDER_INVALID_OUTPUT``，
  供工作流与集成测试复现失败路径（两个分支共用同一注入口径）；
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

# 字段草稿流式的切块粒度（风险字段 AI 草稿批次冻结：约 12 字符/段）——只影响
# delta 分段节奏，不改变产物内容（段拼接 == final.draft_text 逐字符一致）
FIELD_DRAFT_CHUNK_SIZE = 12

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


def build_field_draft_text(field_label: str, source_count: int, max_length: int | None) -> str:
    """构建字段草稿的确定性演示文本（风险字段 AI 草稿批次步骤 2）。

    口径（计划 §5 步骤 2 冻结）：草稿文本必须含字段标签与来源份数、明示
    "演示草稿"性质（不冒充真实模型归纳），并尊重字段长度约束——max_length
    有效时确定性截断到上限内（截断后非空由调用方 Schema 的 min_length 兜底，
    此处再防一层空串）。同输入必同输出：不读时钟、不掺随机数。
    """
    text = (
        f"依据{source_count}份来源材料整理的「{field_label}」草稿"
        "（Mock 演示草稿，非真实模型归纳，请人工核对修改后保存）。"
    )
    if isinstance(max_length, int) and max_length > 0 and len(text) > max_length:
        text = text[:max_length]
    return text or "草稿"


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


# ---- 填表分析决策夹具（阶段 6 步骤 6，载荷形状冻结） --------------------------
#
# 分派规则：payload 含 ``form_schema`` 键 → 分析分支；否则维持既有生成分支
# （生成语义零改动）。分析载荷形状（与步骤 5 工作流节点组装口径一致，Mock 只读
# 不改，content 与 target 正文不参与夹具构建）：
#   {task_id, analysis_version, prompt, form_schema: FormSchemaData.model_dump(),
#    target: {file_name, content}, sources: [{source_id, file_name, content}]}
#
# 来源 location 五类形态（按来源文件扩展名分派，excerpt 为固定演示文案）：
#   .pdf                    → {"page": 1}
#   .xlsx                   → {"sheet": "Sheet1", "range": "A1:B2"}
#   .docx                   → {"section": "基本信息"}
#   .txt / .md / .markdown  → {"line_start": 1, "line_end": 3}
#   .png / .jpg / .jpeg     → {"bbox": [0.0, 0.0, 1.0, 1.0]}
#   未知扩展名               → location 省略（excerpt 仍给）


def _is_analysis_payload(payload: Mapping[str, Any]) -> bool:
    """分析分支分派：载荷含 form_schema 键即填表分析（冻结规则，不看值真假）。"""
    return "form_schema" in payload


def _location_for_source_file(file_name: str) -> dict[str, Any] | None:
    """按来源扩展名产出五类定位形态之一；未知扩展名返回 None（省略 location）。"""

    lowered = file_name.lower()
    if lowered.endswith(".pdf"):
        return {"page": 1}
    if lowered.endswith(".xlsx"):
        return {"sheet": "Sheet1", "range": "A1:B2"}
    if lowered.endswith(".docx"):
        return {"section": "基本信息"}
    if lowered.endswith((".txt", ".md", ".markdown")):
        return {"line_start": 1, "line_end": 3}
    if lowered.endswith((".png", ".jpg", ".jpeg")):
        return {"bbox": [0.0, 0.0, 1.0, 1.0]}
    return None


def _analysis_source_reference(source: Mapping[str, Any], index: int) -> dict[str, Any]:
    """构造指向声明来源的引用：source_id/file_name 真实回填，excerpt 固定演示。"""

    file_name = str(source.get("file_name") or f"source-{index + 1}")
    reference: dict[str, Any] = {
        "source_id": str(source.get("source_id") or f"source-{index + 1}"),
        "file_name": file_name,
    }
    location = _location_for_source_file(file_name)
    if location is not None:
        reference["location"] = location
    reference["excerpt"] = f"《{file_name}》的 Mock 演示摘录（确定性夹具，非真实解析结论）"
    return reference


def _mock_constrained_value(field: Mapping[str, Any], base: str) -> str:
    """按字段约束归一 Mock 占位值：尊重 data_type 可解析性与 max_length。

    校验器（analysis_validation）对 number/date/boolean 的可解析性与长度上限
    逐字段复核——Mock 占位值必须落在约束内，否则夹具会在带真实约束的目标表
    （如证件号码 maxLength=18）上被自己的校验器拒绝（阶段 6 步骤 12 E2E 实测
    发现的保真度缺口）。确定性口径不变：同输入同输出。
    """
    data_type = field.get("data_type")
    if data_type == "number":
        value = "1"
    elif data_type == "boolean":
        value = "true"
    elif data_type == "date":
        value = "2026-01-01"
    else:
        value = base
    max_length = field.get("max_length")
    if isinstance(max_length, int) and max_length > 0 and len(value) > max_length:
        value = value[:max_length]
    return value or "值"


def _confirmed_field_output(
    field_id: str, field: Mapping[str, Any], reference: dict[str, Any]
) -> dict[str, Any]:
    """Confirmed 决策夹具：确定性占位值（按字段约束归一）+ 单条来源引用。"""

    label = str(field.get("label") or field_id)
    return {
        "field_id": field_id,
        "status": "Confirmed",
        "proposed_value": _mock_constrained_value(field, f"{label}（Mock 确认值）"),
        "sources": [reference],
    }


def build_analysis_fixture(
    form_schema: Mapping[str, Any],
    declared_sources: Sequence[Mapping[str, Any]],
) -> dict[str, Any]:
    """按 Form Schema 构建确定性字段决策夹具（``{"fields": [...]}``）。

    状态分布确定性（按 fields 声明顺序遍历，规则按优先级从高到低）：
    1. 第二个字段（任意）→ Conflict：恰 2 个候选（候选一/候选二），候选来源
       分别取声明来源第 1、2 份（仅 1 份时两候选同源），不设 proposed_value；
    2. 第三个字段 → Missing：无 proposed_value、无 sources、无 alternatives；
    3. 首个 required=True 且 Confirmed 未占用 → Confirmed：占位值 + 第一份来源；
    4. generative=True 且未被前三条占用 → Inferred：摘要值 + reason + 第二份
       声明来源（仅 1 份时回退第一份）；
    5. 其余字段 → Confirmed（同规则 3 口径）。
    全部字段必然被赋值（ANL-005 自洽：field_id 集合与 Form Schema 完全一致，
    含声明顺序）；字段少于 4 个时按上述优先级自然截断。确定性口径：不读时钟、
    不掺随机数，同输入必逐字段同输出。
    """

    if not declared_sources:
        # 非空 Confirmed 必须至少一个来源引用（ANL-006）：无声明来源时无法构造
        # 自洽夹具，按"无法确定性满足 schema"口径归一 PROVIDER_INVALID_OUTPUT，
        # 不产出无来源的 Confirmed
        raise EasyFillError(
            CODE_PROVIDER_INVALID_OUTPUT,
            INVALID_OUTPUT_MESSAGE,
            status_code=502,
            retryable=False,
        )

    # 预构建全部声明来源的引用（顺序稳定，供各状态按位取用）
    references = [
        _analysis_source_reference(source, index) for index, source in enumerate(declared_sources)
    ]
    # 仅 1 份声明来源时的确定性降级位：第二份回退第一份
    fallback_reference = references[1] if len(references) > 1 else references[0]

    fields = form_schema.get("fields") or []
    outputs: list[dict[str, Any]] = []
    confirmed_used = False
    for index, field in enumerate(fields):
        # 防御性回填：字段缺 id/label 时按位置生成占位，保证夹具可确定性构建
        field_id = str(field.get("id") or f"field-{index + 1}")
        label = str(field.get("label") or field_id)
        if index == 1:
            # 规则 1：第二字段固定 Conflict（双候选各带来源，不静默决胜）；
            # 候选值按字段约束归一（maxLength/dataType 内的确定性占位）
            outputs.append(
                {
                    "field_id": field_id,
                    "status": "Conflict",
                    "alternatives": [
                        {
                            "value": _mock_constrained_value(field, f"{label}候选一（Mock）"),
                            "sources": [references[0]],
                        },
                        {
                            "value": _mock_constrained_value(field, f"{label}候选二（Mock）"),
                            "sources": [fallback_reference],
                        },
                    ],
                }
            )
        elif index == 2:
            # 规则 2：第三字段固定 Missing（三无：无值、无来源、无候选）
            outputs.append({"field_id": field_id, "status": "Missing"})
        elif field.get("required") and not confirmed_used:
            # 规则 3：首个必填字段 Confirmed（占位值 + 第一份声明来源）
            confirmed_used = True
            outputs.append(_confirmed_field_output(field_id, field, references[0]))
        elif field.get("generative"):
            # 规则 4：生成性字段 Inferred（摘要 + reason + 第二份声明来源）；
            # 摘要值同样按字段约束归一（如个人简介 maxLength=300）
            outputs.append(
                {
                    "field_id": field_id,
                    "status": "Inferred",
                    "proposed_value": _mock_constrained_value(
                        field, f"依据{len(declared_sources)}份材料归纳的{label}（Mock 推断）"
                    ),
                    "reason": (
                        f"Mock 推断演示：依据{len(declared_sources)}份来源材料归纳，需人工复核"
                    ),
                    "sources": [fallback_reference],
                }
            )
        else:
            # 规则 5：其余字段一律 Confirmed（与规则 3 同口径，故产物逐字等价）
            outputs.append(_confirmed_field_output(field_id, field, references[0]))
    return {"fields": outputs}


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

    @staticmethod
    def _validated_analysis_model(
        payload: Mapping[str, Any],
        response_schema: type[BaseModel],
    ) -> BaseModel:
        """分析分支的夹具构建 + response_schema 校验（非流式/流式共用）。

        调用方传入的 response_schema 将是 ``AnalysisModelOutput``；夹具在构建期
        已自洽（field_id 集合与 Form Schema 一致、Confirmed 带来源、Conflict
        双候选），此处校验主要拦截"schema 与分析载荷不匹配"的调用错配。校验
        失败归一口径与生成分支 ``_validated_model`` 完全一致（固定脱敏文案、
        不可重试）。
        """

        fixture = build_analysis_fixture(
            payload.get("form_schema") or {}, payload.get("sources") or []
        )
        try:
            return response_schema.model_validate(fixture)
        except ValidationError as error:
            raise EasyFillError(
                CODE_PROVIDER_INVALID_OUTPUT,
                INVALID_OUTPUT_MESSAGE,
                status_code=502,
                retryable=False,
            ) from error

    @staticmethod
    def _validated_field_draft_model(
        payload: Mapping[str, Any],
        response_schema: type[BaseModel],
    ) -> BaseModel:
        """字段草稿分支的确定性草稿构建 + response_schema 校验（流式专用）。

        载荷口径（task_service 草稿执行段组装）：field.field_id/label/max_length
        + sources 清单——草稿文本由 ``build_field_draft_text`` 按字段事实与来源
        份数确定性构建（不消费来源正文，图片分片按协议忽略）；候选值只含
        task_id/field_id/draft_text 三键，schema 声明了无法确定性提供的必填
        字段时校验失败，归一口径与其余分支完全一致（固定脱敏文案、不可重试）。
        """
        field_decl = payload.get("field")
        if not isinstance(field_decl, Mapping):
            field_decl = {}
        draft_text = build_field_draft_text(
            field_label=str(field_decl.get("label") or field_decl.get("field_id") or "目标字段"),
            source_count=len(payload.get("sources") or []),
            max_length=field_decl.get("max_length"),
        )
        candidate_pool: dict[str, Any] = {
            "task_id": payload.get("task_id"),
            "field_id": field_decl.get("field_id"),
            "draft_text": draft_text,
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
        """确定性生成：payload 含 form_schema 走填表分析分支，否则走生成分支。

        分析分支：按 form_schema 字段与声明 sources 产出确定性四状态决策夹具
        （映射规则见 ``build_analysis_fixture``），经 response_schema 校验后返回；
        生成分支：任意 operation 都按"来源清单 + 提示词 + 版本"构建 Markdown；
        schema 声明了无法确定性提供的必填字段时校验失败，归一为
        PROVIDER_INVALID_OUTPUT（两分支同口径）。
        """
        self._raise_injected_failure(payload)
        if _is_analysis_payload(payload):
            return self._validated_analysis_model(payload, response_schema)
        markdown = self._deterministic_markdown(payload)
        return self._validated_model(payload, markdown, response_schema)

    def structured_generate_stream(
        self,
        *,
        operation: str,
        payload: dict[str, Any],
        response_schema: type[BaseModel],
    ) -> Iterator[StreamEvent]:
        """确定性流式生成：生成分支按行切块 delta + 末块 final；分析分支单块 final。

        协议义务与口径：
        - 生成分支：累积全文与非流式基线逐字符一致（同一确定性 Markdown 经
          ``splitlines(keepends=True)`` 切块，拼接无损还原原文）；final 先行校验
          再流出（校验失败在首个事件前抛 PROVIDER_INVALID_OUTPUT）；块间延时
          默认 0（构造注入），只影响节奏不影响内容；payload.images 按协议忽略；
        - 分析分支（阶段 6 步骤 6）：结构化决策无逐字渲染语义，按协议退化为
          "单块 final"——不发任何 delta（填表流禁发 delta 的契约与此一致），
          final 同样先行校验，失败注入与校验失败在任何事件流出前抛出；
        - 字段草稿分支（草稿批次步骤 2）：operation="field_draft" 时按
          ``FIELD_DRAFT_CHUNK_SIZE``（约 12 字符）切 delta 逐段 yield，段拼接
          与 final.draft_text 逐字符一致；final 先行校验，失败注入与校验失败
          在任何事件流出前抛出（与其余分支同口径）。
        """
        # 失败注入与确定性产物在流首一次性求值：错误在任何事件之前抛出
        self._raise_injected_failure(payload)
        if _is_analysis_payload(payload):
            # 分析分支：先构建并校验 final 模型，再直接流出单个 final
            final_model = self._validated_analysis_model(payload, response_schema)
            yield StreamFinal(result=final_model)
            return
        if operation == "field_draft":
            # 字段草稿分支（风险字段 AI 草稿批次步骤 2）：final 先行校验再流出
            # （校验失败在首个事件前抛 PROVIDER_INVALID_OUTPUT），草稿文本按
            # 约 12 字符/段切成 delta 序列逐段转发——间隔不需真实等待（默认 0，
            # 流式节奏由消费方/测试控制；构造注入的块间延时同样生效），
            # 段拼接与 final.draft_text 逐字符一致
            final_model = self._validated_field_draft_model(payload, response_schema)
            draft_text = final_model.draft_text
            for start in range(0, len(draft_text), FIELD_DRAFT_CHUNK_SIZE):
                if self._stream_chunk_delay_seconds > 0:
                    time.sleep(self._stream_chunk_delay_seconds)
                yield StreamDelta(text=draft_text[start : start + FIELD_DRAFT_CHUNK_SIZE])
            yield StreamFinal(result=final_model)
            return
        markdown = self._deterministic_markdown(payload)
        final_model = self._validated_model(payload, markdown, response_schema)
        for line in markdown.splitlines(keepends=True):
            if self._stream_chunk_delay_seconds > 0:
                time.sleep(self._stream_chunk_delay_seconds)
            yield StreamDelta(text=line)
        yield StreamFinal(result=final_model)
