"""节点 1 verify_task_files：文件集合与 Provider 能力校验（生成分支入口）。

职责（骨架 §6"整批原子语义"在生成侧的最后一道闸口）：
1. 从任务文件暂存读出当前来源文件整批（服务端权威数据源，不信任客户端
   元数据粗估）；空批次/记录失效 → FILE_UNREADABLE（提示重传恢复）；
2. 按任务固定的 Provider Binding 解析 Provider 实例（注册表校验未注册/
   版本漂移 → PROVIDER_TASK_BINDING_UNAVAILABLE），能力声明缓存进运行
   上下文供本节点与后续节点消费；
3. 能力对照校验：MIME 白名单、单批数量上限、单文件大小上限、文件名有效
   与内容非空——语义与服务层 validate_upload_batch 同口径（生成时刻的
   防御性复核，防暂存与服务层校验之间出现漂移）。

错误 details 只含净化文件名与数字，无路径无正文。
"""

import hashlib
from typing import Any

from src.agent.adaptation.markitdown_adapter import FILE_UNSUPPORTED_MESSAGE, normalize_mime_type
from src.agent.providers.registry import ProviderBinding
from src.agent.workflows.state import NODE_VERIFY_TASK_FILES, SourceFileRecord, WorkflowRunContext
from src.api.tasks.service.task_service import (
    EMPTY_FILE_MESSAGE,
    FILE_COUNT_EXCEEDED_MESSAGE,
    FILE_SIZE_EXCEEDED_MESSAGE,
    INVALID_FILE_NAME_MESSAGE,
    sanitize_file_name,
)
from src.errors import (
    CODE_FILE_UNREADABLE,
    CODE_FILE_UNSUPPORTED,
    CODE_INVALID_REQUEST,
    CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
    EasyFillError,
)

# 暂存失效的固定脱敏文案（与 TaskFileStore.load 的记录失效文案同口径）
STALE_STORE_MESSAGE = "来源文件暂存已失效，请重新上传"

# Binding 解析失败的固定脱敏文案（不透出注册表内部细节）
BINDING_RESOLVE_MESSAGE = "生成任务绑定的 Provider 当前不可用，请重新创建任务"


def build_verify_task_files_node(ctx: WorkflowRunContext):
    """构造 verify_task_files 节点：暂存读取 → Binding 解析 → 能力对照。"""

    def node(state: dict[str, Any]) -> dict[str, Any]:
        # 1) 服务端权威数据源：任务暂存中的当前整批文件
        stored = ctx.file_store.load(ctx.context.task_id)
        if not stored:
            raise EasyFillError(
                CODE_FILE_UNREADABLE,
                STALE_STORE_MESSAGE,
                status_code=400,
                retryable=False,
                details={"node": NODE_VERIFY_TASK_FILES},
            )

        # 2) 按任务 Binding 解析 Provider：四元组漂移/未注册统一绑定不可用
        try:
            provider = ctx.registry.resolve_binding(ProviderBinding(**ctx.context.provider_binding))
        except EasyFillError as error:
            # 保持 503 语义但收敛为工作流固定文案，details 只含节点定位
            raise EasyFillError(
                CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
                BINDING_RESOLVE_MESSAGE,
                status_code=503,
                retryable=False,
                details={"node": NODE_VERIFY_TASK_FILES},
            ) from error
        ctx.provider = provider
        capabilities = provider.descriptor().capabilities
        ctx.capabilities = capabilities

        # 3) 能力对照（先整批后逐文件；口径与 validate_upload_batch 一致）
        supported = frozenset(
            normalize_mime_type(mime) for mime in capabilities.supported_mime_types
        )
        max_files = capabilities.max_files_per_request
        max_bytes = capabilities.max_file_bytes
        if max_files is not None and len(stored) > max_files:
            raise EasyFillError(
                CODE_FILE_UNSUPPORTED,
                FILE_COUNT_EXCEEDED_MESSAGE,
                status_code=400,
                retryable=False,
                details={"reason": "file_count_exceeded", "max_files": max_files},
            )

        records: list[SourceFileRecord] = []
        for file_ in stored:
            safe_name = sanitize_file_name(file_.file_name)
            if not file_.file_name.strip() or not safe_name.strip():
                raise EasyFillError(
                    CODE_INVALID_REQUEST,
                    INVALID_FILE_NAME_MESSAGE,
                    status_code=400,
                    retryable=False,
                    details={"reason": "invalid_file_name"},
                )
            if not file_.content:
                raise EasyFillError(
                    CODE_FILE_UNREADABLE,
                    EMPTY_FILE_MESSAGE,
                    status_code=400,
                    retryable=False,
                    details={"file_name": safe_name},
                )
            normalized_mime = normalize_mime_type(file_.mime_type)
            if normalized_mime not in supported:
                raise EasyFillError(
                    CODE_FILE_UNSUPPORTED,
                    FILE_UNSUPPORTED_MESSAGE,
                    status_code=400,
                    retryable=False,
                    details={"file_name": safe_name},
                )
            if max_bytes is not None and len(file_.content) > max_bytes:
                raise EasyFillError(
                    CODE_FILE_UNSUPPORTED,
                    FILE_SIZE_EXCEEDED_MESSAGE,
                    status_code=400,
                    retryable=False,
                    details={
                        "file_name": safe_name,
                        "max_file_bytes": max_bytes,
                        "size_bytes": len(file_.content),
                    },
                )
            records.append(
                SourceFileRecord(
                    file_name=safe_name,
                    mime_type=normalized_mime,
                    content=file_.content,
                    content_hash=hashlib.sha256(file_.content).hexdigest(),
                    size_bytes=len(file_.content),
                )
            )
        return {"source_files": records}

    return node
