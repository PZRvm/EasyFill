"""节点 4 generate_output：唯一模型调用节点（LLMProvider.structured_generate）。

职责（骨架 §5"Analyze Direct Context 是唯一主模型分析节点"）：
- 整个生成分支只有本节点接触 Provider 模型调用；调用经注册表按任务
  Binding 解析出的 Provider 实例（节点 1 已缓存到运行上下文）；
- 载荷契约（冻结，2026-09-04 终验修订）：``{task_id, analysis_version, prompt,
sources:[{file_name, content}]}``——content 为适配后完整正文。
  提示词原文只随本载荷进入 Provider 请求栈——Mock 为进程内实现、百炼为
  HTTPS 请求体，均不落任何服务端持久层；
- 响应 Schema 只声明 ``markdown`` 字段（原文模式：Provider 直接返回完整
  Markdown 正文）；Provider 侧已把超时归一 PROVIDER_TIMEOUT、结构化校验
  失败归一 PROVIDER_INVALID_OUTPUT，本节点原样透传。

产物正文的校验不在本节点（职责分离）：空/超长/元数据一致性由节点 5
validate_model_output 阻断。
"""

from typing import Any

from pydantic import BaseModel

from src.agent.workflows.state import NODE_GENERATE_OUTPUT, WorkflowRunContext
from src.errors import CODE_PROVIDER_TASK_BINDING_UNAVAILABLE, EasyFillError

# Provider 解析缺失的固定脱敏文案（正常编排不可达，防御编排缺陷）
PROVIDER_MISSING_MESSAGE = "生成任务绑定的 Provider 当前不可用，请重新创建任务"


class WorkflowMarkdownResult(BaseModel):
    """structured_generate 的响应 Schema：仅声明 markdown 字段（原文模式）。"""

    markdown: str


def build_generate_output_node(ctx: WorkflowRunContext):
    """构造 generate_output 节点：组装冻结载荷并调用唯一模型出口。"""

    def node(state: dict[str, Any]) -> dict[str, Any]:
        provider = ctx.provider
        if provider is None:
            # 防御：节点 1 未解析 Provider 即到达本节点属编排缺陷
            raise EasyFillError(
                CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
                PROVIDER_MISSING_MESSAGE,
                status_code=503,
                retryable=False,
                details={"node": NODE_GENERATE_OUTPUT},
            )
        # 冻结载荷：来源逐文件携带适配后完整正文（content）——"完整或不提交"是
        # 产品第一原则，真实 Provider 必须收到材料内容才能生成（终验曾发现仅传
        # 文件名导致百炼输出与材料无关，Mock 确定性回显掩盖了该缺陷）。
        payload: dict[str, Any] = {
            "task_id": ctx.context.task_id,
            "analysis_version": ctx.context.analysis_version,
            # 提示词与来源正文只进入 Provider 请求栈，出栈即回收（不写日志/检查点）
            "prompt": ctx.context.prompt,
            "sources": [
                {"file_name": item.file_name, "content": item.text}
                for item in state.get("adapted_files", [])
            ],
        }
        result = provider.structured_generate(
            operation="generate",
            payload=payload,
            response_schema=WorkflowMarkdownResult,
        )
        return {"markdown": result.markdown}

    return node
