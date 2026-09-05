"""填表分析模型输出校验器单测（阶段 6 步骤 7）：规则矩阵正反向 + 纯度断言。

覆盖计划 §3 契约点 5 全部规则：
- 合法全绿夹具（四状态齐备）先断言校验成功且派生映射逐字段正确（含
  generative Confirmed → requires_review=True 的例外映射）；
- 逐项违规注入（字段集合 / 来源声明防御 / 四状态语义 / 类型可解析 / 长度
  约束），每项独立用例并断言归一错误码与脱敏 details；
- 纯度断言：ast 解析校验器源码，import 只允许 DTO、错误模型与标准库白名单，
  禁止 Flask、Provider（src.agent.providers）与持久层（src.persistence）依赖。
"""

import ast
from pathlib import Path

import pytest
from pydantic import ValidationError

from src.agent.workflows import analysis_validation
from src.agent.workflows.analysis_validation import validate_analysis_output
from src.api.tasks.schema.analysis import (
    AnalysisModelOutput,
    AnalysisResultData,
    AnalysisSourceLocation,
    AnalysisSourceReference,
    FormFieldData,
    FormSchemaData,
    ModelAlternative,
    ModelFieldOutput,
    SourceDeclaration,
)
from src.errors import (
    CODE_FORM_SCHEMA_INVALID,
    CODE_PROVIDER_INVALID_OUTPUT,
    CODE_SOURCE_FILE_REQUIRED,
    EasyFillError,
)

# ---- 共享夹具：三份来源声明（pdf/xlsx/png）与 6 字段 Form Schema -----------------

SRC_PDF = "src_pdf"
SRC_XLSX = "src_xlsx"
SRC_PNG = "src_png"
FILE_NAMES = {SRC_PDF: "学籍报告.pdf", SRC_XLSX: "成绩单.xlsx", SRC_PNG: "证书.png"}


def _declared_sources() -> list[SourceDeclaration]:
    return [SourceDeclaration(source_id=sid, file_name=name) for sid, name in FILE_NAMES.items()]


def _ref(source_id: str = SRC_PDF) -> AnalysisSourceReference:
    """构造指向声明集合内某来源的最小引用（location/excerpt 可空）。"""
    return AnalysisSourceReference(source_id=source_id, file_name=FILE_NAMES[source_id])


def _form_field(
    field_id: str,
    *,
    data_type: str = "string",
    required: bool = False,
    max_length: int | None = None,
    generative: bool = False,
) -> FormFieldData:
    return FormFieldData(
        id=field_id,
        label=f"标签-{field_id}",
        sheet="汇总表",
        target_range="B2",
        data_type=data_type,
        required=required,
        max_length=max_length,
        generative=generative,
    )


def _form_schema() -> FormSchemaData:
    """6 字段：首必填 string、number、date、generative string、Conflict 演练位、boolean。"""
    return FormSchemaData(
        workbook_name="个人信息与竞赛成果汇总表.xlsx",
        schema_version="form-schema-v1",
        fields=[
            _form_field("f_name", required=True),
            _form_field("f_phone", max_length=11),
            _form_field("f_score", data_type="number"),
            _form_field("f_enroll_date", data_type="date"),
            _form_field("f_bio", max_length=300, generative=True),
            _form_field("f_member", data_type="boolean"),
        ],
    )


def _green_output() -> AnalysisModelOutput:
    """合法全绿夹具：四状态齐备、类型可解析、来源全部落在声明集合内。"""
    return AnalysisModelOutput(
        fields=[
            ModelFieldOutput(
                field_id="f_name",
                proposed_value="张三",
                status="Confirmed",
                sources=[_ref(SRC_PDF)],
            ),
            ModelFieldOutput(
                field_id="f_phone",
                status="Conflict",
                alternatives=[
                    ModelAlternative(value="13800000000", sources=[_ref(SRC_XLSX)]),
                    ModelAlternative(value="13900000000", sources=[_ref(SRC_PDF)]),
                ],
            ),
            ModelFieldOutput(
                field_id="f_score",
                proposed_value="95.5",
                status="Confirmed",
                sources=[_ref(SRC_XLSX)],
            ),
            ModelFieldOutput(
                field_id="f_enroll_date",
                proposed_value="2026-09-01",
                status="Confirmed",
                sources=[_ref(SRC_PDF)],
            ),
            ModelFieldOutput(
                field_id="f_bio",
                proposed_value="该生获省级竞赛金奖，动手能力强。",
                status="Inferred",
                reason="依据证书图片与简历材料综合推断",
                sources=[_ref(SRC_PNG)],
            ),
            ModelFieldOutput(
                field_id="f_member",
                status="Missing",
                reason="全部来源均未提及该字段",
            ),
        ]
    )


