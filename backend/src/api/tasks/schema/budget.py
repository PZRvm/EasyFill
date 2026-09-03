"""上下文容量预算明细模型（阶段 5 步骤 6 冻结）。

backend-structure.md §6：后端必须基于逐文件 MarkItDown 适配后的实际内容
精算 Context Budget。本模型承载 capacity_service 的一次精算结果：逐文件
占用、总输入、预留输出、安全余量、Provider 上限、总需求、剩余余量与判定
结论，供后续 POST /api/tasks/{id}/capacity-check 端点直接复用为成功载荷。

容量不足时不走本模型（HTTP 422 统一错误信封，见 errors.py /
capacity_service.py），与 health 模块"失败形状不经成功模型"的口径一致。
字段一律蛇形命名、extra="forbid"，防止意外透出多余键。
"""

from pydantic import BaseModel, ConfigDict, Field


class FileTokenUsage(BaseModel):
    """单份来源文件适配产出的 token 占用明细。"""

    model_config = ConfigDict(extra="forbid")

    file_name: str = Field(description="来源文件名（任务内展示名，不含绝对路径）")
    content_hash: str = Field(description="适配产物内容指纹（与 Analysis Version 指纹同源口径）")
    character_count: int = Field(
        description="适配后文本的字符数（Python len() 口径，含空白与换行）", ge=0
    )
    estimated_tokens: int = Field(
        description="确定性 token 估算值：字符数/4 向上取整（CHARS_PER_TOKEN 口径）", ge=0
    )


class CapacityBudget(BaseModel):
    """一次容量精算的完整预算明细与判定。"""

    model_config = ConfigDict(extra="forbid")

    files: list[FileTokenUsage] = Field(description="逐文件 token 占用明细，顺序与输入文件一致")
    file_count: int = Field(description="参与精算的来源文件数量", ge=0)
    total_input_tokens: int = Field(description="总输入：全部适配产物 token 估算之和", ge=0)
    reserved_output_tokens: int = Field(
        description="预留输出：Provider 能力声明的 max_output", ge=0
    )
    safety_margin_tokens: int = Field(
        description="安全余量：Provider 能力声明的 safety_margin", ge=0
    )
    context_limit_tokens: int = Field(description="上限：Provider 能力声明的 max_context", ge=1)
    total_required_tokens: int = Field(description="总需求 = 总输入 + 预留输出 + 安全余量", ge=0)
    remaining_tokens: int = Field(
        description="剩余余量 = 上限 - 总需求；0 表示恰好达标，负数绝对值即超出量"
    )
    passed: bool = Field(description="容量判定：总需求不超过上限（remaining >= 0）即通过")
