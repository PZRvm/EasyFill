"""跨模块共享 Schema 包：统一响应信封的聚合导出。

模块间共享 Schema 只放本包（backend-structure.md §4 约定），模块私有 Schema 不在此导出。
"""

from src.schemas.responses import (
    ApiError,
    ApiResponse,
    build_error_envelope,
    build_success_envelope,
    generate_request_id,
)

__all__ = [
    "ApiError",
    "ApiResponse",
    "build_error_envelope",
    "build_success_envelope",
    "generate_request_id",
]
