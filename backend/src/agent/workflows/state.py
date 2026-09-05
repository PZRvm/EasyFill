"""生成工作流状态与运行期内核（阶段 5 步骤 8，backend-structure §5 生成分支）。

本模块是 ``src/agent/workflows`` 的共享内核，只承载三类纯数据契约：

1. ``GenerationState``：LangGraph 图状态（TypedDict）。提示词原文只允许以
   内存态存在于 ``prompt`` 字段——它随请求栈进入图、随请求栈销毁，任何
   检查点/日志/持久层都不得出现原文（本模块自身也没有任何输出路径）；
2. ``SourceFileRecord`` / ``AdaptedFile``（后者来自步骤 5 适配层）：节点间
   传递的来源文件清单与适配产物值对象；
3. ``WorkflowRunContext``：单次 run 的依赖闭包（会话工厂、Provider 注册表、
   文件暂存、执行上下文等）。图在每次 run 时按闭包组装（见 graph.py），
   节点工厂以本上下文为唯一依赖入口，避免模块间循环导入。

节点名常量（``NODE_*``）与 ``current_node`` 字段同源定义在这里：它们是
状态机的词汇表，graph.py 的组装与检查点的 workflow_state 都引用本来源。
"""

from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, TypedDict

from src.agent.adaptation.markitdown_adapter import AdaptedFile

if TYPE_CHECKING:
    # 仅类型标注使用：避免运行期把 API 层模块引入 agent 层的导入图
    from sqlalchemy.orm import Session, sessionmaker

    from src.agent.providers.base import LLMProvider, ProviderCapabilities
    from src.agent.providers.registry import ProviderRegistry
    from src.api.tasks.service.task_service import GenerationContext, TaskFileStore
    from src.persistence.repositories import (
        RemoteTaskRepository,
        WorkflowCheckpointRepository,
    )

# ---- 图节点名（顺序即骨架 §5 生成分支的执行序） --------------------------------

# 节点 1：文件集合与 Provider 能力校验（含 Binding 解析）
NODE_VERIFY_TASK_FILES = "verify_task_files"
# 节点 2：逐文件 MarkItDown 适配，任一失败整批失败
NODE_ADAPT_SOURCE_FILES = "adapt_source_files"
# 节点 3：唯一模型调用节点（LLMProvider.structured_generate）
NODE_GENERATE_OUTPUT = "generate_output"
# 节点 3'：填表分析分支的唯一模型调用节点【阶段 6】：与生成分支共用节点 1/2/4，
# 仅模型调用节点分叉（载荷与输出 Schema 不同，见 nodes/analyze_direct_context.py）
NODE_ANALYZE_DIRECT_CONTEXT = "analyze_direct_context"
# 节点 4：产物校验（非空/长度/元数据一致性）
NODE_VALIDATE_MODEL_OUTPUT = "validate_model_output"

# 生成分支的固定执行序（graph.py 按此拉顺序边；改动即改契约）。
# 容量精算节点已按产品决策移除（2026-09：1M 上下文模型下容量门禁不再有意义，
# 图片类材料也无法做容量估算），生成直接从适配进入模型调用。
GENERATION_NODE_ORDER: tuple[str, ...] = (
    NODE_VERIFY_TASK_FILES,
    NODE_ADAPT_SOURCE_FILES,
    NODE_GENERATE_OUTPUT,
    NODE_VALIDATE_MODEL_OUTPUT,
)


@dataclass(frozen=True)
class SourceFileRecord:
    """来源文件清单条目：verify_task_files 节点从任务暂存读出的原始视图。

    content_hash 绑定原始来源字节流（与适配层同口径），供节点间一致性
    校验与检查点摘要使用；content 字节只在内存态流转，不进入任何持久层。
    """

    file_name: str
    mime_type: str
    content: bytes
    content_hash: str
    size_bytes: int