# ---- 夹具变换助手：单点违规注入（model_copy 不重校验，恰好模拟越界形态） --------


def _mutate(output: AnalysisModelOutput, field_id: str, **updates) -> AnalysisModelOutput:
    """对指定字段注入单点违规，其余字段保持全绿。"""
    fields = [
        field.model_copy(update=updates) if field.field_id == field_id else field
        for field in output.fields
    ]
    return output.model_copy(update={"fields": fields})


def _drop_field(output: AnalysisModelOutput, field_id: str) -> AnalysisModelOutput:
    return AnalysisModelOutput(
        fields=[field for field in output.fields if field.field_id != field_id]
    )


def _append_field(output: AnalysisModelOutput, field: ModelFieldOutput) -> AnalysisModelOutput:
    return AnalysisModelOutput(fields=[*output.fields, field])


def _duplicate_field(output: AnalysisModelOutput, field_id: str) -> AnalysisModelOutput:
    target = next(field for field in output.fields if field.field_id == field_id)
    return _append_field(output, target.model_copy())


def _validate(
    output: AnalysisModelOutput,
    *,
    form_schema: FormSchemaData | None = None,
    sources: list[SourceDeclaration] | None = None,
) -> AnalysisResultData:
    return validate_analysis_output(
        form_schema if form_schema is not None else _form_schema(),
        _declared_sources() if sources is None else sources,
        output,
        task_id="task-1",
        analysis_version=3,
    )


def _expect_invalid(
    output: AnalysisModelOutput,
    reason: str,
    *,
    code: str = CODE_PROVIDER_INVALID_OUTPUT,
    form_schema: FormSchemaData | None = None,
    sources: list[SourceDeclaration] | None = None,
) -> EasyFillError:
    """断言违规被拦截且归一到指定错误码与 reason，返回异常供进一步断言。"""
    with pytest.raises(EasyFillError) as exc_info:
        _validate(output, form_schema=form_schema, sources=sources)
    error = exc_info.value
    assert error.code == code
    assert error.details["reason"] == reason
    return error


# ---- 合法路径与派生映射 ---------------------------------------------------------


