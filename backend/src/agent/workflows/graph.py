"""工作流编排：StateGraph 组装、LangGraph 执行器与检查点落库（生成 + 填表分析）。

生成分支（阶段 5 步骤 8 的核心模块，backend-structure §5 生成分支语义）：

- ``build_generation_graph``：按冻结执行序组装四节点顺序图（LangGraph 仅用
  StateGraph + 顺序边，无子图/并行分支/条件路由）；
- ``LangGraphGenerationRunner``：满足 task_service.GenerationRunner 协议的
  执行器——每次 run 以运行期闭包组装图、协作取消检查、终态检查点落库，
  经 ``app.config["TASKS_GENERATION_RUNNER"]`` 注入替换默认 Mock 执行器；
- 协作取消：每个节点执行前读 ``remote_task.status``，已取消则中止——中止
  信号刻意用 ``GenerationCancelledError(HTTPException)`` 而非 EasyFillError：
  冻结的服务层会把 EasyFillError 流转为 failed，覆盖用户可见的 cancelled
  终态；HTTPException 穿透服务层由 app.py 统一转 409 信封，任务保持
  cancelled。中止时完成清理登记：Provider 取消面登记 request_id（Mock 无
  临时文件登记行，空集语义），并落 cancelled 检查点；
- 检查点：每个（任务，分析版本）run 到达终态（completed/failed/cancelled）
  时保存一行 ``workflow_checkpoint``，version 按既有最大序号递增。JSON 列
  只存恢复必需字段：Binding 快照 + 脱敏请求摘要（request_id/节点/文件数/
  输入 token/产物指纹）；**不含提示词原文、不含 Markdown 正文**（负向断言
  由集成测试守卫）；
- 事件出口【SSE 流式改造批次步骤 4】：``WorkflowRunContext.event_sink``
  非 None 时，守卫包装器在节点真实进入（取消检查通过）后发布四节点 status
  事件，``generate_output`` 改走流式方法逐 delta 转发；delta 原文与
  prompt/markdown/adapted_files 同列禁入检查点摘要（captured 只记字数）。
  sink 为 None 时全部行为与非流式现状一致。

填表分析分支【阶段 6 步骤 5】：``build_analysis_graph`` 与
``LangGraphAnalysisRunner``（AnalysisRunner 协议实现，步骤 8 经
``TASKS_ANALYSIS_RUNNER`` 注入接线）——共用节点 1/2/4 的工厂与守卫、仅模型
调用节点分叉为 analyze_direct_context（见 nodes/analyze_direct_context.py）。
终态检查点：成功 → ``workflow_state="analyzed"`` 且 ``field_decisions_json``
写入校验器产出的决策快照（**只存 fields 列表**，信封字段由恢复通道——步骤 9
的 GET analysis_result——按 task_id/analysis_version 补齐；该列的首个写入方）；
failed/cancelled 检查点口径与生成一致（failed@<node> / cancelled@<node>，
摘要只记 error_code/异常类型）。快照白名单：允许 proposed_value/候选值与
来源引用（恢复必需），**不允许提示词原文与来源正文**。

守卫泛化【阶段 6 步骤 5 选案】：``_raise_if_cancelled`` /
``_publish_node_status`` / ``_wrap_with_cancel_guard`` / ``_failed_state``
的 ctx 参数放宽为 ``WorkflowRunContext | AnalysisRunContext``——两个上下文
的守卫消费面字段（tasks/context.task_id/event_sink/current_node/captured）
完全同名同型，泛化只是类型标注放宽，生成路径运行时行为零变化（既有生成
工作流测试是门禁）；不采用"复制一份分析专用守卫"备选方案（无收益地翻倍
维护面）。

依赖方向：本模块只读复用冻结契约方（task_service 的协议类型与公共常量、
adaptation、providers、persistence 仓储），不反向修改（capacity_service 已移除）。
"""

import logging
import threading
from collections.abc import Callable, Mapping, Sequence
from typing import Any

from langgraph.graph import END, START, StateGraph
from sqlalchemy.orm import Session, sessionmaker
from werkzeug.exceptions import HTTPException