class GenerationState(TypedDict, total=False):
    """LangGraph 生成工作流状态（生成分支四节点的共享黑板）。

    字段语义与生命周期：
    - 输入区（runner 在 run 入口写入）：task_id / analysis_version / prompt /
      provider_binding / request_id；
    - 节点产出区（各节点返回增量，LangGraph 默认整体覆盖合并）：
      source_files（节点 1）、adapted_files（节点 2）、markdown（节点 3）、
      artifact_meta（节点 4）；
    - 编排区：current_node 由每个节点的守卫包装器写入（节点执行前登记，
      异常时即为失败定位节点）；error 为失败摘要（code/details 脱敏载荷，
      由 runner 在异常路径组装进检查点，成功路径保持 None）。

    安全规则：prompt 与 markdown 正文只存在于本内存态；序列化出口只有
    graph.py 的检查点构造器，且其白名单不含这两个字段。
    """

    task_id: str
    analysis_version: int
    # 提示词原文：仅请求栈内存，禁止进入日志/检查点/任何持久层
    prompt: str
    provider_binding: dict[str, str]
    request_id: str
    # 来源文件清单（原始字节视图；节点 1 产出）
    source_files: list[SourceFileRecord]
    # 适配产物（节点 2 产出）
    adapted_files: list[AdaptedFile]
    # 模型产物（节点 3 产出正文；节点 4 产出元数据）
    markdown: str
    artifact_meta: dict[str, Any] | None
    # 失败摘要（脱敏；异常路径由 runner 组装）
    error: dict[str, Any] | None
    # 当前节点名（节点执行前由守卫包装器登记）
    current_node: str


@dataclass
class WorkflowRunContext:
    """单次生成 run 的依赖闭包：图节点工厂的唯一依赖入口。

    - 会话工厂与仓储：协作取消检查（读 remote_task.status）与检查点落库；
    - registry：按任务 Binding 解析 Provider（节点 1），实例缓存到本上下文
      供后续节点消费（provider / capabilities 由节点 1 填充，初值为 None）；
    - file_store：任务文件暂存（与服务层共享同一进程级实例）；
    - declared_files：GenerationRunner 协议传入的适配产物声明——工作流从
      暂存重新适配出权威产物后与其做一致性守卫（文件集合与内容指纹不变，
      骨架 §5"重试时文件集合、Hash 保持不变"约束的落地检查位）；
    - current_node / captured：编排追踪。current_node 在每个节点执行前登记
      （异常时的失败定位）；captured 汇总各节点返回的非敏感增量（供异常
      路径构造检查点摘要；prompt 永不进入 captured）；
    - event_sink【SSE 流式改造批次步骤 4】：可选的事件出口——非 None 时
      节点守卫在真实到达节点前发布 status 事件、generate_output 改走流式
      方法逐 delta 转发（见 nodes/generate_output.py）。安全口径：delta
      原文与 prompt / markdown / adapted_files 同列，只允许经 sink 出栈，
      禁止进入 captured / 检查点摘要（摘要只记字数等元信息）；sink 为 None
      时全部节点保持既有非流式行为（默认注入即无消费方，产物逐字节不变）。
    """

    context: "GenerationContext"
    declared_files: tuple[AdaptedFile, ...]
    session_factory: "sessionmaker[Session]"
    registry: "ProviderRegistry"
    file_store: "TaskFileStore"
    tasks: "RemoteTaskRepository"
    checkpoints: "WorkflowCheckpointRepository"
    provider: "LLMProvider | None" = None
    capabilities: "ProviderCapabilities | None" = None
    current_node: str = ""
    captured: dict[str, Any] = field(default_factory=dict)
    # 事件出口回调（event 名 + data 载荷）：由执行服务把任务总线适配注入，
    # 出口异常由调用侧捕获告警（坏 sink 不毁任务）；None = 无事件消费方
    event_sink: Callable[[str, dict[str, Any]], None] | None = None