class TestGreenFixture:
    """全绿夹具：校验通过 + 派生映射逐字段正确（映射表冻结断言）。"""

    def test_valid_output_maps_every_decision(self):
        output = _green_output()
        result = _validate(output)
        assert isinstance(result, AnalysisResultData)
        assert result.task_id == "task-1"
        assert result.status == "analyzed"
        assert result.analysis_version == 3
        # 决策顺序沿 Form Schema 白名单（稳定输出序），字段集合一致
        assert [d.field_id for d in result.fields] == [f.id for f in _form_schema().fields]
        by_id = {d.field_id: d for d in result.fields}
        assert all(d.user_modified is False for d in result.fields)  # 服务端产物恒 False

        confirmed = by_id["f_name"]
        assert (confirmed.label, confirmed.required) == ("标签-f_name", True)  # Schema 快照
        assert confirmed.proposed_value == "张三"
        assert confirmed.requires_review is False  # 非 generative Confirmed 免审
        assert confirmed.sources == [_ref(SRC_PDF)]
        assert confirmed.alternatives is None
        assert [c.value for c in confirmed.candidates] == ["张三"]
        assert confirmed.candidates[0].sources == [_ref(SRC_PDF)]
        assert confirmed.candidates[0].confidence is None

        conflict = by_id["f_phone"]
        assert conflict.requires_review is True
        assert conflict.sources is None
        assert conflict.candidates is not None
        assert [c.value for c in conflict.candidates] == ["13800000000", "13900000000"]
        assert all(c.confidence is None for c in conflict.candidates)
        # alternatives 与 candidates 同源原样携带（DEC-002 不静默决胜）
        assert conflict.alternatives == output.fields[1].alternatives

        # number/date 可解析的 Confirmed 同样免审（类型复核通过即直通）
        assert by_id["f_score"].requires_review is False
        assert by_id["f_enroll_date"].requires_review is False

        inferred = by_id["f_bio"]
        assert inferred.requires_review is True  # Inferred 必须人工把关
        assert inferred.sources == [_ref(SRC_PNG)]
        assert [c.value for c in inferred.candidates] == ["该生获省级竞赛金奖，动手能力强。"]
        assert inferred.alternatives is None

        missing = by_id["f_member"]
        assert missing.requires_review is True
        assert missing.proposed_value is None
        assert missing.candidates == []
        assert missing.alternatives is None
        assert missing.sources is None
        assert missing.reason == "全部来源均未提及该字段"  # reason 原样透传

    def test_generative_confirmed_requires_review(self):
        # generative 字段的 Confirmed 例外映射为需审核（生成性内容需人工把关）
        output = _mutate(_green_output(), "f_bio", status="Confirmed")
        result = _validate(output)
        by_id = {d.field_id: d for d in result.fields}
        assert by_id["f_bio"].status == "Confirmed"
        assert by_id["f_bio"].requires_review is True

    def test_inferred_without_sources_yields_no_candidates(self):
        # Inferred 允许无直接来源（区别于 Confirmed 的 ANL-006）：不构造空来源候选行
        output = _mutate(_green_output(), "f_bio", sources=[])
        result = _validate(output)
        inferred = {d.field_id: d for d in result.fields}["f_bio"]
        assert inferred.candidates == []
        assert inferred.sources == []


# ---- 规则 1：字段集合完全一致（ANL-005）-----------------------------------------


class TestFieldSetMismatch:
    def test_missing_field_rejected(self):
        error = _expect_invalid(_drop_field(_green_output(), "f_member"), "field_set_mismatch")
        assert error.details["missing"] == ["f_member"]
        assert error.details["unknown"] == []
        assert error.details["duplicated"] == []

    def test_unknown_field_rejected(self):
        ghost = ModelFieldOutput(
            field_id="f_ghost", proposed_value="幽灵值", status="Confirmed", sources=[_ref()]
        )
        error = _expect_invalid(_append_field(_green_output(), ghost), "field_set_mismatch")
        assert error.details["unknown"] == ["f_ghost"]
        assert error.details["missing"] == []

    def test_duplicated_field_rejected(self):
        error = _expect_invalid(_duplicate_field(_green_output(), "f_name"), "field_set_mismatch")
        assert error.details["duplicated"] == ["f_name"]

    def test_mismatch_lists_truncated_to_five(self):
        # 7 字段声明、模型只回 1 个：6 个缺失截断为前 5，防错误信封膨胀
        schema = FormSchemaData(
            workbook_name="截断演练.xlsx",
            schema_version="form-schema-v1",
            fields=[_form_field(f"f_{i}") for i in range(7)],
        )
        output = AnalysisModelOutput(
            fields=[
                ModelFieldOutput(
                    field_id="f_0", proposed_value="唯一输出", status="Confirmed", sources=[_ref()]
                )
            ]
        )
        error = _expect_invalid(output, "field_set_mismatch", form_schema=schema)
        assert error.details["missing"] == ["f_1", "f_2", "f_3", "f_4", "f_5"]


# ---- 规则 2：声明二次防御与来源归属 ---------------------------------------------