from src.agent.adaptation.markitdown_adapter import AdaptedFile
from src.agent.providers.base import LLMProvider
from src.agent.providers.registry import ProviderRegistry
from src.agent.workflows.nodes.adapt_source_files import build_adapt_source_files_node
from src.agent.workflows.nodes.analyze_direct_context import (
    build_analyze_direct_context_node,
    build_validate_analysis_output_node,
)
from src.agent.workflows.nodes.generate_output import build_generate_output_node
from src.agent.workflows.nodes.validate_model_output import build_validate_model_output_node
from src.agent.workflows.nodes.verify_task_files import build_verify_task_files_node
from src.agent.workflows.state import (
    ANALYSIS_NODE_ORDER,
    GENERATION_NODE_ORDER,
    NODE_ADAPT_SOURCE_FILES,
    NODE_ANALYZE_DIRECT_CONTEXT,
    NODE_GENERATE_OUTPUT,
    NODE_VALIDATE_MODEL_OUTPUT,
    NODE_VERIFY_TASK_FILES,
    AnalysisRunContext,
    AnalysisState,
    GenerationState,
    WorkflowRunContext,
)
from src.api.tasks.schema.analysis import AnalysisResultData
from src.api.tasks.schema.generation import GenerationArtifactMeta
from src.api.tasks.service.task_service import (
    STATUS_CANCELLED,
    AnalysisContext,
    AnalysisOutput,
    GenerationContext,
    GenerationOutput,
    get_task_file_store,
)
from src.config import BaseConfig, DevConfig
from src.errors import CODE_PROVIDER_INVALID_OUTPUT, EasyFillError
from src.persistence.db import create_database_engine, create_session_factory
from src.persistence.models import beijing_now
from src.persistence.repositories import (
    RemoteTaskRepository,
    WorkflowCheckpointRepository,
)

_logger = logging.getLogger(__name__)

# 终态检查点的 workflow_state 标记（≤40 字符，列宽约束）
CHECKPOINT_COMPLETED = "completed"
CHECKPOINT_ANALYZED = "analyzed"
_CHECKPOINT_FAILED_PREFIX = "failed@"
_CHECKPOINT_CANCELLED_PREFIX = "cancelled@"

# 守卫包装器可接受的运行上下文【阶段 6 步骤 5 泛化选案】：两个上下文的
# 守卫消费面字段完全同名同型（结构化类型兼容），Union 标注即可复用同一份
# 取消检查 / status 发布 / captured 汇总逻辑，生成路径行为零变化
_RunContext = WorkflowRunContext | AnalysisRunContext

# 节点名 → status 事件 phase（SSE 流式改造批次步骤 4）：与冻结契约
# GenerationStreamPhase 的枚举一一对应；映射表之外的名字不发布——
# 不伪造节点事实（进度不撒谎），总线侧按冻结模型 fail-fast 复核载荷。
# 【阶段 6】表覆盖生成与填表两分支的全部节点（两分支共用节点 1/2/4，
# 模型调用节点分叉：generate_output 仅生成流、analyze_output 仅填表流）。
_NODE_STATUS_PHASES: dict[str, str] = {
    NODE_VERIFY_TASK_FILES: "verify_files",
    NODE_ADAPT_SOURCE_FILES: "adapt_inputs",
    NODE_GENERATE_OUTPUT: "generate_output",
    NODE_ANALYZE_DIRECT_CONTEXT: "analyze_output",
    NODE_VALIDATE_MODEL_OUTPUT: "validate",
}


class GenerationCancelledError(HTTPException):
    """协作取消中止信号：任务在生成过程中被取消端点置为 cancelled。

    刻意继承 HTTPException 而非 EasyFillError：冻结的 task_service 只捕获
    EasyFillError 并把任务流转为 failed——那会覆盖用户已确认的 cancelled
    终态。HTTPException 穿透服务层，由 app.py 的统一错误处理器转为 409
    信封（通用 4xx 映射），任务状态保持 cancelled 不被改写。
    """

    code = 409
    description = "任务已取消，生成流程已中止"


def _raise_if_cancelled(ctx: _RunContext) -> None:
    """协作取消检查：remote_task 已是 cancelled 终态则中止工作流。

    只判 cancelled 一个值：其他非预期状态（理论不可达）交由各节点自身
    校验与服务层状态机处理，这里不扩大中止语义。
    """
    task = ctx.tasks.find_by_id(ctx.context.task_id)
    if task is not None and task.status == STATUS_CANCELLED:
        raise GenerationCancelledError()


