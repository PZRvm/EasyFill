"""填表分析模型输出校验器：Provider 结构化输出 → 服务端决策的唯一转换闸口。

模块职责（阶段 6 步骤 7，纯函数模块）：
- 输入 Form Schema（写入白名单）、来源声明与 ``AnalysisModelOutput``，逐条执行
  计划 §3 契约点 5 冻结的校验规则；全部通过则派生 ``AnalysisResultData``
  （SSE done / GET analysis_result 的决策载荷），任一违规抛 ``EasyFillError``；
- 只依赖 DTO（``src.api.tasks.schema.analysis``）与统一错误模型（``src.errors``），
  禁止 import Flask、Provider、持久层——纯函数，可独立单测、可被任何执行体复用。

校验规则（顺序执行，首个违规即抛；编号对齐 PRD §5.6/§5.7 与 DEC 系列）：
1. 字段集合完全一致（ANL-005）：模型 fields 的 field_id 集合 == form_schema 的
   字段 ID 集合；缺失（遗漏）、多余（未知字段）、模型内重复 field_id 均为
   PROVIDER_INVALID_OUTPUT（reason=field_set_mismatch，details 附
   missing/unknown/duplicated 列表并截断至前 5 项防膨胀）；
2. 声明二次防御（受理层已拦，此处为防线二）：declared_sources 的 source_id
   集合为空 → FORM_SCHEMA_INVALID；声明内重复 source_id（ADP-006 任务内唯一）
   → SOURCE_FILE_REQUIRED；模型输出任何 source_id（含 alternatives 内）不在
   声明集合 → PROVIDER_INVALID_OUTPUT（reason=unknown_source_id）；
3. 四状态语义：
   - Confirmed：proposed_value 非空（confirmed_empty_value——Confirmed 必须有
     建议值），且 sources ≥1（ANL-006，confirmed_missing_source）；
   - Conflict：alternatives 非 None 且 ≥2（DEC-002 冲突必须返回全部候选，
     conflict_requires_alternatives），且 ≤ MAX_CANDIDATES_PER_FIELD
     （DEC-005，too_many_candidates）；
   - Missing：不得携带 proposed_value 或 alternatives（missing_must_be_bare）；
   - Inferred：必须携带 proposed_value（inferred_requires_value）与 reason
     （DEC-003 推断必须标明依据，inferred_requires_reason）；
4. 数据类型可解析性（proposed_value 非 None 时按 form_field.data_type，口径冻结
   于 analysis.py 模块注释）：number → float() 可解析（value_not_number）；
   boolean ∈ {"true","false"} 大小写不敏感（value_not_boolean）；date →
   date.fromisoformat 可解析（value_not_date）；string 无额外约束；
5. 长度约束：form_field.max_length 非 None 且 len(proposed_value) 超限 →
   value_exceeds_max_length。

形状冻结口径：location 形状与四状态字面量由 Pydantic（extra="forbid" + Literal +
行序 validator）在模型输出解析期执行，本模块不重复断言，只复核来源归属与语义。

错误归一（details 只含脱敏定位信息 field_id/source_id/数字，绝不含值正文）：
- 结构违规 → PROVIDER_INVALID_OUTPUT（502，retryable=True：同输入可重试）；
- 声明侧问题 → FORM_SCHEMA_INVALID / SOURCE_FILE_REQUIRED（400，不可重试）；
- 本模块不抛任何非 EasyFillError 异常（datetime/float 解析失败捕获 ValueError
   并归一 PROVIDER_INVALID_OUTPUT）。

决策派生映射（校验通过后逐字段构造 AnalysisFieldDecision，顺序沿 Form Schema
白名单，保证稳定输出序）：
- label/required：取 Form Schema 对应字段的版本内快照；user_modified 恒 False
  （用户修改只发生在客户端）；reason 原样透传（可为 None）；
- candidates：Confirmed/Inferred → [{value: proposed_value, sources,
  confidence: None}]（Inferred 无直接来源时不构造候选行：AnalysisCandidate
  .sources 下限 1，空来源候选无法成立）；Conflict → alternatives 逐个映射；
  Missing → []；
- alternatives：仅 Conflict 原样携带（与 candidates 同源，不静默决胜），其余 None；
- sources（直接来源）：Confirmed/Inferred → model.sources；
  Conflict/Missing → None；
- requires_review：Inferred/Missing/Conflict → True；Confirmed → False，但
  form_field.generative=True 的 Confirmed → True（生成性内容需人工把关）。
"""