class TestDeclarationDefense:
    def test_unknown_source_id_in_field_sources(self):
        ghost = AnalysisSourceReference(source_id="src_ghost", file_name="幽灵来源.pdf")
        output = _mutate(_green_output(), "f_name", sources=[ghost])
        error = _expect_invalid(output, "unknown_source_id")
        assert error.details["field_id"] == "f_name"
        assert error.details["source_id"] == "src_ghost"

    def test_unknown_source_id_inside_alternatives(self):
        ghost = AnalysisSourceReference(source_id="src_ghost", file_name="幽灵来源.pdf")
        output = _mutate(
            _green_output(),
            "f_phone",
            alternatives=[
                ModelAlternative(value="13800000000", sources=[ghost]),
                ModelAlternative(value="13900000000", sources=[_ref(SRC_PDF)]),
            ],
        )
        error = _expect_invalid(output, "unknown_source_id")
        assert error.details["source_id"] == "src_ghost"

    def test_empty_declared_sources_rejected(self):
        # 声明集合为空：声明侧问题归一 FORM_SCHEMA_INVALID（400，不可重试）
        error = _expect_invalid(
            _green_output(),
            "declared_sources_empty",
            code=CODE_FORM_SCHEMA_INVALID,
            sources=[],
        )
        assert error.status_code == 400
        assert error.retryable is False

    def test_duplicated_declared_source_ids_rejected(self):
        # ADP-006 source_id 任务内唯一：重复声明归一 SOURCE_FILE_REQUIRED（防线二）
        sources = [
            SourceDeclaration(source_id=SRC_PDF, file_name=FILE_NAMES[SRC_PDF]),
            SourceDeclaration(source_id=SRC_PDF, file_name=FILE_NAMES[SRC_PDF]),
            SourceDeclaration(source_id=SRC_PNG, file_name=FILE_NAMES[SRC_PNG]),
        ]
        error = _expect_invalid(
            _green_output(),
            "declared_source_ids_duplicated",
            code=CODE_SOURCE_FILE_REQUIRED,
            sources=sources,
        )
        assert error.status_code == 400
        assert error.retryable is False
        assert error.details["duplicated"] == [SRC_PDF]


# ---- 规则 3：四状态语义 ---------------------------------------------------------


class TestStatusSemantics:
    def test_confirmed_without_source_rejected(self):
        _expect_invalid(_mutate(_green_output(), "f_name", sources=[]), "confirmed_missing_source")

    def test_confirmed_with_none_value_rejected(self):
        _expect_invalid(
            _mutate(_green_output(), "f_name", proposed_value=None), "confirmed_empty_value"
        )

    def test_confirmed_with_blank_value_rejected(self):
        _expect_invalid(
            _mutate(_green_output(), "f_name", proposed_value="   "), "confirmed_empty_value"
        )

    def test_confirmed_empty_value_reported_before_missing_source(self):
        # 同字段双违规：按规则顺序首个违规即抛（值缺失先于来源缺失）
        _expect_invalid(
            _mutate(_green_output(), "f_name", proposed_value=None, sources=[]),
            "confirmed_empty_value",
        )

    def test_conflict_without_alternatives_rejected(self):
        _expect_invalid(
            _mutate(_green_output(), "f_phone", alternatives=None),
            "conflict_requires_alternatives",
        )

    def test_conflict_with_single_alternative_rejected(self):
        output = _mutate(
            _green_output(),
            "f_phone",
            alternatives=[ModelAlternative(value="13800000000", sources=[_ref(SRC_XLSX)])],
        )
        _expect_invalid(output, "conflict_requires_alternatives")

    def test_conflict_with_eleven_alternatives_rejected(self):
        # DEC-005：单字段候选 ≤10，11 个即越界
        alternatives = [
            ModelAlternative(value=f"冲突候选{i}", sources=[_ref(SRC_PDF)]) for i in range(11)
        ]
        error = _expect_invalid(
            _mutate(_green_output(), "f_phone", alternatives=alternatives),
            "too_many_candidates",
        )
        assert error.details["candidate_count"] == 11
        assert error.details["max_candidates"] == 10

    def test_missing_with_proposed_value_rejected(self):
        _expect_invalid(
            _mutate(_green_output(), "f_member", proposed_value="是"), "missing_must_be_bare"
        )

    def test_missing_with_alternatives_rejected(self):
        alternatives = [
            ModelAlternative(value="是", sources=[_ref(SRC_PDF)]),
            ModelAlternative(value="否", sources=[_ref(SRC_XLSX)]),
        ]
        _expect_invalid(
            _mutate(_green_output(), "f_member", alternatives=alternatives),
            "missing_must_be_bare",
        )

    def test_inferred_without_value_rejected(self):
        _expect_invalid(
            _mutate(_green_output(), "f_bio", proposed_value=None), "inferred_requires_value"
        )

    def test_inferred_without_reason_rejected(self):
        _expect_invalid(_mutate(_green_output(), "f_bio", reason=None), "inferred_requires_reason")