def _publish_node_status(ctx: _RunContext, name: str) -> None:
    """节点真实进入时发布 status 事件（SSE 步骤 4 的事件出口钩子）。

    - 只在守卫包装器确认节点即将执行（取消检查已通过）后调用——取消中止
      的节点不发布（节点并未真实到达，进度不撒谎）；
    - started_at 取服务端时钟 ISO-8601（全库统一的 CST naive 口径）；
    - 出口异常只记告警不阻断（与 delta 出口同一红线：坏 sink 不能毁掉任务）。
    """
    sink = ctx.event_sink
    phase = _NODE_STATUS_PHASES.get(name)
    if sink is None or phase is None:
        return
    try:
        sink("status", {"phase": phase, "started_at": beijing_now().isoformat()})
    except Exception:
        _logger.warning("生成 status 事件出口异常，已跳过：node=%s", name)


def _wrap_with_cancel_guard(
    ctx: _RunContext, name: str, node_fn: Callable[[dict[str, Any]], dict[str, Any]]
) -> Callable[[dict[str, Any]], dict[str, Any]]:
    """节点守卫包装器：执行前登记当前节点名并做协作取消检查。

    - 先登记 ``current_node`` 再执行节点逻辑：节点内抛错时该值即失败定位
      （检查点 workflow_state 的 failed@<node> 来源）；
    - 取消检查通过后、节点函数调用前发布 status 事件（真实到达才发布）；
    - 节点返回增量合并 ``current_node`` 后写回图状态；
    - ``captured`` 汇总各节点增量供异常路径构造检查点摘要——显式排除
      prompt 与 markdown 正文（只进内存态，不进任何汇总/持久化路径），
      以及 adapted_files（含嵌入图片字节，与提示词原文同一安全口径）与
      analysis_result（决策快照只经 runner 的白名单检查点构造器落库，
      【阶段 6】分析分支与生成分支共用本排除表，生成节点从不产出该键）。
    """

    def wrapped(state: dict[str, Any]) -> dict[str, Any]:
        ctx.current_node = name
        _raise_if_cancelled(ctx)
        _publish_node_status(ctx, name)
        updates = node_fn(state) or {}
        for key, value in updates.items():
            if key in ("prompt", "markdown", "adapted_files", "analysis_result"):
                # adapted_files 含嵌入图片字节【2026-09 多模态批次】：与提示词
                # 原文同一安全口径，禁入 captured（检查点摘要的潜在来源）；
                # 摘要只需 file_count，由 source_files（仅元数据）承载
                continue
            ctx.captured[key] = value
        return {**updates, "current_node": name}

    return wrapped


def build_generation_graph(ctx: WorkflowRunContext):
    """按冻结执行序组装生成分支四节点顺序图（每次 run 以闭包构建）。

    只使用 StateGraph + 顺序边：节点间无条件路由、无并行、无子图；取消
    协作经守卫包装器实现，而非 LangGraph 中断点。容量精算节点已按产品
    决策移除（2026-09），适配完成后直接进入模型调用。
    """
    node_builders = {
        NODE_VERIFY_TASK_FILES: build_verify_task_files_node,
        NODE_ADAPT_SOURCE_FILES: build_adapt_source_files_node,
        NODE_GENERATE_OUTPUT: build_generate_output_node,
        NODE_VALIDATE_MODEL_OUTPUT: build_validate_model_output_node,
    }
    builder = StateGraph(GenerationState)
    for name in GENERATION_NODE_ORDER:
        builder.add_node(name, _wrap_with_cancel_guard(ctx, name, node_builders[name](ctx)))
    builder.add_edge(START, NODE_VERIFY_TASK_FILES)
    # 相邻节点两两拉顺序边：成对 zip 第二参刻意少一位（strict=False 表意明确）
    for source, target in zip(GENERATION_NODE_ORDER, GENERATION_NODE_ORDER[1:], strict=False):
        builder.add_edge(source, target)
    builder.add_edge(GENERATION_NODE_ORDER[-1], END)
    return builder.compile()