import datetime
from collections.abc import Sequence
from typing import Any

from src.api.tasks.schema.analysis import (
    MAX_CANDIDATES_PER_FIELD,
    AnalysisCandidate,
    AnalysisFieldDecision,
    AnalysisModelOutput,
    AnalysisResultData,
    FormFieldData,
    FormSchemaData,
    ModelFieldOutput,
    SourceDeclaration,
)
from src.errors import (
    CODE_FORM_SCHEMA_INVALID,
    CODE_PROVIDER_INVALID_OUTPUT,
    CODE_SOURCE_FILE_REQUIRED,
    EasyFillError,
)

# field_set_mismatch 详情列表的截断上限：前 5 项足够定位问题，同时防超大输出
# 把错误信封撑爆（DEC-005 字段上限 500，全量透出会放大体积）
MISMATCH_DETAIL_LIMIT = 5

# 固定脱敏文案（不含任何值正文、内部路径与堆栈）
ANALYSIS_OUTPUT_INVALID_MESSAGE = "模型输出未通过校验，可重试"
DECLARATION_INVALID_MESSAGE = "Form Schema 或来源声明非法"
SOURCES_INVALID_MESSAGE = "来源声明缺失或不对应"

# boolean 数据类型的合法字面值（大小写不敏感，口径冻结于 analysis.py 模块注释）
_BOOLEAN_LITERALS = frozenset({"true", "false"})


def _is_blank(value: str | None) -> bool:
    """判空口径：None 或去空白后为空均视为未携带值（Confirmed/Inferred 共用）。"""
    return value is None or value.strip() == ""


def _provider_invalid(reason: str, **locators: Any) -> EasyFillError:
    """结构违规统一归一：PROVIDER_INVALID_OUTPUT 502、retryable=True（同输入可重试）。

    locators 只允许脱敏定位信息（field_id/source_id/数字上限等），由调用点
    保证不含建议值与摘录正文。
    """
    details: dict[str, Any] = {"reason": reason, **locators}
    return EasyFillError(
        CODE_PROVIDER_INVALID_OUTPUT,
        ANALYSIS_OUTPUT_INVALID_MESSAGE,
        status_code=502,
        retryable=True,
        details=details,
    )


def _check_field_set(form_schema: FormSchemaData, model_output: AnalysisModelOutput) -> None:
    """规则 1（ANL-005）：字段集合与 Form Schema 完全一致，三类偏差合并一次报告。

    遗漏不得代填 Missing（受理语义：模型必须对每个白名单字段给出判定）；
    列表保持声明/模型出现顺序并截断，便于日志定位且不膨胀。
    """
    declared_ids = [field.id for field in form_schema.fields]
    declared_set = set(declared_ids)
    # 模型侧按出现顺序去重收集：重复 field_id 会让决策归属产生歧义，需显式列出
    model_ids: list[str] = []
    duplicated: list[str] = []
    for field in model_output.fields:
        if field.field_id in model_ids and field.field_id not in duplicated:
            duplicated.append(field.field_id)
        elif field.field_id not in model_ids:
            model_ids.append(field.field_id)
    model_set = set(model_ids)
    missing = [field_id for field_id in declared_ids if field_id not in model_set]
    unknown = [field_id for field_id in model_ids if field_id not in declared_set]
    if missing or unknown or duplicated:
        raise _provider_invalid(
            "field_set_mismatch",
            missing=missing[:MISMATCH_DETAIL_LIMIT],
            unknown=unknown[:MISMATCH_DETAIL_LIMIT],
            duplicated=duplicated[:MISMATCH_DETAIL_LIMIT],
        )