# ---- 规则 4：数据类型可解析性 ---------------------------------------------------


class TestDataTypeParseability:
    def test_number_value_not_parseable(self):
        _expect_invalid(
            _mutate(_green_output(), "f_score", proposed_value="九十五分"), "value_not_number"
        )

    def test_date_value_not_parseable(self):
        _expect_invalid(
            _mutate(_green_output(), "f_enroll_date", proposed_value="2026/09/01"),
            "value_not_date",
        )

    def test_boolean_value_invalid(self):
        output = _mutate(
            _green_output(),
            "f_member",
            status="Confirmed",
            proposed_value="maybe",
            sources=[_ref(SRC_PDF)],
        )
        _expect_invalid(output, "value_not_boolean")

    def test_boolean_literal_case_insensitive_accepted(self):
        # "True" 大写形式合法（boolean 口径大小写不敏感）
        output = _mutate(
            _green_output(),
            "f_member",
            status="Confirmed",
            proposed_value="True",
            sources=[_ref(SRC_PDF)],
        )
        result = _validate(output)
        by_id = {d.field_id: d for d in result.fields}
        assert by_id["f_member"].proposed_value == "True"
        assert by_id["f_member"].requires_review is False


# ---- 规则 5：长度约束 -----------------------------------------------------------


class TestLengthConstraint:
    def test_value_exceeds_max_length(self):
        # f_bio 声明 max_length=300：301 字符超限（string 无类型约束，长度仍拦截）
        output = _mutate(_green_output(), "f_bio", proposed_value="长" * 301)
        error = _expect_invalid(output, "value_exceeds_max_length")
        assert error.details["field_id"] == "f_bio"
        assert error.details["max_length"] == 300
        assert error.details["value_length"] == 301


# ---- 错误归一 -------------------------------------------------------------------


class TestErrorNormalization:
    def test_provider_invalid_metadata_and_no_value_leak(self):
        # 结构违规：502 + retryable=True（同输入可重试）；details 只含脱敏定位信息
        error = _expect_invalid(
            _mutate(_green_output(), "f_name", sources=[]), "confirmed_missing_source"
        )
        assert error.status_code == 502
        assert error.retryable is True
        assert error.message == analysis_validation.ANALYSIS_OUTPUT_INVALID_MESSAGE
        assert set(error.details) == {"reason", "field_id"}
        assert "张三" not in str(error.details)  # 不含建议值正文


# ---- 形状冻结边界（Pydantic 解析期执行，校验器不重复断言）-----------------------


class TestShapeFrozenBySchema:
    def test_location_line_order_frozen_by_pydantic(self):
        # location 形状在模型输出解析期由 Pydantic 冻结（行序校验器），非法形状进不了校验器
        with pytest.raises(ValidationError):
            AnalysisSourceLocation(line_start=5, line_end=2)

    def test_status_domain_frozen_by_pydantic(self):
        # 四状态为 Literal：非法状态字面量在解析期即拒绝
        with pytest.raises(ValidationError):
            ModelFieldOutput(field_id="f_name", status="Pending")


# ---- 纯度断言 -------------------------------------------------------------------


class TestModulePurity:
    def test_imports_restricted_to_dto_errors_and_stdlib(self):
        # 校验器只允许 DTO、错误模型与标准库；禁止 Flask / Provider / 持久层依赖
        source = Path(analysis_validation.__file__).read_text(encoding="utf-8")
        tree = ast.parse(source)
        imported: list[str] = []
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imported.extend(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                imported.append(node.module)
        assert imported, "纯度断言前提：模块应存在 import 语句"
        allowed = {
            "datetime",
            "collections.abc",
            "typing",
            "src.api.tasks.schema.analysis",
            "src.errors",
        }
        for name in imported:
            assert name in allowed, f"超出白名单的依赖: {name}"
            for banned in ("flask", "src.agent.providers", "src.persistence"):
                assert not name.startswith(banned), f"禁止依赖: {name}"