def build_analysis_graph(ctx: AnalysisRunContext):
    """按冻结执行序组装填表分析分支四节点顺序图【阶段 6 步骤 5】。

    与生成图同构（StateGraph + 顺序边 + 守卫包装器协作取消）；节点 1/2/4
    的工厂直接复用（实现只依赖 ctx 的通用字段，无生成专属耦合），仅两处
    分叉：第三跳为 analyze_direct_context（唯一模型调用，分析语义载荷），
    第四跳用分析版校验工厂（生成版断言 Markdown，不适用决策载荷——见
    nodes/analyze_direct_context.build_validate_analysis_output_node）。
    """
    node_builders = {
        NODE_VERIFY_TASK_FILES: build_verify_task_files_node,
        NODE_ADAPT_SOURCE_FILES: build_adapt_source_files_node,
        NODE_ANALYZE_DIRECT_CONTEXT: build_analyze_direct_context_node,
        NODE_VALIDATE_MODEL_OUTPUT: build_validate_analysis_output_node,
    }
    builder = StateGraph(AnalysisState)
    for name in ANALYSIS_NODE_ORDER:
        builder.add_node(name, _wrap_with_cancel_guard(ctx, name, node_builders[name](ctx)))
    builder.add_edge(START, NODE_VERIFY_TASK_FILES)
    # 相邻节点两两拉顺序边：成对 zip 第二参刻意少一位（strict=False 表意明确）
    for source, target in zip(ANALYSIS_NODE_ORDER, ANALYSIS_NODE_ORDER[1:], strict=False):
        builder.add_edge(source, target)
    builder.add_edge(ANALYSIS_NODE_ORDER[-1], END)
    return builder.compile()


def build_initial_state(context: GenerationContext) -> GenerationState:
    """构造 run 入口初始状态：输入区就位，产出区置空值占位。"""
    return GenerationState(
        task_id=context.task_id,
        analysis_version=context.analysis_version,
        prompt=context.prompt,
        provider_binding=dict(context.provider_binding),
        request_id=context.request_id,
        source_files=[],
        adapted_files=[],
        markdown="",
        artifact_meta=None,
        error=None,
        current_node="",
    )


def build_initial_analysis_state(context: AnalysisContext) -> AnalysisState:
    """构造分析 run 入口初始状态：输入区（含分析声明）就位，产出区置空占位。"""
    return AnalysisState(
        task_id=context.task_id,
        analysis_version=context.analysis_version,
        prompt=context.prompt,
        provider_binding=dict(context.provider_binding),
        request_id=context.request_id,
        form_schema=context.form_schema,
        target_file_name=context.target_file_name,
        declared_sources=context.declared_sources,
        source_files=[],
        adapted_files=[],
        analysis_result=None,
        error=None,
        current_node="",
    )


