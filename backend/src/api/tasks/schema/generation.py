"""生成触发与生成结果的请求/响应/SSE 事件模型。

契约（spec §4.10 / 3.10 冻结口径 + SSE 流式改造批次 2026-09-05 冻结）：
- ``GenerateTriggerData``：POST /api/tasks/{id}/generate 请求体。服务端不保存
  提示词原文（数据最小化），因此 generate 必须随请求重新提交 prompt——
  service 层将其 trim 后 SHA-256，与创建时落库的 prompt_hash 比对，
  不一致即拒绝（details.reason=prompt_mismatch），保证"同版本同输入"的
  幂等语义不被中途改写；
- ``GenerationArtifactMeta`` / ``GenerationResultData``：生成成功载荷。
  Markdown 产物内容只经响应返回、由客户端登记为 task_artifact，服务端
  不留档（计划 §2.3 数据原则），artifact_meta 携带产物指纹供客户端对账；
- ``GenerationAcceptedData``：generate 改造为 202 触发端点后的受理载荷——
  只表示"生成已受理并在后台执行"，Markdown 全文改由 SSE done 事件携带；
- ``GenerationStream*`` 六模型：GET /api/tasks/{id}/events 的 SSE 事件 data
  载荷（meta/status/delta/done/error/cancelled）。线上形态为
  ``event: <type>`` + ``id: <seq>`` + ``data: <json>``，心跳用注释行
  ``: ping`` 不占 seq。事件缓冲仅为断线重传服务（内存 + 上限淘汰），
  服务端不持久化任何 markdown 正文（delta 原文与 prompt 同列禁入
  checkpoint 摘要，只允许记字数等元信息）。
"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from src.api.tasks.schema.task_io import FINGERPRINT_LENGTH
from src.schemas.responses import ApiError

# 产物类型值域：本阶段生成任务只产出 Markdown 文档
ArtifactType = Literal["markdown"]


class GenerateTriggerData(BaseModel):
    """POST /api/tasks/{id}/generate 请求体模型。

    prompt 原文只存在于请求处理栈内存：hash 比对完成后即随请求栈回收，
    任何表/日志/检查点不得出现原文。
    """

    model_config = ConfigDict(extra="forbid")

    prompt: str = Field(description="任务提示词原文（须与创建时的 prompt_hash 同源）")


class GenerationArtifactMeta(BaseModel):
    """生成产物元数据（不含产物正文，正文经 markdown 字段一次性返回）。"""

    model_config = ConfigDict(extra="forbid")

    artifact_type: ArtifactType = Field(description="产物类型：当前恒为 markdown")
    content_hash: str = Field(
        min_length=FINGERPRINT_LENGTH,
        max_length=FINGERPRINT_LENGTH,
        description="产物内容 SHA-256（客户端登记 task_artifact 的对账指纹）",
    )
    character_count: int = Field(ge=1, description="产物字符数（Python len() 口径）")


class GenerationResultData(BaseModel):
    """生成完成载荷：含 Markdown 内容（SSE done 事件与旧同步响应同构）。"""

    model_config = ConfigDict(extra="forbid")

    task_id: str = Field(description="远程任务 ID")
    status: str = Field(description="任务状态：生成成功后为 completed")
    analysis_version: int = Field(ge=1, description="本次产出的 Analysis Version")
    markdown: str = Field(
        min_length=1, description="生成的 Markdown 内容（仅经响应返回，服务端不留档）"
    )
    artifact_meta: GenerationArtifactMeta = Field(description="产物元数据（类型/指纹/字符数）")


class GenerationAcceptedData(BaseModel):
    """POST /api/tasks/{id}/generate 受理载荷（202，SSE 流式改造批次冻结）。

    语义：生成已受理、任务进入 generating、执行体在进程内后台线程运行；
    正文与产物元数据不再随本响应返回，改由 ``stream_path`` 指向的 SSE
    端点以 done 事件携带（与旧同步响应的 GenerationResultData 同构）。
    幂等口径：任务已在 generating 且执行器在跑 → 重复触发返回同一载荷
    （不派生新版本）；已 completed 再触发 409（终态封闭），重新执行须经
    创建端点的 restart_version 重建路径。
    """

    model_config = ConfigDict(extra="forbid")

    task_id: str = Field(description="远程任务 ID")
    status: Literal["generating"] = Field(description="受理后固定为 generating")
    stream_path: str = Field(
        description="SSE 事件流端点路径（/api/tasks/{id}/events），客户端据此订阅增量"
    )
    analysis_version: int = Field(ge=1, description="本次受理对应的 Analysis Version")


# ---- SSE 事件模型（GET /api/tasks/{id}/events，data 载荷逐事件冻结） ----------
# phase 取值与工作流节点一一对应（容量精算节点已移除，2026-09 产品决策），
# status 事件只在工作流真实到达该节点时发布——进度不撒谎。
# analyze_output【阶段 6 扩展】：填表分析流的唯一模型调用节点（同端点复用，
# 生成流永不发布该 phase，填表流永不发布 generate_output/delta）。
GenerationStreamPhase = Literal[
    "verify_files", "adapt_inputs", "generate_output", "analyze_output", "validate"
]


class GenerationStreamProviderRef(BaseModel):
    """meta 事件携带的 Provider 标识（脱敏：只有 ID，不含密钥与配置）。"""

    model_config = ConfigDict(extra="forbid")

    provider_id: str = Field(description="Provider ID（任务创建时绑定的 provider_id）")
    model_id: str = Field(description="模型 ID")


class GenerationStreamMeta(BaseModel):
    """meta 事件：订阅建立时首发（Last-Event-ID 续传时 replayed=True）。"""

    model_config = ConfigDict(extra="forbid")

    request_id: str = Field(description="触发生成的请求级 ID（贯穿日志）")
    task_id: str = Field(description="远程任务 ID")
    analysis_version: int = Field(ge=1, description="本次执行的 Analysis Version")
    provider: GenerationStreamProviderRef = Field(description="执行本次生成的 Provider 标识")
    replayed: bool = Field(description="true = 订阅时事件已缓冲、本事件来自回放（断线重连场景）")


class GenerationStreamStatus(BaseModel):
    """status 事件：工作流真实到达某节点时发布。"""

    model_config = ConfigDict(extra="forbid")

    phase: GenerationStreamPhase = Field(description="工作流节点（四节点枚举）")
    started_at: str = Field(description="节点开始时间（ISO-8601，服务端时钟）")


class GenerationStreamDelta(BaseModel):
    """delta 事件：模型增量原文（utf-8 字符切分，不做词级对齐、不预制不加工）。"""

    model_config = ConfigDict(extra="forbid")

    seq: int = Field(ge=1, description="本 delta 的序号（与 SSE id 行一致，单调递增）")
    text: str = Field(description="增量文本原文（可能为空字符串以外的任意 utf-8 片段）")


class GenerationStreamDone(BaseModel):
    """done 事件：生成成功终态，result 与旧同步响应 data 完全同构。"""

    model_config = ConfigDict(extra="forbid")

    result: GenerationResultData = Field(description="生成成功载荷（全文 + artifact_meta 指纹）")


class GenerationStreamError(BaseModel):
    """error 事件：生成失败终态（含 GENERATION_INTERRUPTED 恢复场景）。"""

    model_config = ConfigDict(extra="forbid")

    error: ApiError = Field(description="统一错误信封（与 HTTP 错误响应同构）")
    last_seq: int = Field(ge=0, description="出错前最后一条事件的 seq（0 = 尚无事件）")


class GenerationStreamCancelled(BaseModel):
    """cancelled 事件：任务真实落 cancelled 后发布（任务终态裁决以 DB 为准）。"""

    model_config = ConfigDict(extra="forbid")

    last_seq: int = Field(ge=0, description="取消前最后一条事件的 seq（0 = 尚无事件）")


__all__ = [
    "ArtifactType",
    "GenerateTriggerData",
    "GenerationAcceptedData",
    "GenerationArtifactMeta",
    "GenerationResultData",
    "GenerationStreamCancelled",
    "GenerationStreamDelta",
    "GenerationStreamDone",
    "GenerationStreamError",
    "GenerationStreamMeta",
    "GenerationStreamPhase",
    "GenerationStreamProviderRef",
    "GenerationStreamStatus",
]
