"""填表分析触发、字段决策与模型输出的请求/响应/SSE 载荷模型。

契约（spec §4.4/§4.6/§4.7/§4.10 + 阶段 6 计划 §3 冻结口径）：
- ``AnalyzeTriggerData``：POST /api/tasks/{id}/analyze 请求体。目标表与来源
  文件已随 POST /files 整批上传（暂存无角色区分），本请求以 file_name 引用
  声明目标表与来源映射，并提交客户端构建的 Form Schema（PRD §3.3：目标
  Excel 读取与 Form Schema 生成属客户端，随分析请求提交）；服务端对声明
  与暂存复核（目标表唯一匹配、来源一一对应），不信任客户端自述；
- ``AnalysisAcceptedData``：202 受理载荷（与 GenerationAcceptedData 同构，
  status 字面量为 analyzing）；字段决策经 SSE done 事件携带，填表流不发布
  delta（结构化决策无逐字渲染语义）；
- ``AnalysisModelOutput``：Provider 结构化输出的 response_schema（模型输出
  的最小形状），经 ``workflows/analysis_validation.py`` 校验器复核后才成为
  ``AnalysisFieldDecision``（补齐 candidates/requires_review 等服务端派生
  字段）；
- ``AnalysisResultData``：SSE done 事件与 GET analysis_result 的决策载荷
  （snake_case 线上格式，客户端 task-api 映射为既有 FieldDecision 契约）。

数据原则（校验器逐条执行，本模块只冻结形状与上限）：
- 字段集合必须与 Form Schema 完全一致（ANL-005：遗漏即非法，不代填
  Missing）；
- 非空 Confirmed 必须至少一个来源引用（ANL-006）；
- Conflict 必须返回全部候选（DEC-002：alternatives ≥ 2 且全量）；
- sources/alternatives 的 source_id 必须属于本任务声明来源集合；
- 数值上限对齐 DEC-005：表单字段 ≤500、单字段候选 ≤10、建议值 ≤2000
  字符、excerpt ≤500 字符。
"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

# ---- 取值域与常量（单一来源） --------------------------------------------------

# 目标字段数据类型（spec §4.4 FormField.dataType）
FormDataType = Literal["string", "number", "date", "boolean"]

# 字段决策四状态（spec §4.7 / DEC-001）
FieldStatus = Literal["Confirmed", "Inferred", "Missing", "Conflict"]

# 模型输出 Schema 版本：analyze 请求必须原样携带，服务端校验一致
ANALYSIS_OUTPUT_SCHEMA_VERSION = "analysis-output-v1"

# DEC-005 上限（受理层与校验器双侧执行；与客户端 reviewInputSchema 同源）
MAX_FORM_FIELDS = 500
MAX_CANDIDATES_PER_FIELD = 10
MAX_PROPOSED_VALUE_LENGTH = 2000
MAX_EXCERPT_LENGTH = 500


# ---- Form Schema（客户端提交，服务端复核） -------------------------------------

# 数据类型可解析口径（校验器执行，此处登记口径供文档引用）：
# - number：proposed_value 必须可 float() 解析；
# - boolean：proposed_value ∈ {"true", "false"}（大小写不敏感）；
# - date：proposed_value 必须是 ISO 日期（YYYY-MM-DD，datetime.date.fromisoformat）；
# - string：无额外约束（长度由 MAX_PROPOSED_VALUE_LENGTH 兜底）。


class FormFieldData(BaseModel):
    """目标表单字段声明（客户端 Form Schema 构建产物，写入白名单成员）。"""

    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=64, description="字段 ID（任务内稳定）")
    label: str = Field(min_length=1, max_length=200, description="字段显示名（标签单元格文本）")
    semantic_type: str | None = Field(
        default=None, max_length=64, description="语义类型（可空，如 name/phone）"
    )
    sheet: str = Field(min_length=1, max_length=128, description="目标 Sheet 名")
    target_range: str = Field(
        min_length=1, max_length=64, description="写入白名单位置（如 C4 / B14:F18）"
    )
    data_type: FormDataType = Field(description="数据类型（决定写入值可解析性校验）")
    required: bool = Field(description="是否必填")
    max_length: int | None = Field(
        default=None, ge=1, le=MAX_PROPOSED_VALUE_LENGTH, description="长度约束（可空）"
    )
    format: str | None = Field(default=None, max_length=64, description="格式约束（可空）")
    existing_value: str | None = Field(
        default=None, max_length=MAX_PROPOSED_VALUE_LENGTH, description="原表已有值快照"
    )
    generative: bool = Field(description="是否允许生成性内容")


class UnrecognizedRegionData(BaseModel):
    """不可识别区域（FRM-006：不能安全识别的区域如实列举，不猜测目标位置）。"""

    model_config = ConfigDict(extra="forbid")

    sheet: str = Field(min_length=1, max_length=128)
    range: str = Field(min_length=1, max_length=64)
    reason: str = Field(min_length=1, max_length=200)


class FormSchemaData(BaseModel):
    """目标工作簿结构快照（客户端随 analyze 请求提交的整体声明）。"""

    model_config = ConfigDict(extra="forbid")

    workbook_name: str = Field(min_length=1, max_length=255, description="目标工作簿名")
    schema_version: str = Field(
        min_length=1, max_length=32, description="Schema 结构版本（form-schema-v1）"
    )
    fields: list[FormFieldData] = Field(
        min_length=1, max_length=MAX_FORM_FIELDS, description="字段清单（写入白名单）"
    )
    unrecognized_regions: list[UnrecognizedRegionData] = Field(
        default_factory=list, description="不可识别区域列表（默认空）"
    )

    @model_validator(mode="after")
    def _field_ids_unique(self) -> "FormSchemaData":
        """字段 ID 任务内唯一：重复 ID 会让决策归属产生歧义，受理即拒绝。"""
        ids = [field.id for field in self.fields]
        if len(ids) != len(set(ids)):
            raise ValueError("form_schema.fields 存在重复字段 ID")
        return self


class SourceDeclaration(BaseModel):
    """来源文件声明：source_id（任务内稳定）与暂存文件名的映射。"""

    model_config = ConfigDict(extra="forbid")

    source_id: str = Field(min_length=1, max_length=64, description="来源文件任务内稳定 ID")
    file_name: str = Field(min_length=1, max_length=255, description="本批上传中的来源文件名")


class AnalyzeTriggerData(BaseModel):
    """POST /api/tasks/{id}/analyze 请求体模型。

    prompt 为填表任务提示词（选填）：服务端不保存原文，trim 后按创建时
    ``prompt_hash`` 比对一致性（与 generate 同口径），任何表/日志/检查点
    不得出现原文。
    """

    model_config = ConfigDict(extra="forbid")

    form_schema: FormSchemaData = Field(description="客户端构建的 Form Schema（写入白名单）")
    target_file_name: str = Field(
        min_length=1, max_length=255, description="目标表文件名（须在本批上传中唯一匹配）"
    )
    sources: list[SourceDeclaration] = Field(
        min_length=1, max_length=MAX_FORM_FIELDS, description="来源声明（source_id ↔ file_name）"
    )
    prompt: str | None = Field(
        default=None, description="任务提示词原文（填表选填；服务端只留指纹）"
    )
    output_schema_version: str = Field(
        min_length=1, max_length=32, description="模型输出 Schema 版本（须为 analysis-output-v1）"
    )

    @model_validator(mode="after")
    def _source_ids_unique(self) -> "AnalyzeTriggerData":
        """source_id 任务内唯一（spec ADP-006），重复即受理拒绝。"""
        ids = [source.source_id for source in self.sources]
        if len(ids) != len(set(ids)):
            raise ValueError("sources 存在重复 source_id")
        return self

    @model_validator(mode="after")
    def _target_not_in_sources(self) -> "AnalyzeTriggerData":
        """目标表不得同时声明为来源（角色互斥）。"""
        if any(source.file_name == self.target_file_name for source in self.sources):
            raise ValueError("目标表文件不得同时声明为来源文件")
        return self


class AnalysisAcceptedData(BaseModel):
    """POST /api/tasks/{id}/analyze 受理载荷（202，阶段 6 冻结）。

    语义：分析已受理、任务进入 analyzing、执行体在进程内后台线程运行；
    字段决策改由 ``stream_path`` 指向的 SSE 端点以 done 事件携带
    （填表流不发布 delta）。幂等口径与 generate 一致：任务已在 analyzing
    且执行器在跑 → 重复触发返回同一载荷（不派生新版本）。
    """

    model_config = ConfigDict(extra="forbid")

    task_id: str = Field(description="远程任务 ID")
    status: Literal["analyzing"] = Field(description="受理后固定为 analyzing")
    stream_path: str = Field(description="SSE 事件流端点路径（/api/tasks/{id}/events）")
    analysis_version: int = Field(ge=1, description="本次受理对应的 Analysis Version")


# ---- 来源引用（模型输出与决策载荷共用形状） ------------------------------------


class AnalysisSourceLocation(BaseModel):
    """来源定位（spec §4.3 SourceLocation 的 snake_case 线上形状）。

    校验器复核形状约束：line_end 不得早于 line_start；bbox 为四元组。
    """

    model_config = ConfigDict(extra="forbid")

    page: int | None = Field(default=None, ge=1, description="页码（PDF 类来源）")
    sheet: str | None = Field(default=None, min_length=1, max_length=128, description="Sheet 名")
    range: str | None = Field(default=None, min_length=1, max_length=64, description="区域")
    section: str | None = Field(default=None, min_length=1, max_length=128, description="章节")
    paragraph: int | None = Field(default=None, ge=0, description="段落序号")
    line_start: int | None = Field(default=None, ge=1, description="起始行")
    line_end: int | None = Field(default=None, ge=1, description="结束行")
    bbox: tuple[float, float, float, float] | None = Field(
        default=None, description="图像边界框 [x1, y1, x2, y2]"
    )

    @model_validator(mode="after")
    def _lines_ordered(self) -> "AnalysisSourceLocation":
        if (
            self.line_start is not None
            and self.line_end is not None
            and self.line_end < self.line_start
        ):
            raise ValueError("来源结束行不能早于开始行")
        return self


class AnalysisSourceReference(BaseModel):
    """来源引用：决策/候选指向本任务来源文件与位置（ANL-006 的承载形状）。"""

    model_config = ConfigDict(extra="forbid")

    source_id: str = Field(min_length=1, max_length=64, description="本任务来源文件稳定 ID")
    file_name: str = Field(min_length=1, max_length=255, description="来源文件名快照（审核展示用）")
    location: AnalysisSourceLocation | None = Field(default=None, description="来源定位（可空）")
    excerpt: str | None = Field(
        default=None, min_length=1, max_length=MAX_EXCERPT_LENGTH, description="最短依据摘录"
    )


# ---- 模型输出（Provider response_schema 的最小形状） ---------------------------


class ModelAlternative(BaseModel):
    """冲突候选（DEC-002：Conflict 必须返回全部候选及各自来源）。"""

    model_config = ConfigDict(extra="forbid")

    value: str = Field(min_length=1, max_length=MAX_PROPOSED_VALUE_LENGTH)
    sources: list[AnalysisSourceReference] = Field(min_length=1)


class ModelFieldOutput(BaseModel):
    """模型对单个字段的判定输出（经校验器复核后才成为决策）。"""

    model_config = ConfigDict(extra="forbid")

    field_id: str = Field(min_length=1, max_length=64, description="必须来自 Form Schema")
    proposed_value: str | None = Field(
        default=None, max_length=MAX_PROPOSED_VALUE_LENGTH, description="建议写入值（可空）"
    )
    status: FieldStatus = Field(description="Confirmed/Inferred/Missing/Conflict")
    reason: str | None = Field(
        default=None, min_length=1, max_length=500, description="推断/缺失/冲突说明"
    )
    sources: list[AnalysisSourceReference] = Field(
        default_factory=list, description="支持该值的来源引用"
    )
    alternatives: list[ModelAlternative] | None = Field(
        default=None, description="冲突候选（Conflict 时必填且 ≥2）"
    )


class AnalysisModelOutput(BaseModel):
    """Provider 结构化输出的 response_schema（阶段 6 冻结）。

    字段集合必须与 Form Schema 完全一致（ANL-005）——校验器逐 ID 比对，
    遗漏或多余均归一 PROVIDER_INVALID_OUTPUT（retryable，同输入可重试）。
    """

    model_config = ConfigDict(extra="forbid")

    fields: list[ModelFieldOutput] = Field(
        min_length=1, max_length=MAX_FORM_FIELDS, description="字段判定输出清单"
    )


# ---- 决策载荷（SSE done 事件与 GET analysis_result） ---------------------------


class AnalysisCandidate(BaseModel):
    """决策候选值（Conflicted 的候选按稳定顺序全量返回）。"""

    model_config = ConfigDict(extra="forbid")

    value: str = Field(min_length=1, max_length=MAX_PROPOSED_VALUE_LENGTH)
    sources: list[AnalysisSourceReference] = Field(min_length=1)
    confidence: float | None = Field(default=None, ge=0, le=1, description="模型置信度（可空）")


class AnalysisFieldDecision(BaseModel):
    """服务端决策（校验器产物）：SSE done / GET analysis_result 的字段条目。

    requires_review 映射（阶段 6 冻结）：Inferred/Missing/Conflict → true；
    Confirmed → false，但 generative=true 字段的 Confirmed → true（生成性
    内容需人工把关）。label/required 为 Form Schema 的版本内快照（审核
    展示用）。user_modified 恒为 false（用户修改只发生在客户端）。
    """

    model_config = ConfigDict(extra="forbid")

    field_id: str = Field(min_length=1, max_length=64)
    label: str = Field(min_length=1, max_length=200)
    required: bool = Field(description="必填性版本内快照")
    status: FieldStatus = Field(description="Confirmed/Inferred/Missing/Conflict")
    proposed_value: str | None = Field(
        default=None, max_length=MAX_PROPOSED_VALUE_LENGTH, description="模型建议值（可空）"
    )
    reason: str | None = Field(default=None, min_length=1, max_length=500)
    candidates: list[AnalysisCandidate] = Field(
        default_factory=list, max_length=MAX_CANDIDATES_PER_FIELD, description="候选值（稳定顺序）"
    )
    alternatives: list[ModelAlternative] | None = Field(
        default=None, description="冲突全部候选（与 candidates 同源）"
    )
    sources: list[AnalysisSourceReference] | None = Field(
        default=None, description="直接来源引用（可空）"
    )
    user_modified: bool = Field(description="是否用户修改（服务端产物恒 false）")
    requires_review: bool = Field(description="是否需要人工审核")


class AnalysisResultData(BaseModel):
    """分析成功载荷：SSE done 事件 result 与 GET analysis_result 共用形状。

    status 固定为 analyzed（远程暂停终点，阶段 7 resume 消费）。
    """

    model_config = ConfigDict(extra="forbid")

    task_id: str = Field(description="远程任务 ID")
    status: Literal["analyzed"] = Field(description="分析完成后的暂停态")
    analysis_version: int = Field(ge=1, description="本次产出的 Analysis Version")
    fields: list[AnalysisFieldDecision] = Field(
        min_length=1, max_length=MAX_FORM_FIELDS, description="字段决策清单"
    )


class AnalysisStreamDone(BaseModel):
    """填表流 done 事件的 data 载荷（与前端 analysisStreamDoneSchema 对齐）。

    生成流与填表流共用 SSE 端点与六事件形态：done 的 result 为本模型
    （fields 形状）或 GenerationResultData（markdown 形状），二者结构互斥，
    总线发布期按联合校验（generation_execution._StreamDonePayload）。
    序列化口径：出栈一律 ``model_dump(exclude_none=True)``——可选字段不输出
    null 键，与前端冻结 Zod（optional 非 nullable）对齐。
    """

    model_config = ConfigDict(extra="forbid")

    result: AnalysisResultData = Field(description="分析成功载荷（字段决策清单）")


__all__ = [
    "ANALYSIS_OUTPUT_SCHEMA_VERSION",
    "AnalysisAcceptedData",
    "AnalysisCandidate",
    "AnalysisFieldDecision",
    "AnalysisModelOutput",
    "AnalysisResultData",
    "AnalysisSourceLocation",
    "AnalysisSourceReference",
    "AnalysisStreamDone",
    "AnalyzeTriggerData",
    "FieldStatus",
    "FormFieldData",
    "FormSchemaData",
    "FormDataType",
    "MAX_CANDIDATES_PER_FIELD",
    "MAX_EXCERPT_LENGTH",
    "MAX_FORM_FIELDS",
    "MAX_PROPOSED_VALUE_LENGTH",
    "ModelAlternative",
    "ModelFieldOutput",
    "SourceDeclaration",
    "UnrecognizedRegionData",
]