class LangGraphGenerationRunner:
    """LangGraph 生成工作流执行器（GenerationRunner 协议实现，步骤 8 注入）。

    生命周期与线程模型：
    - 会话工厂 / Provider 注册表在首次 run 时惰性创建（进程级单例缓存，
      双检锁保护）——create_app 仅暂存配置，不在应用工厂期建立任何连接；
    - 文件暂存按 run 解析进程级共享实例（与服务层同源，支持测试重定向）；
    - 图按 run 以闭包组装：run 之间零共享可变状态，天然线程安全。

    失败语义（与协议一致）：节点抛 EasyFillError → 落 failed 检查点后原样
    透传，由服务层把任务转 failed 并登记 error_code。
    """

    def __init__(
        self,
        *,
        database_url: str,
        config: BaseConfig | None = None,
        providers: Mapping[str, LLMProvider] | None = None,
        file_store: Any | None = None,
    ) -> None:
        """providers / file_store 为测试注入缝：默认经配置构建、按进程解析。"""
        self._database_url = database_url
        self._config = config
        self._providers = providers
        self._file_store = file_store
        self._init_lock = threading.Lock()
        self._session_factory: sessionmaker[Session] | None = None
        self._registry: ProviderRegistry | None = None
        self._engine = None

    # ---- GenerationRunner 协议实现 ------------------------------------------

    def run(
        self, context: GenerationContext, adapted_files: Sequence[AdaptedFile]
    ) -> GenerationOutput:
        """执行生成分支工作流：五节点顺序推进，终态落检查点。"""
        session_factory = self._ensure_infrastructure()
        assert self._registry is not None, "基础设施初始化后注册表必须就位"
        ctx = WorkflowRunContext(
            context=context,
            declared_files=tuple(adapted_files),
            session_factory=session_factory,
            registry=self._registry,
            file_store=self._file_store if self._file_store is not None else get_task_file_store(),
            tasks=RemoteTaskRepository(session_factory),
            checkpoints=WorkflowCheckpointRepository(session_factory),
            # 事件出口随请求上下文透传（默认 None：无消费方，全节点非流式）
            event_sink=context.event_sink,
        )
        graph = build_generation_graph(ctx)
        try:
            final_state = graph.invoke(build_initial_state(context))
        except GenerationCancelledError:
            # 协作取消：完成 Provider 取消登记后落 cancelled 检查点并穿透
            # （HTTPException 语义见类 docstring：任务保持 cancelled 终态）
            self._register_cancellation(ctx)
            raise
        except EasyFillError as error:
            self._save_terminal_checkpoint(ctx, _failed_state(ctx), error_code=error.code)
            raise
        except Exception as error:
            # 未归一异常（Provider 契约之外的缺陷）：同样落 failed 检查点
            # （摘要只记异常类型名），随后原样抛出交由全局 500 兜底
            self._save_terminal_checkpoint(
                ctx, _failed_state(ctx), exception_type=type(error).__name__
            )
            raise

        self._save_terminal_checkpoint(ctx, CHECKPOINT_COMPLETED)
        return GenerationOutput(
            markdown=final_state["markdown"],
            artifact_meta=GenerationArtifactMeta.model_validate(final_state["artifact_meta"]),
        )

    def close(self) -> None:
        """释放惰性创建的数据库 engine（测试隔离用；幂等）。"""
        with self._init_lock:
            if self._engine is not None:
                self._engine.dispose()
                self._engine = None
                self._session_factory = None

    # ---- 内部工具 -----------------------------------------------------------

    def _ensure_infrastructure(self) -> sessionmaker[Session]:
        """惰性初始化会话工厂与 Provider 注册表（双检锁，进程内只建一次）。"""
        if self._session_factory is not None:
            return self._session_factory
        with self._init_lock:
            if self._session_factory is None:
                self._engine = create_database_engine(self._database_url)
                self._session_factory = create_session_factory(self._engine)
                self._registry = ProviderRegistry(
                    self._session_factory,
                    config=self._config if self._config is not None else DevConfig(),
                    providers=self._providers,
                )
        assert self._session_factory is not None
        return self._session_factory

    def _register_cancellation(self, ctx: WorkflowRunContext) -> None:
        """协作取消的清理登记：Provider 取消面登记 + cancelled 检查点。

        - Provider 已解析（节点 1 之后取消）→ 把 request_id 登记到 Provider
          取消面（Mock 记录集合；真实 Provider 发出取消请求）。取消面异常
          只记警告不阻断——取消终态本身已由取消端点保证；
        - Mock 无临时文件登记行（登记空集语义），无额外清理路径；
        - 检查点记录中止节点（cancelled@<node>），供恢复/审计定位。
        """
        if ctx.provider is not None:
            try:
                ctx.provider.cancel(ctx.context.request_id)
            except Exception as error:  # noqa: BLE001 —— 取消登记失败不阻断取消语义
                _logger.warning(
                    "Provider 取消登记失败（%s）：%s", type(error).__name__, ctx.context.task_id
                )
        self._save_terminal_checkpoint(ctx, f"{_CHECKPOINT_CANCELLED_PREFIX}{ctx.current_node}")

    def _save_terminal_checkpoint(
        self,
        ctx: WorkflowRunContext,
        workflow_state: str,
        *,
        error_code: str | None = None,
        exception_type: str | None = None,
    ) -> None:
        """保存终态检查点：version 按同（任务，分析版本）既有最大序号递增。

        JSON 列白名单（负向保证：不含提示词原文、不含 Markdown 正文、
        不含来源文件名与适配正文）：
        - provider_binding_json：Binding 四元组快照（恢复时一致性校验依据）；
        - request_summary_json：request_id / 中止节点 / 文件数 / 输入 token /
          产物指纹与字符数 / 错误码（或异常类型名）——全部脱敏可恢复字段。
        """
        existing = ctx.checkpoints.list_by_task_version(
            ctx.context.task_id, ctx.context.analysis_version
        )
        next_version = max((row.version for row in existing), default=0) + 1
        ctx.checkpoints.save(
            remote_task_id=ctx.context.task_id,
            analysis_version=ctx.context.analysis_version,
            version=next_version,
            workflow_state=workflow_state,
            provider_binding_json=dict(ctx.context.provider_binding),
            request_summary_json=_request_summary(
                ctx, error_code=error_code, exception_type=exception_type
            ),
        )


