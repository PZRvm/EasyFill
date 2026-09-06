"""字段草稿生成的请求/受理/结果载荷模型（风险字段 AI 草稿批次冻结契约）。

链路口径（计划 20260906175332 v2，2026-09-06 用户裁决"AI 生成交互一律走 SSE"）：
- ``POST /api/tasks/{id}/field-draft``：multipart（``files`` 来源材料 + 表单域
  ``request``＝本模块 ``FieldDraftRequest`` 的 JSON 串）→ **202 受理**，正文为
  ``FieldDraftAcceptedData``（stream_path 指向既有 events 端点）；
- 执行段在 easyfill-gen 线程跑在任务事件总线上：meta → status(adapt_inputs) →
  status(generate_output) → delta×N → done{result: ``FieldDraftResultData``}；
  任务状态零迁移、零新增持久化（总线事件即全部痕迹）；
- 服务端事实优先：label/required 取 analyzed 检查点决策快照，客户端只上送
  声明约束（max_length/data_type/generative），不采信客户端自述展示事实。

数据原则：材料与草稿正文只活在请求栈与总线缓冲内（断线重传后即淘汰），不进
检查点/表/日志；draft_text 上限与 DEC-005 人工输入单条上限同源（2000 字符）。
"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

# ---- 常量（与 analysis.py 的 DEC-005 口径同源） --------------------------------

# 草稿文本上限：与用户人工输入单条上限一致（草稿最终仍经 manual_input 落库）
FIELD_DRAFT_MAX_TEXT_LENGTH = 2_000
# field_id 与 Form Schema 字段 ID 同口径
FIELD_DRAFT_FIELD_ID_MAX_LENGTH = 64

# 声明约束的数据类型取值域（与 FormFieldData.data_type 一致）
FieldDraftDataType = Literal["string", "number", "date", "boolean"]


# ---- 请求（multipart request 表单域的 JSON 串） ---------------------------------


class FieldDraftRequest(BaseModel):
    """字段草稿触发请求（multipart ``request`` 域）。

    只携带"客户端本地 Form Schema 才有的约束"；字段展示事实（label/required）
    由服务端从 analyzed 检查点取，防客户端自述漂移。无自由文本指令——提示由
    服务端组装，杜绝提示注入面。
    """

    model_config = ConfigDict(extra="forbid")

    field_id: str = Field(
        min_length=1, max_length=FIELD_DRAFT_FIELD_ID_MAX_LENGTH, description="目标字段 ID"
    )
    max_length: int | None = Field(
        default=None,
        ge=1,
        le=FIELD_DRAFT_MAX_TEXT_LENGTH,
        description="字段长度约束（可空；来自客户端 Form Schema）",
    )
    data_type: FieldDraftDataType | None = Field(
        default=None, description="字段数据类型（可空；可解析性口径同 FormFieldData）"
    )
    generative: bool | None = Field(
        default=None, description="是否生成性字段（可空；影响提示口径）"
    )


# ---- 202 受理载荷 ---------------------------------------------------------------


class FieldDraftAcceptedData(BaseModel):
    """POST field-draft 202 受理载荷（与 generate/analyze 受理同构）。

    幂等口径：同字段在跑 → 重复触发返回同一载荷（同 request_id）；不同字段
    在跑 → 409 TASK_INVALID_STATE（details.reason=field_draft_in_progress）。
    """

    model_config = ConfigDict(extra="forbid")

    task_id: str = Field(description="远程任务 ID")
    field_id: str = Field(description="本次草稿的目标字段 ID")
    request_id: str = Field(description="草稿执行请求 ID（客户端绑定流防错接）")
    stream_path: str = Field(description="SSE 事件流端点路径（/api/tasks/{id}/events）")


# ---- 模型面输出（Provider response_schema） --------------------------------------


# 模型只产出草稿文本：不要求回显 task_id/field_id（真实模型无法可靠复述 UUID，
# 首次百炼实跑即暴露该缺陷——与分析链路 AnalysisModelOutput/AnalysisResultData
# 的"模型形状 vs 信封形状"分离设计对齐，信封由服务端组装）。
class FieldDraftModelOutput(BaseModel):
    """Provider 结构化输出的 response_schema（field_draft 操作）。"""

    model_config = ConfigDict(extra="forbid")

    draft_text: str = Field(
        min_length=1, max_length=FIELD_DRAFT_MAX_TEXT_LENGTH, description="生成的草稿文本"
    )


# ---- done 事件结果载荷 ----------------------------------------------------------


class FieldDraftResultData(BaseModel):
    """草稿执行 done 事件的 result 载荷（SSE 终态权威文本）。

    delta 增量用于流式呈现，最终文本以本载荷为准（客户端回填草稿框）；
    服务端不落库任何草稿内容。
    """

    model_config = ConfigDict(extra="forbid")

    task_id: str = Field(description="远程任务 ID")
    field_id: str = Field(description="目标字段 ID")
    draft_text: str = Field(
        min_length=1, max_length=FIELD_DRAFT_MAX_TEXT_LENGTH, description="生成的草稿文本"
    )


__all__ = [
    "FIELD_DRAFT_FIELD_ID_MAX_LENGTH",
    "FIELD_DRAFT_MAX_TEXT_LENGTH",
    "FieldDraftAcceptedData",
    "FieldDraftDataType",
    "FieldDraftModelOutput",
    "FieldDraftRequest",
    "FieldDraftResultData",
]
