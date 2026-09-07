"""任务创建/文件上传/状态查询/取消的请求与响应模型（阶段 5 步骤 4 冻结）。

契约（spec §4.10 / docs/api/README.md 索引行）：
- ``TaskCreateData``：POST /api/tasks 请求体，只允许
  client_task_id / task_type / file_set_hash / prompt 四键（extra="forbid"）；
  task_type 限定 form_fill | generate；file_set_hash 为 64 位 hex 的 SHA-256。
  prompt 为可选键——但 generate 任务必填，该业务规则在 service 层判定
  （缺失/空白 → 400 INVALID_REQUEST，details.reason=prompt_required），
  模型层不做，保证"请求形状"与"业务语义"两层错误可区分；
- ``TaskCreatedData`` / ``TaskStatusData`` / ``FilesUploadedData`` /
  ``TaskCancelledData``：各端点成功载荷（经 router 复验后走统一信封）；
- ``TaskStatusData.analysis_result``【阶段 6 步骤 9】：可选决策快照——仅
  form_fill 且 analyzed 的任务由 service 从该版本 analyzed 检查点附加
  （SSE done 事件丢失窗口期的客户端恢复通道）；既有消费方按可选字段
  零破坏兼容；
- ``TaskStatusData.temporary_files``【阶段 8 步骤 4】：可选临时文件清理
  摘要（``TemporaryFileSummaryData`` 脱敏最小集）——仅存在
  provider_temporary_file 登记行时由 service 附加，无登记行省略该键。

安全约定：prompt 原文只允许出现在请求栈内存；本模块的任何响应模型都
只承载 prompt_hash（SHA-256 hex），绝不出现提示词原文（负向断言守卫）。
"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

# 循环导入核实（阶段 6 步骤 9 落地前已确认）：analysis.py 只依赖 typing 与
# pydantic，不反向 import 本模块（其常量均为本地定义，无需 FINGERPRINT_LENGTH），
# 因此这里可以安全地顶层 import AnalysisResultData——若日后 analysis 反向
# 依赖本模块，须改为 TYPE_CHECKING + future annotations 并在 Pydantic 构建期
# 解析前显式 rebuild_model。
from src.api.tasks.schema.analysis import AnalysisResultData

# 任务类型取值域（与 remote_task.task_type 列注释一致；generate 跳过 Form Schema
# 与字段决策链路，form_fill 走阶段 6 填表分析）
TASK_TYPE_FORM_FILL: Literal["form_fill"] = "form_fill"
TASK_TYPE_GENERATE: Literal["generate"] = "generate"
TaskType = Literal["form_fill", "generate"]

# client_task_id 与 remote_task.client_task_id 列宽对齐（36，UUID 形客户端任务 ID）
CLIENT_TASK_ID_MAX_LENGTH = 36
# 指纹字段定长（SHA-256 hex）
FINGERPRINT_LENGTH = 64

# 任务状态值域常量（与 service/task_service.py 状态机单一来源对齐，这里只做
# 文档性引用；响应模型对 status 不加 Literal，避免状态机扩展时双处漂移）


class TaskCreateData(BaseModel):
    """POST /api/tasks 请求体模型。

    prompt 原文仅在请求处理栈内存中流转：service trim 后立即 SHA-256，
    任何表/日志/检查点只允许出现 hash。
    """

    model_config = ConfigDict(extra="forbid")

    client_task_id: str = Field(
        min_length=1,
        max_length=CLIENT_TASK_ID_MAX_LENGTH,
        description="客户端任务 ID（逻辑关联键）",
    )
    task_type: TaskType = Field(description="任务类型：form_fill（填表）或 generate（生成）")
    file_set_hash: str = Field(
        min_length=FINGERPRINT_LENGTH,
        max_length=FINGERPRINT_LENGTH,
        description="来源文件集合 SHA-256 指纹（64 位 hex，客户端按同一口径计算）",
    )
    prompt: str | None = Field(
        default=None, description="任务提示词原文（generate 任务必填）；服务端只保留其 SHA-256"
    )


class ProviderBindingData(BaseModel):
    """Provider Binding 四元组快照（任务创建时固定，此后不可变更）。"""

    model_config = ConfigDict(extra="forbid")

    provider_id: str = Field(description="Provider 标识")
    model_id: str = Field(description="模型 ID")
    adapter_version: str = Field(description="适配器版本")
    capability_version: str = Field(description="能力声明版本")


class TaskCreatedData(BaseModel):
    """POST /api/tasks 成功载荷：新建或幂等命中既有任务。"""

    model_config = ConfigDict(extra="forbid")

    task_id: str = Field(description="远程任务 ID（UUID）")
    client_task_id: str = Field(description="客户端任务 ID（原样回显）")
    status: str = Field(description="任务状态：新建/重跑恒为 created")
    task_type: TaskType = Field(description="任务类型")
    analysis_version: int = Field(ge=1, description="当前 Analysis Version（幂等命中时不变）")
    file_set_hash: str = Field(description="来源文件集合指纹")
    prompt_hash: str | None = Field(
        default=None, description="提示词 SHA-256 指纹；未携带提示词时为 null"
    )
    provider_binding: ProviderBindingData = Field(description="固定后的 Provider Binding 四元组")
    idempotent: bool = Field(
        description="true 表示 (client_task_id, file_set_hash, prompt_hash) 完全一致命中既有任务"
    )
    created_at: str = Field(description="任务创建时间（北京墙钟 ISO 字符串）")


class UploadedFileInfo(BaseModel):
    """单份已接收来源文件的元数据（不含内容正文与任何路径）。"""

    model_config = ConfigDict(extra="forbid")

    file_name: str = Field(description="来源文件名（净化后的纯文件名）")
    mime_type: str = Field(description="规范化后的 MIME 类型")
    size_bytes: int = Field(ge=0, description="文件字节数")
    content_hash: str = Field(
        min_length=FINGERPRINT_LENGTH, max_length=FINGERPRINT_LENGTH, description="内容 SHA-256"
    )


class FilesUploadedData(BaseModel):
    """POST /api/tasks/{id}/files 成功载荷：整批原子接收结果。"""

    model_config = ConfigDict(extra="forbid")

    task_id: str = Field(description="远程任务 ID")
    status: str = Field(description="任务状态：整批接收成功后为 files_received")
    file_count: int = Field(ge=1, description="本次接收的文件数量")
    files: list[UploadedFileInfo] = Field(description="逐文件元数据，顺序与上传顺序一致")


class TemporaryFileSummaryData(BaseModel):
    """单条服务端临时文件的脱敏清理摘要（阶段 8 步骤 4）。

    脱敏最小集：不含 content_hash 与 provider_file_id（敏感标识不进对外
    载荷，契约测试负向断言守卫）；expires_at 为北京墙钟 ISO 字符串。
    """

    model_config = ConfigDict(extra="forbid")

    file_name: str = Field(description="来源文件名（净化后的纯文件名）")
    is_target: bool = Field(description="是否目标表文件")
    cleanup_status: str = Field(
        description="清理状态：pending / deleted / expired / failed（failed 可重试）"
    )
    expires_at: str = Field(description="预计过期时间（北京墙钟 ISO 字符串）")


class TaskStatusData(BaseModel):
    """GET /api/tasks/{id} 成功载荷：脱敏状态视图。

    只输出状态与指纹类字段：不含提示词原文、不含文件内容、不含任何路径。
    analysis_result 为可选决策快照（阶段 6 步骤 9 恢复通道）：仅 form_fill
    且 analyzed 的任务携带；service 侧缺失/损坏防御路径直接省略该键（与
    exclude_none 序列化口径一致，不输出 null 键——前端冻结 Zod 为 optional
    非 nullable）。
    """

    model_config = ConfigDict(extra="forbid")

    task_id: str = Field(description="远程任务 ID")
    client_task_id: str = Field(description="客户端任务 ID（逻辑关联）")
    status: str = Field(description="工作流状态（状态机值域）")
    task_type: TaskType = Field(description="任务类型")
    analysis_version: int = Field(ge=1, description="当前 Analysis Version")
    error_code: str | None = Field(default=None, description="脱敏错误码；无错误时为 null")
    prompt_hash: str | None = Field(default=None, description="提示词 SHA-256 指纹；未携带为 null")
    file_set_hash: str = Field(description="来源文件集合指纹")
    provider_binding: ProviderBindingData = Field(description="Provider Binding 四元组")
    created_at: str = Field(description="创建时间（北京墙钟 ISO 字符串）")
    updated_at: str = Field(description="最近更新时间（北京墙钟 ISO 字符串）")
    analysis_result: AnalysisResultData | None = Field(
        default=None,
        description=(
            "字段决策快照（AnalysisResultData 形状）；仅 form_fill 且 analyzed 任务携带，"
            "其余任务省略该键"
        ),
    )
    temporary_files: list[TemporaryFileSummaryData] | None = Field(
        default=None,
        description=(
            "服务端临时文件清理摘要（阶段 8 步骤 4）；仅存在 provider_temporary_file "
            "登记行时携带，无登记行省略该键"
        ),
    )


class TaskCancelledData(BaseModel):
    """POST /api/tasks/{id}/cancel 成功载荷。"""

    model_config = ConfigDict(extra="forbid")

    task_id: str = Field(description="远程任务 ID")
    status: str = Field(description="任务状态：取消成功后为 cancelled")


# 填表/生成任务类型常量的再导出：调用方从本模块即可取全创建请求的取值域
__all__ = [
    "CLIENT_TASK_ID_MAX_LENGTH",
    "FINGERPRINT_LENGTH",
    "FilesUploadedData",
    "ProviderBindingData",
    "TASK_TYPE_FORM_FILL",
    "TASK_TYPE_GENERATE",
    "TaskCancelledData",
    "TaskCreateData",
    "TaskStatusData",
    "TemporaryFileSummaryData",
    "UploadedFileInfo",
]