def _failed_state(ctx: _RunContext) -> str:
    """构造失败检查点的 workflow_state：failed@<失败节点>（守卫已登记节点名）。"""
    return f"{_CHECKPOINT_FAILED_PREFIX}{ctx.current_node}"


def _request_summary(
    ctx: WorkflowRunContext, *, error_code: str | None, exception_type: str | None
) -> dict[str, Any]:
    """由运行上下文汇总脱敏请求摘要：只取白名单字段，None 值丢弃。

    数据来源是守卫包装器的 captured（prompt 与 markdown 正文已在写入
    captured 时被显式排除），这里再做一次白名单提取——双层防线。
    """
    artifact = ctx.captured.get("artifact_meta") or {}
    source_files = ctx.captured.get("source_files") or ()
    summary: dict[str, Any] = {
        "request_id": ctx.context.request_id,
        "node": ctx.current_node,
        "file_count": len(source_files),
        "artifact_content_hash": artifact.get("content_hash"),
        "artifact_character_count": artifact.get("character_count"),
        "error_code": error_code,
    }
    if exception_type is not None:
        summary["exception_type"] = exception_type
    return {key: value for key, value in summary.items() if value is not None}


def build_langgraph_generation_runner(config: BaseConfig) -> LangGraphGenerationRunner:
    """应用工厂入口：按应用配置构造 LangGraph 执行器（惰性连接，无启动副作用）。"""
    return LangGraphGenerationRunner(database_url=config.DATABASE_URL, config=config)


# ============================================================================
# 填表分析分支【阶段 6 步骤 5】：build_analysis_graph 见上；以下为执行器与
# 分析版检查点构造器（LangGraphAnalysisRunner 满足 task_service.AnalysisRunner
# 协议，步骤 8 经 app.config["TASKS_ANALYSIS_RUNNER"] 注入接线）
# ============================================================================


