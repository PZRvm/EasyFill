"""生成/填表分析工作流状态与运行期内核（阶段 5 步骤 8 + 阶段 6 步骤 5）。

本模块是 ``src/agent/workflows`` 的共享内核，只承载三类纯数据契约：

1. ``GenerationState`` / ``AnalysisState``：两条分支各自的 LangGraph 图状态
   （TypedDict）。提示词原文只允许以内存态存在于 ``prompt`` 字段——它随
   请求栈进入图、随请求栈销毁，任何检查点/日志/持久层都不得出现原文
   （本模块自身也没有任何输出路径）；分析分支额外声明 form_schema/目标表/
   来源映射，产物为结构化决策（AnalysisResultData）而非 Markdown 正文；
2. ``SourceFileRecord`` / ``AdaptedFile``（后者来自步骤 5 适配层）：节点间
   传递的来源文件清单与适配产物值对象；
3. ``WorkflowRunContext`` / ``AnalysisRunContext``：单次 run 的依赖闭包
   （会话工厂、Provider 注册表、文件暂存、执行上下文等）。图在每次 run 时
   按闭包组装（见 graph.py），节点工厂以本上下文为唯一依赖入口，避免模块
   间循环导入。分析分支用独立上下文携带分析输入，生成路径零改动。

节点名常量（``NODE_*``）与 ``current_node`` 字段同源定义在这里：它们是
状态机的词汇表，graph.py 的组装与检查点的 workflow_state 都引用本来源。
"""

from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, TypedDict

from src.agent.adaptation.markitdown_adapter import AdaptedFile

# 契约模型需运行期可见：AnalysisState 的 TypedDict 注解在类定义期求值
# （LangGraph 经 get_type_hints 解析状态 Schema），不能只挂 TYPE_CHECKING
from src.api.tasks.schema.analysis import (
    AnalysisResultData,
    FormSchemaData,
    SourceDeclaration,
)

if TYPE_CHECKING:
    # 仅类型标注使用：避免运行期把 API 层模块引入 agent 层的导入图
    from sqlalchemy.orm import Session, sessionmaker

    from src.agent.providers.base import LLMProvider, ProviderCapabilities
    from src.agent.providers.registry import ProviderRegistry
    from src.api.tasks.service.task_service import (
        AnalysisContext,
        GenerationContext,
        TaskFileStore,
    )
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

# 填表分析分支的固定执行序【阶段 6 步骤 5】：与生成分支共用节点 1/2/4 的
# 节点工厂与守卫，仅第三跳分叉为 analyze_direct_context（唯一模型调用节点，
# 载荷与输出 Schema 不同，见 nodes/analyze_direct_context.py）。改动即改契约。
ANALYSIS_NODE_ORDER: tuple[str, ...] = (
    NODE_VERIFY_TASK_FILES,
    NODE_ADAPT_SOURCE_FILES,
    NODE_ANALYZE_DIRECT_CONTEXT,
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


class AnalysisState(TypedDict, total=False):
    """LangGraph 填表分析工作流状态（分析分支四节点的共享黑板）【阶段 6 步骤 5】。

    与 ``GenerationState`` 同构的字段语义一致（输入区 / 产出区 / 编排区），
    差异只在两处：
    - 输入区新增分析分支专属声明：form_schema（写入白名单）、target_file_name
      （目标表在暂存中的文件名）、declared_sources（source_id ↔ file_name
      声明映射，按声明顺序）；
    - 产出区的模型产物为 ``analysis_result``（经 analysis_validation 校验器
      复核后的 ``AnalysisResultData`` 结构化决策，非 Markdown 正文）。

    安全规则：prompt 原文、目标表与来源的适配正文只存在于本内存态与
    Provider 请求栈；检查点序列化出口只有 graph.py 的分析检查点构造器，
    其白名单不含上述字段（决策快照只经校验器产物字段承载）。
    """

    task_id: str
    analysis_version: int
    # 提示词原文（填表选填，空串表示未携带）：仅请求栈内存，禁入日志/检查点
    prompt: str
    provider_binding: dict[str, str]
    request_id: str
    # Form Schema 写入白名单（客户端构建、受理层复核后的快照）
    form_schema: FormSchemaData
    # 目标表文件名（暂存中的唯一匹配，受理层已保证恰一份）
    target_file_name: str
    # 来源声明映射（按声明顺序；source_id 任务内唯一）
    declared_sources: tuple[SourceDeclaration, ...]
    # 来源文件清单（原始字节视图；节点 1 产出，目标表与来源混在同一整批）
    source_files: list[SourceFileRecord]
    # 适配产物（节点 2 产出；目标表与来源混在一起，由 analyze 节点按名分派）
    adapted_files: list[AdaptedFile]
    # 模型产物（analyze 节点产出：经校验器复核的决策载荷）
    analysis_result: AnalysisResultData | None
    # 失败摘要（脱敏；异常路径由 runner 组装）
    error: dict[str, Any] | None
    # 当前节点名（节点执行前由守卫包装器登记）
    current_node: str


@dataclass
class AnalysisRunContext:
    """单次填表分析 run 的依赖闭包：分析图节点工厂的唯一依赖入口。

    【阶段 6 步骤 5 裁决】刻意以独立 dataclass 镜像 ``WorkflowRunContext``
    的通用字段（context / declared_files / session_factory / registry /
    file_store / tasks / checkpoints / provider / capabilities / current_node /
    captured / event_sink），而非在生成上下文上加可选字段——生成路径零改动
    （既有生成工作流测试是门禁），分析分支的新增输入（form_schema /
    target_file_name / declared_sources）经 ``context``（AnalysisContext）
    携带，并以只读属性提供快捷引用。节点 1/2 的工厂只消费通用字段，因此
    可被分析图直接复用；守卫包装器（graph.py）按共同属性的结构化类型泛化。
    """

    context: "AnalysisContext"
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
    # 事件出口回调（默认 None：SSE 执行段属步骤 8，届时经 AnalysisContext
    # 扩展或执行段注入；本步骤分析节点不消费 sink——填表流禁发 delta）
    event_sink: Callable[[str, dict[str, Any]], None] | None = None

    @property
    def form_schema(self) -> FormSchemaData:
        """快捷引用：Form Schema 写入白名单（等价 ``self.context.form_schema``）。"""
        return self.context.form_schema

    @property
    def declared_sources(self) -> tuple[SourceDeclaration, ...]:
        """快捷引用：来源声明（按声明顺序，等价 ``self.context.declared_sources``）。"""
        return self.context.declared_sources

    @property
    def target_file_name(self) -> str:
        """快捷引用：目标表文件名（等价 ``self.context.target_file_name``）。"""
        return self.context.target_file_name
