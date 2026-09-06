"""人工审核提交（resume）的请求/响应载荷模型（阶段 7 冻结）。

契约（spec §4.10 + 阶段 7 计划 §3 契约点 2）：
- ``ResumeTriggerData``：POST /api/tasks/{id}/resume 请求体。客户端在 Excel
  写入成功后提交用户处理结果，服务端对 analyzed 检查点复核字段集合与版本
  （不信任客户端自述），落 ``resumed`` 检查点（``user_input_json`` 的首个
  写入方）并把任务收口为 completed——服务端不写 Excel，写入白名单与
  输出产物均属客户端（PRD §3.3/§8.1）；
- ``ResumeAcceptedData``：200 载荷。幂等口径：重复相同 resume → 同一 200；
  completed 后携带新输入再确认（重开审核改值再确认）→ append 新 resumed
  检查点、仍 200。

数据原则（载荷最小化，service 层执行复核，本模块只冻结形状与上限）：
- fields 只含 field_id/action/final_value/user_modified——来源正文、提示词
  与完整决策快照不上送，日志与 request_summary 不落字段值（负向断言约束）；
- 字段集合必须与该版本 analyzed 检查点的决策 field_id 集合完全一致
  （不一致 → 400 INVALID_REQUEST，reason=fields_mismatch）；
- 数值上限对齐 DEC-005（与 analysis.py 同源）：单条 final_value ≤2000
  字符、提交决策 ≤500 条。
"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

# ---- 取值域与常量（单一来源） --------------------------------------------------

# 审核动作四值（与客户端 reviewDecisionInputSchema.action 同源冻结）
ReviewAction = Literal["accept", "select_candidate", "manual_input", "keep_empty"]

# DEC-005 上限（客户端 REVIEW_INPUT_MAX_LENGTH 同源）
MAX_REVIEW_VALUE_LENGTH = 2000
MAX_RESUME_FIELDS = 500


# ---- 请求体 --------------------------------------------------------------------


class ResumeFieldInput(BaseModel):
    """单字段用户处理结果：审核动作 + 冻结后的最终值。"""

    model_config = ConfigDict(extra="forbid")

    field_id: str = Field(
        min_length=1, max_length=64, description="字段 ID（必须来自该版本决策检查点）"
    )
    action: ReviewAction = Field(
        description="审核动作（accept/select_candidate/manual_input/keep_empty）"
    )
    final_value: str | None = Field(
        default=None,
        max_length=MAX_REVIEW_VALUE_LENGTH,
        description="冻结最终值（keep_empty 或留空字段为 null）",
    )
    user_modified: bool = Field(description="是否用户修改")


class ResumeOutputFact(BaseModel):
    """客户端已写入的输出产物事实（审计锚点：文件名 + 内容 Hash）。"""

    model_config = ConfigDict(extra="forbid")

    file_name: str = Field(
        min_length=1, max_length=255, description="输出文件名（<原名>_已填写[_vN].xlsx）"
    )
    content_hash: str = Field(
        min_length=8, max_length=128, description="输出文件 SHA-256（十六进制）"
    )


class ResumeTriggerData(BaseModel):
    """POST /api/tasks/{id}/resume 请求体模型。

    字段集合与 analysis_version 的一致性在 service 层对 analyzed 检查点复核，
    本模型只冻结形状、唯一性与 DEC-005 上限。
    """

    model_config = ConfigDict(extra="forbid")

    analysis_version: int = Field(
        ge=1, description="必须等于任务当前 Analysis Version（不一致 → 409）"
    )
    fields: list[ResumeFieldInput] = Field(
        min_length=1,
        max_length=MAX_RESUME_FIELDS,
        description="用户处理结果（field_id 集合须与该版本决策检查点完全一致）",
    )
    output: ResumeOutputFact = Field(description="客户端已写入的输出产物事实")

    @model_validator(mode="after")
    def _field_ids_unique(self) -> "ResumeTriggerData":
        """field_id 重复会让审核留痕归属产生歧义，受理即拒绝。"""
        ids = [field.field_id for field in self.fields]
        if len(ids) != len(set(ids)):
            raise ValueError("fields 存在重复 field_id")
        return self


# ---- 响应载荷 ------------------------------------------------------------------


class ResumeAcceptedData(BaseModel):
    """POST /api/tasks/{id}/resume 成功载荷（200，阶段 7 冻结）。

    语义：用户输入已登记（resumed 检查点携带 user_input_json）且任务收口为
    completed。客户端在本载荷返回前已完成本地 Excel 写入与产物登记链路的
    前置步骤，本端点不感知写入细节（只有 output 事实锚点）。
    """

    model_config = ConfigDict(extra="forbid")

    task_id: str = Field(description="远程任务 ID")
    status: Literal["completed"] = Field(description="收口后固定为 completed")
    analysis_version: int = Field(ge=1, description="本次确认对应的 Analysis Version")


__all__ = [
    "MAX_RESUME_FIELDS",
    "MAX_REVIEW_VALUE_LENGTH",
    "ResumeAcceptedData",
    "ResumeFieldInput",
    "ResumeOutputFact",
    "ResumeTriggerData",
    "ReviewAction",
]