class LangGraphAnalysisRunner:
    """LangGraph 填表分析工作流执行器（AnalysisRunner 协议实现）。

    生命周期与线程模型（镜像 LangGraphGenerationRunner）：
    - 会话工厂 / Provider 注册表 / 仓储在首次 run 时惰性创建（进程级单例
      缓存，双检锁保护）——create_app 仅暂存配置，不在应用工厂期建立任何
      连接；
    - 文件暂存按 run 解析进程级共享实例（与服务层同源，支持测试重定向）；
    - 图按 run 以闭包组装：run 之间零共享可变状态，天然线程安全。

    失败语义（与协议一致）：节点抛 EasyFillError → 落 failed 检查点后原样
    透传；协作取消（GenerationCancelledError）→ Provider 取消面登记 +
    cancelled 检查点后穿透（复用生成侧同一异常类与语义）；未归一异常 →
    failed 检查点（摘要只记异常类型名）后原样抛出。

    成功终态：``workflow_state="analyzed"`` 检查点携带 ``field_decisions_json``
    决策快照（校验器产物的 fields 列表——恢复必需的结构化结果，允许
    proposed_value/候选值与来源引用，不含提示词原文与来源正文）。
    """

    def __init__(
        self,
        *,
        database_url: str,
        config: BaseConfig | None = None,
        providers: Mapping[str, LLMProvider] | None = None,
        file_store: Any | None = None,
        registry: Any | None = None,
        tasks: Any | None = None,
        checkpoints: Any | None = None,
    ) -> None:
        """providers / file_store / registry / tasks / checkpoints 为测试注入缝。

        默认经配置与数据库 URL 惰性构建（生产路径，与生成执行器同构）；
        registry + tasks + checkpoints 三件齐备注入时跳过数据库基建——
        tests/unit 的分析工作流单测以 fake 仓储/注册表替身驱动全链路，
        不依赖 MySQL（本步骤验收的 fake 夹具口径）。
        """
        self._database_url = database_url
        self._config = config
        self._providers = providers
        self._file_store = file_store
        self._registry = registry
        self._tasks = tasks
        self._checkpoints = checkpoints
        self._init_lock = threading.Lock()
        self._session_factory: sessionmaker[Session] | None = None
        self._engine = None

    # ---- AnalysisRunner 协议实现 ------------------------------------------

    def run(self, context: AnalysisContext, adapted_files: Sequence[AdaptedFile]) -> AnalysisOutput:
        """执行填表分析工作流：四节点顺序推进，终态落检查点。"""
        session_factory = self._ensure_infrastructure()
        assert self._registry is not None, "基础设施初始化后注册表必须就位"
        assert self._tasks is not None and self._checkpoints is not None
        ctx = AnalysisRunContext(
            context=context,
            declared_files=tuple(adapted_files),
            session_factory=session_factory,
            registry=self._registry,
            file_store=self._file_store if self._file_store is not None else get_task_file_store(),
            tasks=self._tasks,
            checkpoints=self._checkpoints,
            # 事件出口随请求上下文透传：AnalysisContext 当前无 event_sink 字段
            # （SSE 执行段属步骤 8，届时扩展上下文），getattr 前向兼容零改动接线
            event_sink=getattr(context, "event_sink", None),
        )
        graph = build_analysis_graph(ctx)
        try:
            final_state = graph.invoke(build_initial_analysis_state(context))
        except GenerationCancelledError:
            # 协作取消：完成 Provider 取消登记后落 cancelled 检查点并穿透
            # （复用生成侧同一异常类：任务保持 cancelled 终态不被 failed 覆盖）
            self._register_cancellation(ctx)
            raise
        except EasyFillError as error:
            self._save_terminal_checkpoint(ctx, _failed_state(ctx), error_code=error.code)
            raise
        except Exception as error:
            # 未归一异常（Provider 契约之外的缺陷）：同样落 failed 检查点
            # （摘要只记异常类型名），随后原样抛出交由全局 500 兜底
            self._save_terminal_checkpoint(
                ctx, _failed_state(ctx), exception_type=type(error).__name__
            )
            raise

        # 分析产物就位（validate 节点已复核非空；到达此处仍缺失属编排缺陷）
        result = final_state["analysis_result"]
        if not isinstance(result, AnalysisResultData):
            self._save_terminal_checkpoint(
                ctx, _failed_state(ctx), exception_type="AnalysisResultMissing"
            )
            raise EasyFillError(
                CODE_PROVIDER_INVALID_OUTPUT,
                "模型输出未通过校验，可重试",
                status_code=502,
                retryable=True,
                details={"node": ctx.current_node, "reason": "analysis_result_missing"},
            )
        # 成功终态：analyzed 检查点携带决策快照（field_decisions_json 首个写入方）
        self._save_terminal_checkpoint(ctx, CHECKPOINT_ANALYZED, field_decisions=result)
        return AnalysisOutput(result=result)

    def close(self) -> None:
        """释放惰性创建的数据库 engine（测试隔离用；幂等）。"""
        with self._init_lock:
            if self._engine is not None:
                self._engine.dispose()
                self._engine = None
                self._session_factory = None

    # ---- 内部工具 -----------------------------------------------------------

    def _ensure_infrastructure(self) -> sessionmaker[Session]:
        """惰性初始化会话工厂、注册表与仓储（双检锁，进程内只建一次）。

        测试注入缝：registry/tasks/checkpoints 三件齐备注入时以哑会话工厂
        就位（分析图的节点与守卫均不消费 session_factory），跳过数据库
        engine 构建——单测全链路无 MySQL 依赖。
        """
        if self._session_factory is not None:
            return self._session_factory
        if self._registry is not None and self._tasks is not None and self._checkpoints is not None:
            self._session_factory = object()  # type: ignore[assignment]
            return self._session_factory
        with self._init_lock:
            if self._session_factory is None:
                self._engine = create_database_engine(self._database_url)
                self._session_factory = create_session_factory(self._engine)
                self._registry = ProviderRegistry(
                    self._session_factory,
                    config=self._config if self._config is not None else DevConfig(),
                    providers=self._providers,
                )
                self._tasks = RemoteTaskRepository(self._session_factory)
                self._checkpoints = WorkflowCheckpointRepository(self._session_factory)
        assert self._session_factory is not None
        return self._session_factory

    def _register_cancellation(self, ctx: AnalysisRunContext) -> None:
        """协作取消的清理登记：Provider 取消面登记 + cancelled 检查点。

        与生成执行器的取消登记完全同口径（镜像实现，语义见
        LangGraphGenerationRunner._register_cancellation）：取消面异常只记
        警告不阻断——取消终态本身已由取消端点保证；检查点记录中止节点
        （cancelled@<node>），供恢复/审计定位。
        """
        if ctx.provider is not None:
            try:
                ctx.provider.cancel(ctx.context.request_id)
            except Exception as error:  # noqa: BLE001 —— 取消登记失败不阻断取消语义
                _logger.warning(
                    "Provider 取消登记失败（%s）：%s", type(error).__name__, ctx.context.task_id
                )
        self._save_terminal_checkpoint(ctx, f"{_CHECKPOINT_CANCELLED_PREFIX}{ctx.current_node}")

    def _save_terminal_checkpoint(
        self,
        ctx: AnalysisRunContext,
        workflow_state: str,
        *,
        field_decisions: AnalysisResultData | None = None,
        error_code: str | None = None,
        exception_type: str | None = None,
    ) -> None:
        """保存分析终态检查点：version 按同（任务，分析版本）既有最大序号递增。

        JSON 列白名单（负向保证：不含提示词原文、不含目标表与来源的适配
        正文、不含图片字节）：
        - provider_binding_json：Binding 四元组快照（恢复时一致性校验依据）；
        - request_summary_json：request_id / 中止节点 / 文件数 / 声明字段数 /
          错误码（或异常类型名）——全部脱敏可恢复字段；
        - field_decisions_json：仅成功终态（analyzed）写入——校验器产出的
          决策快照**只存 fields 列表**（信封字段 task_id/status/
          analysis_version 由恢复通道——步骤 9 的 GET analysis_result——按
          任务与版本补齐）；允许 proposed_value/候选值与来源引用（恢复
          必需），不允许来源 content。列注解为 dict 形态是历史口径，本步骤
          按阶段 6 计划冻结为列表快照（JSON 列天然承载，首个写入方）。
        """
        existing = ctx.checkpoints.list_by_task_version(
            ctx.context.task_id, ctx.context.analysis_version
        )
        next_version = max((row.version for row in existing), default=0) + 1
        ctx.checkpoints.save(
            remote_task_id=ctx.context.task_id,
            analysis_version=ctx.context.analysis_version,
            version=next_version,
            workflow_state=workflow_state,
            # 只存决策字段列表（裁决 6）；failed/cancelled 检查点保持 None
            field_decisions_json=(
                field_decisions.model_dump()["fields"] if field_decisions is not None else None
            ),
            provider_binding_json=dict(ctx.context.provider_binding),
            request_summary_json=_analysis_request_summary(
                ctx, error_code=error_code, exception_type=exception_type
            ),
        )


