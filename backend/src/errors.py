"""统一错误模型：EasyFillError 异常与 HTTP 传输层通用错误码。

- EasyFillError 是业务代码抛出的统一异常，携带 code/message/retryable/details，
  由 app.py 注册的 Flask 错误处理器转换为统一错误信封（Pydantic 载荷经 to_api_error）；
- 本模块的 CODE_* 是 HTTP 传输层通用码（404/405/500 等），不是业务错误码注册表——
  业务错误码按 spec §4.13 清单随业务阶段逐个启用（首个：HEALTH_CHECK_FAILED，
  阶段 3 步骤 5 依据计划契约核对第 5 条登记，spec §4.13 清单已同步补登）；
- INTERNAL_ERROR_MESSAGE 是未捕获异常的固定对外文案：脱敏，不含堆栈、内部路径
  与异常原文（异常原文与堆栈只允许进入服务端日志）。
"""

from typing import Any

from src.schemas.responses import ApiError

# ---- HTTP 传输层通用错误码（冻结值，契约测试直接断言） ------------------------
CODE_INVALID_REQUEST = "INVALID_REQUEST"
CODE_NOT_FOUND = "NOT_FOUND"
CODE_METHOD_NOT_ALLOWED = "METHOD_NOT_ALLOWED"
CODE_INTERNAL_ERROR = "INTERNAL_ERROR"
CODE_REQUEST_FAILED = "REQUEST_FAILED"

# ---- 业务错误码区（随业务阶段按 spec §4.13 清单逐个启用） --------------------
# 阶段 3 步骤 5 登记的首个业务错误码：健康检查失败——任一依赖探针（当前仅数据库
# 连通）不可达时由 api/health service 抛出，HTTP 503、retryable=true；
# spec §4.13 清单已补登同码（计划契约核对第 5 条授权的文档变更）
CODE_HEALTH_CHECK_FAILED = "HEALTH_CHECK_FAILED"

# 阶段 5（波次 1 契约冻结）一次性启用的业务错误码常量：全部取自 spec §4.13 既有
# 清单，不新增；HTTP 状态与 retryable 语义在抛出点按 spec §4.13"阶段 5 启用错误码
# 语义"段执行（并行波次 3/4 的各模块只读本区常量，禁止再向本文件追加）
CODE_AUTH_REQUIRED = "AUTH_REQUIRED"  # 401：缺失/损坏 Bearer Token
CODE_TOKEN_EXPIRED = "TOKEN_EXPIRED"  # 401：过期或已撤销
CODE_FORBIDDEN = "FORBIDDEN"  # 403：任务不属于当前用户
CODE_TASK_NOT_FOUND = "TASK_NOT_FOUND"  # 404：任务不存在
CODE_TASK_INVALID_STATE = "TASK_INVALID_STATE"  # 409：状态机方向非法
CODE_FILE_UNSUPPORTED = "FILE_UNSUPPORTED"  # 400：MIME/类型不在能力声明内
CODE_FILE_UNREADABLE = "FILE_UNREADABLE"  # 400：文件损坏或适配产出为空
CODE_CONTEXT_CHECK_FAILED = (
    "CONTEXT_CHECK_FAILED"  # 400：生成输入与任务暂存不一致（适配一致性守卫）
)
CODE_PROVIDER_TIMEOUT = "PROVIDER_TIMEOUT"  # 504：Provider 超时（retryable）
CODE_PROVIDER_INVALID_OUTPUT = "PROVIDER_INVALID_OUTPUT"  # 502：模型输出未过校验
CODE_PROVIDER_TASK_BINDING_UNAVAILABLE = "PROVIDER_TASK_BINDING_UNAVAILABLE"  # 503：绑定不可用