def _check_declarations(
    declared_sources: Sequence[SourceDeclaration], model_output: AnalysisModelOutput
) -> None:
    """规则 2：声明二次防御（受理层已拦，此处防线二）+ 模型引用的来源归属复核。"""
    source_ids = [source.source_id for source in declared_sources]
    if not source_ids:
        # 声明集合为空：声明侧问题（非模型输出问题），不可重试
        raise EasyFillError(
            CODE_FORM_SCHEMA_INVALID,
            DECLARATION_INVALID_MESSAGE,
            status_code=400,
            retryable=False,
            details={"reason": "declared_sources_empty"},
        )
    # ADP-006：source_id 任务内唯一，重复声明归一来源声明错误（防线二）
    duplicated = [
        source_id for source_id in dict.fromkeys(source_ids) if source_ids.count(source_id) > 1
    ]
    if duplicated:
        raise EasyFillError(
            CODE_SOURCE_FILE_REQUIRED,
            SOURCES_INVALID_MESSAGE,
            status_code=400,
            retryable=False,
            details={
                "reason": "declared_source_ids_duplicated",
                "duplicated": duplicated[:MISMATCH_DETAIL_LIMIT],
            },
        )
    # 模型输出引用的任何 source_id（含 alternatives 内）都必须落在声明集合内：
    # 幻觉 source_id 在进入审核界面前拦截
    valid_ids = set(source_ids)
    for field in model_output.fields:
        for reference in field.sources:
            if reference.source_id not in valid_ids:
                raise _provider_invalid(
                    "unknown_source_id", field_id=field.field_id, source_id=reference.source_id
                )
        for alternative in field.alternatives or []:
            for reference in alternative.sources:
                if reference.source_id not in valid_ids:
                    raise _provider_invalid(
                        "unknown_source_id",
                        field_id=field.field_id,
                        source_id=reference.source_id,
                    )


def _check_status_semantics(field: ModelFieldOutput) -> None:
    """规则 3：四状态语义（PRD §5.6/§5.7、DEC-002/003/005，首个违规即抛）。"""
    if field.status == "Confirmed":
        if _is_blank(field.proposed_value):
            # Confirmed 必须有建议值：空值 Confirmed 是语义矛盾
            raise _provider_invalid("confirmed_empty_value", field_id=field.field_id)
        if not field.sources:
            # ANL-006：非空 Confirmed 必须至少一个来源引用
            raise _provider_invalid("confirmed_missing_source", field_id=field.field_id)
    elif field.status == "Conflict":
        if field.alternatives is None or len(field.alternatives) < 2:
            # DEC-002：冲突必须返回全部候选（≥2），不得静默决胜
            raise _provider_invalid("conflict_requires_alternatives", field_id=field.field_id)
        if len(field.alternatives) > MAX_CANDIDATES_PER_FIELD:
            # DEC-005：单字段候选上限，防止冲突字段撑爆决策载荷
            raise _provider_invalid(
                "too_many_candidates",
                field_id=field.field_id,
                candidate_count=len(field.alternatives),
                max_candidates=MAX_CANDIDATES_PER_FIELD,
            )
    elif field.status == "Missing":
        if field.proposed_value is not None or field.alternatives is not None:
            # Missing 必须是裸状态：携带值或候选说明模型自相矛盾
            raise _provider_invalid("missing_must_be_bare", field_id=field.field_id)
    else:  # Inferred
        if _is_blank(field.proposed_value):
            raise _provider_invalid("inferred_requires_value", field_id=field.field_id)
        if _is_blank(field.reason):
            # DEC-003：推断必须标明依据，供人工审核判断
            raise _provider_invalid("inferred_requires_reason", field_id=field.field_id)


def _check_value_parseable(form_field: FormFieldData, field: ModelFieldOutput) -> None:
    """规则 4：数据类型可解析性（proposed_value 非 None 时按声明 data_type 复核）。

    解析口径冻结于 analysis.py 模块注释；解析失败（ValueError）统一归一
    PROVIDER_INVALID_OUTPUT，不向调用方泄漏原始异常。
    """
    value = field.proposed_value
    if value is None:
        return
    if form_field.data_type == "number":
        try:
            float(value)
        except ValueError:
            raise _provider_invalid("value_not_number", field_id=field.field_id) from None
    elif form_field.data_type == "boolean":
        if value.lower() not in _BOOLEAN_LITERALS:
            raise _provider_invalid("value_not_boolean", field_id=field.field_id)
    elif form_field.data_type == "date":
        try:
            datetime.date.fromisoformat(value)
        except ValueError:
            raise _provider_invalid("value_not_date", field_id=field.field_id) from None
    # string：无额外类型约束（长度由规则 5 与 MAX_PROPOSED_VALUE_LENGTH 兜底）