def _analysis_request_summary(
    ctx: AnalysisRunContext, *, error_code: str | None, exception_type: str | None
) -> dict[str, Any]:
    """由分析运行上下文汇总脱敏请求摘要：只取白名单字段，None 值丢弃。

    与生成版 ``_request_summary`` 同构的双层防线：captured 已排除
    prompt/adapted_files/analysis_result（守卫包装器），此处再做白名单
    提取——file_count 来自 source_files（仅元数据），field_count 为 Form
    Schema 声明字段数（三种终态均可得的稳定口径，与成功态决策字段数一致：
    校验器强制字段集合与 Schema 完全一致）。
    """
    source_files = ctx.captured.get("source_files") or ()
    summary: dict[str, Any] = {
        "request_id": ctx.context.request_id,
        "node": ctx.current_node,
        "file_count": len(source_files),
        "field_count": len(ctx.context.form_schema.fields),
        "error_code": error_code,
    }
    if exception_type is not None:
        summary["exception_type"] = exception_type
    return {key: value for key, value in summary.items() if value is not None}


def build_langgraph_analysis_runner(config: BaseConfig) -> LangGraphAnalysisRunner:
    """应用工厂入口：按应用配置构造填表分析执行器（步骤 8 接线消费）。"""
    return LangGraphAnalysisRunner(database_url=config.DATABASE_URL, config=config)
