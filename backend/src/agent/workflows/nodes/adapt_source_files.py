"""节点 2 adapt_source_files：逐文件 MarkItDown 适配，任一失败整批失败。

职责（骨架 §5"Adapt Source Files"约束的落地）：
- 对节点 1 读出的每份来源文件独立调用 ``adapt_source_file``——独立转换、
  独立成败；任一文件抛出（MIME 不支持/字节损坏/产出为空）即中止整个 run
  （不跳过、不降级、不以剩余文件继续），异常码原样透传（FILE_*）；
- 与执行器协议传入的适配产物声明做一致性守卫：文件名 + 原始字节指纹序列
  必须逐一相同（骨架 §5"重试时文件集合、Hash 保持不变"）。声明与暂存
  漂移 → CONTEXT_CHECK_FAILED（复核失去基准，如实阻断）。

说明：服务层在调用执行器前已按暂存做过一次适配（协议入参即其产物），
本节点从同一暂存重新适配出权威产物并做一致性断言——代价是对同一批文件
跑两遍 MarkItDown（Stage 5 Mock/文本材料的可接受成本），换来的是生成
工作流自身持有骨架 §5 的完整节点语义与防漂移守卫。
"""

from typing import Any

from src.agent.adaptation.markitdown_adapter import adapt_source_file
from src.agent.workflows.state import NODE_ADAPT_SOURCE_FILES, WorkflowRunContext
from src.errors import CODE_CONTEXT_CHECK_FAILED, EasyFillError

# 声明与暂存漂移的固定脱敏文案（不含文件名与正文）
DECLARED_MISMATCH_MESSAGE = "生成输入与任务暂存不一致，请重试生成"


def build_adapt_source_files_node(ctx: WorkflowRunContext):
    """构造 adapt_source_files 节点：权威重适配 + 声明一致性守卫。"""

    def node(state: dict[str, Any]) -> dict[str, Any]:
        # 逐文件独立适配：任一异常直接中止整批（整批原子语义）
        adapted = [
            adapt_source_file(record.file_name, record.mime_type, record.content)
            for record in state.get("source_files", [])
        ]

        # 一致性守卫：协议声明的适配产物必须与权威重适配结果逐位一致
        declared = [(item.file_name, item.content_hash) for item in ctx.declared_files]
        fresh = [(item.file_name, item.content_hash) for item in adapted]
        if declared != fresh:
            raise EasyFillError(
                CODE_CONTEXT_CHECK_FAILED,
                DECLARED_MISMATCH_MESSAGE,
                status_code=400,
                retryable=False,
                details={"node": NODE_ADAPT_SOURCE_FILES},
            )
        return {"adapted_files": adapted}

    return node