def _check_value_length(form_field: FormFieldData, field: ModelFieldOutput) -> None:
    """规则 5：Form Schema 声明的 max_length 约束（建议值超限即非法输出）。"""
    if (
        form_field.max_length is not None
        and field.proposed_value is not None
        and len(field.proposed_value) > form_field.max_length
    ):
        raise _provider_invalid(
            "value_exceeds_max_length",
            field_id=field.field_id,
            max_length=form_field.max_length,
            value_length=len(field.proposed_value),
        )


def _derive_decision(form_field: FormFieldData, field: ModelFieldOutput) -> AnalysisFieldDecision:
    """校验通过后的决策派生（映射表见模块 docstring；调用前提：规则 1-5 已通过）。"""
    if field.status in ("Confirmed", "Inferred"):
        # Confirmed 必有来源（规则 3 已保证）；Inferred 允许无直接来源——此时不
        # 构造候选行（AnalysisCandidate.sources 下限 1，空来源候选无法成立），
        # 审核走 proposed_value 本体
        candidates = (
            [
                AnalysisCandidate(
                    value=field.proposed_value, sources=list(field.sources), confidence=None
                )
            ]
            if field.sources
            else []
        )
        direct_sources = list(field.sources)
        alternatives = None
    elif field.status == "Conflict":
        # 全候选透传：candidates 与 alternatives 同源（DEC-002 不静默决胜）
        candidates = [
            AnalysisCandidate(value=alt.value, sources=list(alt.sources), confidence=None)
            for alt in field.alternatives or []
        ]
        direct_sources = None
        alternatives = list(field.alternatives or [])
    else:  # Missing：裸状态，无候选无直接来源
        candidates = []
        direct_sources = None
        alternatives = None
    return AnalysisFieldDecision(
        field_id=field.field_id,
        label=form_field.label,
        required=form_field.required,
        status=field.status,
        proposed_value=field.proposed_value,
        reason=field.reason,
        candidates=candidates,
        alternatives=alternatives,
        sources=direct_sources,
        user_modified=False,
        requires_review=field.status != "Confirmed" or form_field.generative,
    )


def validate_analysis_output(
    form_schema: FormSchemaData,
    declared_sources: Sequence[SourceDeclaration],
    model_output: AnalysisModelOutput,
    *,
    task_id: str,
    analysis_version: int,
) -> AnalysisResultData:
    """校验填表分析模型输出并派生决策载荷。

    参数为三条校验轴（Form Schema 白名单、来源声明、模型输出）+ 信封字段：
    task_id/analysis_version 为关键字-only 必填——它们是 ``AnalysisResultData``
    的必填字段而校验器无从推断，只能由调用方（分析工作流/执行段）显式提供，
    以此杜绝占位值混入 SSE done 事件。

    返回校验通过的 ``AnalysisResultData``（status 固定 analyzed）；任一规则违规
    抛对应归一的 ``EasyFillError``（结构违规 retryable=True 可同输入重试）。
    """
    # 规则 1 → 2 顺序执行：集合一致 → 声明防御，首个违规即抛
    _check_field_set(form_schema, model_output)
    _check_declarations(declared_sources, model_output)
    # 规则 3 → 4 → 5 逐字段执行（规则 1 已保证两边 ID 一一对应，可安全建索引）；
    # 决策沿 Form Schema 白名单顺序派生，保证稳定输出序
    model_fields = {field.field_id: field for field in model_output.fields}
    decisions: list[AnalysisFieldDecision] = []
    for form_field in form_schema.fields:
        output_field = model_fields[form_field.id]
        _check_status_semantics(output_field)
        _check_value_parseable(form_field, output_field)
        _check_value_length(form_field, output_field)
        decisions.append(_derive_decision(form_field, output_field))
    return AnalysisResultData(
        task_id=task_id,
        status="analyzed",
        analysis_version=analysis_version,
        fields=decisions,
    )