# SSE 流式改造批次（2026-09-05）启用的业务错误码：生成被服务侧打断——
# 服务重启导致遗留 generating 任务恢复失败、或 SSE 事件缓冲已淘汰无法续传时
# 使用；retryable=true（重新触发 generate 即可重试）。只出现在 SSE error 事件
# 与任务 failed 落库的 error_code，不新增任何 HTTP 状态语义（spec §4.13 已同步）。
CODE_GENERATION_INTERRUPTED = "GENERATION_INTERRUPTED"

# 阶段 6（波次 1 契约冻结）启用的业务错误码：全部取自 spec §4.13 既有清单，
# 服务填表 analyze 受理层——FORM_SCHEMA_INVALID（Form Schema/声明/目标引用
# 非法）、TARGET_FILE_REQUIRED（目标表缺失或非 .xlsx）、SOURCE_FILE_REQUIRED
# （来源声明为空或与暂存不对应）；后续波次只读本区常量（spec §4.13 已同步）。
CODE_FORM_SCHEMA_INVALID = "FORM_SCHEMA_INVALID"  # 400：Form Schema 或声明非法
CODE_TARGET_FILE_REQUIRED = "TARGET_FILE_REQUIRED"  # 400：目标表缺失/非 xlsx
CODE_SOURCE_FILE_REQUIRED = "SOURCE_FILE_REQUIRED"  # 400：来源声明缺失或不对应

# 未捕获异常对外的固定脱敏文案
INTERNAL_ERROR_MESSAGE = "服务器内部错误，请稍后重试"

# 常见 HTTP 状态 -> 通用码/固定文案；未列出的状态统一回退 REQUEST_FAILED。
# 500 显式登记为 INTERNAL_ERROR：显式 raise InternalServerError 与未捕获异常
# 归一为同一码（docs/api/README.md 的状态映射表与此单一来源对齐）
_HTTP_STATUS_CODES: dict[int, str] = {
    400: CODE_INVALID_REQUEST,
    404: CODE_NOT_FOUND,
    405: CODE_METHOD_NOT_ALLOWED,
    500: CODE_INTERNAL_ERROR,
}
_HTTP_STATUS_MESSAGES: dict[int, str] = {
    400: "请求参数无效",
    404: "请求的资源不存在",
    405: "请求方法不被允许",
    500: INTERNAL_ERROR_MESSAGE,
}
_FALLBACK_ERROR_CODE = CODE_REQUEST_FAILED
_FALLBACK_ERROR_MESSAGE = "请求无法处理"


class EasyFillError(Exception):
    """统一业务异常：路由/服务层抛出，由错误处理器转为统一错误信封。

    status_code 默认 400（请求无效语义），抛出方按业务语义显式覆盖。
    """

    def __init__(
        self,
        code: str,
        message: str,
        *,
        status_code: int = 400,
        retryable: bool = False,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code
        self.retryable = retryable
        self.details = details

    def to_api_error(self) -> ApiError:
        """转为信封错误载荷：code/message/retryable/details 的唯一 Pydantic 承载出口。"""
        return ApiError(
            code=self.code,
            message=self.message,
            retryable=self.retryable,
            details=self.details,
        )


def http_status_error(status_code: int) -> ApiError:
    """按 HTTP 状态构造通用错误载荷：使用固定中文文案，不透出 Werkzeug 默认描述。

    5xx 语义标记 retryable=True（与 internal_error() 的未捕获异常口径一致），
    4xx 为客户端问题不鼓励重试。
    """
    return ApiError(
        code=_HTTP_STATUS_CODES.get(status_code, _FALLBACK_ERROR_CODE),
        message=_HTTP_STATUS_MESSAGES.get(status_code, _FALLBACK_ERROR_MESSAGE),
        retryable=status_code >= 500,
    )


def internal_error() -> ApiError:
    """未捕获异常的统一 500 载荷：固定脱敏文案，标记可重试。"""
    return ApiError(code=CODE_INTERNAL_ERROR, message=INTERNAL_ERROR_MESSAGE, retryable=True)
