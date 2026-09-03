"""节点 3 verify_context_budget：基于适配后实际内容的容量精算（超限阻断）。

职责（骨架 §6"模型调用前阻断"在生成工作流内的落地）：
- 消费步骤 6 的 ``evaluate_capacity``：输入为节点 2 的适配产物与节点 1
  解析出的 Provider 能力声明；超限抛 CONTEXT_CAPACITY_EXCEEDED（422，
  details 为纯数字预算摘要），在唯一模型调用节点之前阻断；
- 能力三字段口径与服务层一致：max_context / max_output 取自描述符，
  safety_margin 按 max_output 的 1/8 向下取整推导（ProviderCapabilities
  尚无原生声明位；与 task_service._SAFETY_MARGIN_DIVISOR 同一冻结裁决，
  两处取值必须保持一致）。

字段桥接：步骤 5 的 ``AdaptedFile`` 字段名为 ``text``，而 capacity_service
的 ``AdaptedFileLike`` 协议消费 ``adapted_text``——两者本波次均禁改，此处
做零语义变化的字段映射视图（与服务层 _to_capacity_view 同口径）。
"""

from dataclasses import dataclass
from typing import Any

from src.agent.workflows.state import NODE_VERIFY_CONTEXT_BUDGET, WorkflowRunContext
from src.api.tasks.service.capacity_service import (
    CONTEXT_CHECK_FAILED_MESSAGE,
    evaluate_capacity,
)
from src.api.tasks.service.task_service import CapacityCapability
from src.errors import CODE_CONTEXT_CHECK_FAILED, EasyFillError

# 安全余量推导除数：与 task_service._SAFETY_MARGIN_DIVISOR 同值（冻结裁决，
# 能力声明出现原生 safety_margin 字段后两处一并切换）
_SAFETY_MARGIN_DIVISOR = 8


@dataclass(frozen=True)
class _AdaptedTextView:
    """AdaptedFile → capacity_service.AdaptedFileLike 协议视图（字段一一对应）。"""

    file_name: str
    adapted_text: str
    content_hash: str


def build_verify_context_budget_node(ctx: WorkflowRunContext):
    """构造 verify_context_budget 节点：精算通过则产出预算明细增量。"""

    def node(state: dict[str, Any]) -> dict[str, Any]:
        capabilities = ctx.capabilities
        if capabilities is None:
            # 防御：节点 1 未解析能力即到达本节点属编排缺陷，按无法精算阻断
            raise EasyFillError(
                CODE_CONTEXT_CHECK_FAILED,
                CONTEXT_CHECK_FAILED_MESSAGE,
                status_code=400,
                retryable=False,
                details={"node": NODE_VERIFY_CONTEXT_BUDGET},
            )
        capacity = CapacityCapability(
            max_context=capabilities.max_context,
            max_output=capabilities.max_output,
            safety_margin=capabilities.max_output // _SAFETY_MARGIN_DIVISOR,
        )
        # 超限时 evaluate_capacity 直接抛 CONTEXT_CAPACITY_EXCEEDED（422）
        budget = evaluate_capacity(
            adapted_files=[
                _AdaptedTextView(
                    file_name=item.file_name,
                    adapted_text=item.text,
                    content_hash=item.content_hash,
                )
                for item in state.get("adapted_files", [])
            ],
            capabilities=capacity,
        )
        return {"budget": budget.model_dump()}

    return node
