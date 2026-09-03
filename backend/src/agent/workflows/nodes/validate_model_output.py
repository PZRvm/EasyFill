"""节点 5 validate_model_output：产物校验（非空 + 长度 + 元数据一致性）。

职责（生成分支的最后一道闸口，失败统一 PROVIDER_INVALID_OUTPUT 502）：
1. Markdown 非空：strip 后非空（空/纯空白产物视为 Provider 非法输出）；
2. 长度上限：不超过 ``GENERATION_MARKDOWN_MAX_LENGTH``（阶段 5 冻结的
   确定性产物长度契约，Mock 与真实 Provider 同口径）；
3. 元数据一致性：按正文计算 ``artifact_meta``（类型/SHA-256 指纹/字符数），
   并显式复核指纹与字符数同构——构造即一致，复核是防未来改动破坏口径的
   自检位；服务层 trigger_generation 还会做第二遍一致性复核。

错误 details 只含 reason 与数字，绝不含产物正文。
"""

import hashlib
from typing import Any

from src.agent.providers.mock import GENERATION_MARKDOWN_MAX_LENGTH
from src.agent.workflows.state import NODE_VALIDATE_MODEL_OUTPUT, WorkflowRunContext
from src.api.tasks.schema.generation import GenerationArtifactMeta
from src.api.tasks.service.task_service import GENERATION_OUTPUT_INVALID_MESSAGE
from src.errors import CODE_PROVIDER_INVALID_OUTPUT, EasyFillError


def _invalid(reason: str, **numbers: int) -> EasyFillError:
    """构造产物非法 502：固定脱敏文案 + reason 与纯数字 details。"""
    details: dict[str, Any] = {"reason": reason, "node": NODE_VALIDATE_MODEL_OUTPUT}
    details.update(numbers)
    return EasyFillError(
        CODE_PROVIDER_INVALID_OUTPUT,
        GENERATION_OUTPUT_INVALID_MESSAGE,
        status_code=502,
        retryable=False,
        details=details,
    )


def build_validate_model_output_node(ctx: WorkflowRunContext):
    """构造 validate_model_output 节点：三段校验通过则产出元数据增量。"""

    def node(state: dict[str, Any]) -> dict[str, Any]:
        markdown = state.get("markdown", "")

        # 1) 非空校验
        if not markdown.strip():
            raise _invalid("markdown_empty")
        # 2) 长度上限校验（冻结契约值，超长输出按非法产物阻断）
        if len(markdown) > GENERATION_MARKDOWN_MAX_LENGTH:
            raise _invalid(
                "markdown_too_long",
                character_count=len(markdown),
                max_length=GENERATION_MARKDOWN_MAX_LENGTH,
            )

        # 3) 元数据一致性：按正文计算并显式复核（构造即一致的自检位）
        meta = GenerationArtifactMeta(
            artifact_type="markdown",
            content_hash=hashlib.sha256(markdown.encode("utf-8")).hexdigest(),
            character_count=len(markdown),
        )
        if meta.character_count != len(markdown) or len(meta.content_hash) != 64:
            raise _invalid("artifact_meta_inconsistent", character_count=len(markdown))
        return {"artifact_meta": meta.model_dump()}

    return node
