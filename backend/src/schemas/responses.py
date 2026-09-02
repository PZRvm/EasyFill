"""跨模块共享的统一响应信封 Schema。

backend-structure.md §11 约定：
- 成功：{"data": {...}, "error": null, "request_id": "req_xxx"}
- 失败：{"data": null, "error": {"code", "message", "retryable"}, "request_id"}

本模块只做纯数据构造（不依赖 Flask），Flask 侧的 jsonify 与错误处理器在 app.py / errors.py；
模块私有 Schema 不放这里，各 api/<模块>/schema.py 自行维护。
"""

from typing import Any
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field


class ApiError(BaseModel):
    """错误载荷模型：details 仅在有值时输出，保证线上错误形状与 §11 三字段样例一致。"""

    model_config = ConfigDict(extra="forbid")

    code: str = Field(description="错误码：业务错误码随阶段 4 按 spec §4.13 注册")
    message: str = Field(description="面向用户的脱敏文案，不含堆栈与内部路径")
    retryable: bool = Field(default=False, description="提示客户端该错误是否值得重试")
    details: dict[str, Any] | None = Field(default=None, description="可选的结构化补充信息")


class ApiResponse(BaseModel):
    """统一响应信封模型：既是构造模板，也供契约测试校验线上响应形状。"""

    model_config = ConfigDict(extra="forbid")

    data: Any = Field(default=None, description="成功载荷；失败时为 null")
    error: ApiError | None = Field(default=None, description="错误载荷；成功时为 null")
    request_id: str = Field(default="", description="请求级唯一 ID，贯穿响应、响应头与日志")

    def to_payload(self) -> dict[str, Any]:
        """输出线上信封字典：error 为空时整体为 null；details 为空时省略字段。"""
        error_payload = None if self.error is None else self.error.model_dump(exclude_none=True)
        return {"data": self.data, "error": error_payload, "request_id": self.request_id}


def generate_request_id() -> str:
    """生成请求级唯一 ID：req_ 前缀 + 32 位十六进制，便于日志检索与信封追踪。"""
    return f"req_{uuid4().hex}"


def build_success_envelope(data: Any, request_id: str) -> dict[str, Any]:
    """构造成功信封 {data, error: null, request_id}。"""
    return ApiResponse(data=data, error=None, request_id=request_id).to_payload()


def build_error_envelope(error: ApiError, request_id: str) -> dict[str, Any]:
    """构造失败信封 {data: null, error, request_id}，信封形状的唯一出口。"""
    return ApiResponse(data=None, error=error, request_id=request_id).to_payload()
