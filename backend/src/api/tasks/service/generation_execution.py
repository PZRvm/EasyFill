"""生成执行底座：每任务事件总线 + 进程内后台执行服务（SSE 流式改造批次步骤 2）。

模块职责（backend-structure.md §11A 执行线程模型，2026-09-05 冻结）：
- ``GenerationEventBus``：每任务一条的事件总线——threading.Condition 实现
  发布/等待；事件缓冲默认上限 2000 条，**只淘汰 delta**（meta/status 与终态
  事件永存），缓冲仅为 SSE 断线重传服务，不持久化任何 markdown 正文与图片
  字节（计划 §2.3 数据原则"不留档"）；
- ``GenerationExecutionService``：进程级执行服务——ThreadPoolExecutor
  （max_workers=2、thread_name_prefix="easyfill-gen"）受理执行体；同任务在跑
  时重复 submit 幂等返回既有 bus，不派生新执行；
- 执行体包装：开始发 meta、成功发 done（载荷与旧同步响应的
  GenerationResultData 同构）、``EasyFillError`` 发 error、协作取消信号发
  cancelled。**本步骤不伪造四节点 status 事件**——status 只在工作流真实
  到达节点时发布（步骤 4 经 event_sink 注入；数据原则"进度不撒谎"，主会话
  裁决口径）；总线的发布 API 已支持 status 类型（含 phase 载荷），供步骤 4
  直接消费；
- 启动恢复【SSE 批次步骤 6】：``recover_interrupted_generations`` 在服务启动
  时把遗留 generating 任务批量置 failed(GENERATION_INTERRUPTED) 并为未终态
  版本补 failed 检查点——执行线程与暂存随进程消亡，这些任务无法自行到达
  终态，恢复后可经任务重建（restart_version）重跑全链路。

生命周期与线程边界：
- 本服务是进程级单例：create_app 创建并挂 ``app.extensions``（键
  GENERATION_EXECUTION_EXTENSION_KEY），router 每请求把它注入 TaskService
  ——TaskService 每请求构造，不能自持执行器表；禁止模块级全局单例（测试中
  多个 app 实例并存，防跨用例状态泄漏）；
- 执行体在 easyfill-gen 线程运行，绝不在 HTTP 请求栈内（trigger 的同步段只
  做校验、置 generating 与提交）；执行段的数据库写入经仓储按调用开独立
  session，不复用请求栈会话；
- 失败可见：执行体任何未归一异常都必须转化为 error 事件（任务 failed 落库
  由 TaskService 的执行段完成），不允许事件流静默断掉（计划 §2.3）。
"""

import logging
import threading
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any

from pydantic import BaseModel, ConfigDict
from sqlalchemy.orm import Session, sessionmaker

from src.api.tasks.schema.analysis import AnalysisResultData
from src.api.tasks.schema.field_draft import FieldDraftResultData
from src.api.tasks.schema.generation import (
    GenerationResultData,
    GenerationStreamCancelled,
    GenerationStreamDelta,
    GenerationStreamError,
    GenerationStreamMeta,
    GenerationStreamStatus,
)
from src.errors import (
    CODE_GENERATION_INTERRUPTED,
    CODE_INTERNAL_ERROR,
    INTERNAL_ERROR_MESSAGE,
    EasyFillError,
)
from src.persistence.db import (
    create_database_engine,
    create_session_factory,
    with_transaction,
)
from src.persistence.models import RemoteTask
from src.persistence.repositories import (
    RemoteTaskRepository,
    WorkflowCheckpointRepository,
)

_logger = logging.getLogger(__name__)

# create_app 挂到 app.extensions 的键（router 每请求读取并注入 TaskService）
GENERATION_EXECUTION_EXTENSION_KEY = "easyfill_generation_execution"

# 事件环形缓冲默认上限（计划冻结值 2000；超限只淘汰最旧的 delta）
EVENT_BUFFER_LIMIT = 2000

# 终态事件类型（发布后执行即结束，事件永不被淘汰）
_TERMINAL_EVENT_TYPES = frozenset({"done", "error", "cancelled"})

# 事件类型 → 冻结的 Pydantic 事件模型（发布时校验载荷，防契约漂移；
# schema/ 目录为已冻结契约，本模块只 import 不改）
_EVENT_MODELS: dict[str, type[BaseModel]] = {
    "meta": GenerationStreamMeta,
    "status": GenerationStreamStatus,
    "delta": GenerationStreamDelta,
    "done": None,  # 占位：下方 _StreamDonePayload 联合模型填充（类型注解需要先定义）
    "error": GenerationStreamError,
    "cancelled": GenerationStreamCancelled,
}


class _StreamDonePayload(BaseModel):
    """done 事件载荷的联合校验【阶段 6 步骤 8 / 草稿批次步骤 2】：生成/填表/字段草稿三选一。

    - 生成流：result = GenerationResultData（markdown + artifact_meta 形状）；
    - 填表流：result = AnalysisResultData（fields 形状，不发布 delta）；
    - 字段草稿流【风险字段 AI 草稿批次】：result = FieldDraftResultData
      （task_id + field_id + draft_text 形状，meta→status×2→delta×N→done）。
    三者结构互斥（必填键不重叠），Pydantic 联合按先 Generation 后 Analysis
    再 FieldDraft 的顺序尝试；extra=forbid 防止发布方夹带未冻结键。
    """

    model_config = ConfigDict(extra="forbid")

    result: GenerationResultData | AnalysisResultData | FieldDraftResultData


_EVENT_MODELS["done"] = _StreamDonePayload


def is_generation_cancelled(error: BaseException) -> bool:
    """判定异常是否为工作流的协作取消中止信号（GenerationCancelledError）。

    延迟导入的原因：src/agent/workflows/graph.py 模块级反向依赖 task_service
    （GenerationRunner 协议类型与状态常量），若在本模块顶层 import 会形成
    task_service → generation_execution → graph → task_service 的导入环；
    函数内延迟导入只在运行期解析，无环。取消异常类本步骤只读不改。
    """
    from src.agent.workflows.graph import GenerationCancelledError

    return isinstance(error, GenerationCancelledError)


@dataclass(frozen=True)
class GenerationEvent:
    """总线内缓冲的一条事件：SSE 线上形态为 event: <event> + id: <seq> + data: <data>。"""

    seq: int
    event: str
    data: dict[str, Any]


class GenerationEventBus:
    """单任务的事件总线：发布（分配单调 seq）→ 缓冲（delta 可淘汰）→ 重放/等待。

    线程模型：发布方是 easyfill-gen 执行线程，消费方是 SSE 转发线程（步骤 5
    落地）与测试；全部状态变更都在 Condition 锁内完成并 notify_all 唤醒等待方。
    """

    def __init__(self, task_id: str, *, max_events: int = EVENT_BUFFER_LIMIT) -> None:
        self._task_id = task_id
        self._max_events = max_events
        self._condition = threading.Condition()
        self._events: list[GenerationEvent] = []
        self._last_seq = 0
        self._terminal: GenerationEvent | None = None

    @property
    def task_id(self) -> str:
        """总线归属的任务 ID。"""
        return self._task_id

    @property
    def last_seq(self) -> int:
        """最后一条已发布事件的 seq（未发布过为 0；锁内读保证跨线程可见性）。"""
        with self._condition:
            return self._last_seq

    @property
    def oldest_seq(self) -> int:
        """缓冲中最旧事件的 seq（缓冲空为 0）。

        Last-Event-ID 早于该值说明中间事件已被淘汰（重放出现空洞），SSE 层
        （步骤 5）应按 GENERATION_INTERRUPTED 关流而非补发残缺流。
        """
        with self._condition:
            return self._events[0].seq if self._events else 0

    @property
    def terminal_event(self) -> GenerationEvent | None:
        """终态事件（done/error/cancelled）；None 表示执行仍在进行。"""
        with self._condition:
            return self._terminal

    def publish(self, event: str, data: dict[str, Any]) -> int:
        """发布事件：按冻结模型校验载荷后分配单调 seq 入缓冲，唤醒等待方。

        校验失败（ValidationError/ValueError）直接抛出——这只可能是发布方
        代码缺陷，fail-fast 好过把不合规载荷送进事件流。delta 事件请改用
        publish_delta（其 data.seq 由总线按分配序号自动填充，调用方无法预知）。
        """
        model = _EVENT_MODELS.get(event)
        if model is None:
            raise ValueError(f"未知的生成事件类型: {event!r}")
        model.model_validate(data)
        with self._condition:
            self._last_seq += 1
            record = GenerationEvent(seq=self._last_seq, event=event, data=dict(data))
            self._append(record)
            self._condition.notify_all()
            return record.seq

    def publish_delta(self, text: str) -> int:
        """发布 delta 增量事件：data.seq 由总线按分配序号自动填充。

        本步骤执行体不产出 delta（流式增量随步骤 3/4 的 Provider 流式方法与
        event_sink 接入）；该 API 与冻结的 GenerationStreamDelta 契约对账，
        现在落定供后续步骤消费。
        """
        with self._condition:
            self._last_seq += 1
            record = GenerationEvent(
                seq=self._last_seq, event="delta", data={"seq": self._last_seq, "text": text}
            )
            GenerationStreamDelta.model_validate(record.data)
            self._append(record)
            self._condition.notify_all()
            return record.seq

    def events_since(self, last_seq: int) -> list[GenerationEvent]:
        """重放 last_seq 之后的全量缓冲事件（订阅回放 / Last-Event-ID 续传）。"""
        with self._condition:
            return [record for record in self._events if record.seq > last_seq]

    def wait_for_events(self, last_seq: int, *, timeout: float) -> list[GenerationEvent]:
        """阻塞等待 last_seq 之后的新事件；超时返回已到达子集（可能为空）。"""
        with self._condition:
            self._condition.wait_for(lambda: self._last_seq > last_seq, timeout=timeout)
            return [record for record in self._events if record.seq > last_seq]

    def wait_for_terminal(self, *, timeout: float) -> GenerationEvent | None:
        """阻塞等待终态事件；超时返回 None（执行仍在进行或尚未发布终态）。"""
        with self._condition:
            self._condition.wait_for(lambda: self._terminal is not None, timeout=timeout)
            return self._terminal

    # ---- 内部工具 -----------------------------------------------------------

    def _append(self, record: GenerationEvent) -> None:
        """锁内追加事件并执行环形淘汰（调用方必须已持有 Condition 锁）。"""
        self._events.append(record)
        if record.event in _TERMINAL_EVENT_TYPES:
            self._terminal = record
        # 缓冲超限只淘汰最旧的 delta：meta/status/终态事件永存（计划 §10 风险
        # 控制——终态与节点事实不可丢，增量可由客户端全文兜底）
        while len(self._events) > self._max_events:
            for index, buffered in enumerate(self._events):
                if buffered.event == "delta":
                    del self._events[index]
                    break
            else:
                # 缓冲内已无 delta（全部为不可淘汰事件）：停止淘汰，允许小幅
                # 超限（本链路非 delta 事件数有界：meta 1 + status 4 + 终态 1）
                break


# 执行段协议：TaskService 组装的"适配 → runner.run → 产物一致性校验 → 终态
# 落库 → 清暂存"闭包。入参为任务总线（步骤 4 以此向工作流注入 event_sink），
# 成功返回 done 事件的 data 载荷（{"result": GenerationResultData 同构字典}）。
GenerationSegment = Callable[[GenerationEventBus], dict[str, Any]]


@dataclass(frozen=True)
class GenerationSubmission:
    """submit 的受理结果：bus 供 SSE 订阅与测试等待终态。

    started=False 表示幂等命中既有在跑执行（未派生新执行、未新建流）。
    """

    bus: GenerationEventBus
    started: bool


class GenerationExecutionService:
    """进程级生成执行服务：线程池受理执行体 + 每任务事件总线登记表。

    单例口径：由 create_app 创建并挂 app.extensions，router 每请求注入
    TaskService。终态后 bus 保留在登记表供 SSE 重放（内存有界：每任务缓冲
    上限 2000 条）；同一任务重开新 Analysis Version（restart_version 复用
    同一 task_id）时以新 bus 整体替换旧流。
    """

    def __init__(self, *, max_workers: int = 2) -> None:
        # 线程池惰性建线程（首个 submit 才 spawn）：create_app 注册期零线程开销
        self._executor = ThreadPoolExecutor(
            max_workers=max_workers, thread_name_prefix="easyfill-gen"
        )
        # done 回调可能在持锁线程内同步执行（future 极速完成时），必须可重入
        self._lock = threading.RLock()
        # 总线出现通知（SSE 先于触发的订阅等待）：与 _lock 共享一把锁，
        # submit 注册新总线时在锁内 notify，等待方谓词读 _buses 一致可见
        self._bus_watchers = threading.Condition(self._lock)
        self._buses: dict[str, GenerationEventBus] = {}
        self._futures: dict[str, Future] = {}
        # 字段草稿在跑登记（AI 草稿批次审查修复 L3/M1，2026-09-06）：task_id →
        # (field_id, request_id)。归属执行服务（进程级状态挂 app 的既有纪律，
        # 多 app 测试实例天然隔离）而非模块级全局；占用/释放均为原子原语——
        # 受理侧"查-占-提交"竞态由 claim 的 setdefault 语义闭合（同字段并发
        # 第二请求按既有占用幂等返回，不再覆盖登记或错接流）。
        self._field_drafts: dict[str, tuple[str, str]] = {}

    def submit(
        self,
        *,
        task_id: str,
        meta_payload: dict[str, Any],
        segment: GenerationSegment,
    ) -> GenerationSubmission:
        """受理一次后台生成；同任务在跑时幂等返回既有 bus（started=False）。

        幂等口径（主会话裁决）：仅适用于"任务在跑且执行器在跑"；completed
        再触发由 TaskService 的状态机终态封闭挡在 409，到达不了这里。
        """
        with self._lock:
            running = self._futures.get(task_id)
            if running is not None and not running.done():
                # 幂等命中：既有执行仍在跑，重复触发不派生新执行/新流
                return GenerationSubmission(bus=self._buses[task_id], started=False)
            bus = GenerationEventBus(task_id)
            future = self._executor.submit(
                self._invoke_segment,
                bus=bus,
                task_id=task_id,
                meta_payload=meta_payload,
                segment=segment,
            )
            self._buses[task_id] = bus
            self._futures[task_id] = future
            # 唤醒"先于触发订阅"的 SSE 等待方（wait_for_bus）
            self._bus_watchers.notify_all()
            # future 极速完成时本回调在当前线程（持 RLock）内同步执行：可重入锁保证安全
            future.add_done_callback(lambda _future: self._release(task_id))
            return GenerationSubmission(bus=bus, started=True)

    def is_running(self, task_id: str) -> bool:
        """该任务是否仍有执行体在跑（trigger 幂等受理的判定输入）。"""
        with self._lock:
            future = self._futures.get(task_id)
            return future is not None and not future.done()

    def claim_field_draft(self, task_id: str, binding: tuple[str, str]) -> bool:
        """原子占用该任务的草稿在跑位（setdefault 语义，AI 草稿批次审查修复 M1）。

        占用成功返回 True；已有占用返回 False（调用方读 :meth:`field_draft_binding`
        分流：同字段幂等返回既有 202 载荷、异字段 409）。必须在 submit 之前调用——
        并发窗口内两个同字段请求只有先占到的一方提交执行，另一方拿到占用方的
        request_id 绑定同一条流（与 submit 的幂等口径一一对应）。
        """
        with self._lock:
            if task_id in self._field_drafts:
                return False
            self._field_drafts[task_id] = binding
            return True

    def field_draft_binding(self, task_id: str) -> tuple[str, str] | None:
        """读取该任务的草稿在跑占用（无占用为 None；含已占用尚未 submit 的窗口）。"""
        with self._lock:
            return self._field_drafts.get(task_id)

    def release_field_draft(self, task_id: str, binding: tuple[str, str]) -> None:
        """按值释放草稿占用（执行段 finally 调用）：值不匹配不删——防误删后续
        新草稿在受理段写入的占用。"""
        with self._lock:
            if self._field_drafts.get(task_id) == binding:
                del self._field_drafts[task_id]

    def bus_for(self, task_id: str) -> GenerationEventBus | None:
        """取该任务的事件总线（供 SSE 端点订阅/重放；从未受理过返回 None）。"""
        with self._lock:
            return self._buses.get(task_id)

    def wait_for_bus(self, task_id: str, *, timeout: float) -> GenerationEventBus | None:
        """等待任务的事件总线出现（SSE 先于触发的订阅场景）；超时返回 None。

        客户端可能在触发请求返回前先建立 SSE 连接（202 与订阅的竞态），此时
        总线尚未注册——本方法在 Condition 上条件等待，submit 注册新总线时
        唤醒；绝不忙轮询。
        """
        with self._bus_watchers:
            self._bus_watchers.wait_for(lambda: task_id in self._buses, timeout=timeout)
            return self._buses.get(task_id)

    def wait_for_terminal(self, task_id: str, *, timeout: float) -> GenerationEvent | None:
        """等待该任务执行的终态事件（测试与终态对账用；超时返回 None）。"""
        bus = self.bus_for(task_id)
        if bus is None:
            return None
        return bus.wait_for_terminal(timeout=timeout)

    def shutdown(self, *, wait: bool = True) -> None:
        """关闭线程池（create_app 的进程退出清理；幂等，重复调用无害）。"""
        self._executor.shutdown(wait=wait)

    # ---- 内部工具 -----------------------------------------------------------

    def _release(self, task_id: str) -> None:
        """执行体结束（任意路径）后摘除在跑登记；bus 保留供 SSE 重放。"""
        with self._lock:
            self._futures.pop(task_id, None)

    def _invoke_segment(
        self,
        *,
        bus: GenerationEventBus,
        task_id: str,
        meta_payload: dict[str, Any],
        segment: GenerationSegment,
    ) -> None:
        """执行体包装（在 easyfill-gen 线程运行）：meta → 执行段 → 终态事件。

        事件序：meta 恒为首条；终态事件 done/error/cancelled 恰有一条。本步骤
        不发四节点 status 事件（真实节点到达才发布，见模块 docstring）。
        """
        bus.publish("meta", meta_payload)
        try:
            done_payload = segment(bus)
        except EasyFillError as error:
            # 业务失败：任务已由执行段落 failed（error_code 落库），此处只发事件；
            # last_seq 取发布前值（出错前最后一条事件的 seq，0 = 仅有 meta 之前）
            last_seq = bus.last_seq
            bus.publish(
                "error",
                {
                    "error": error.to_api_error().model_dump(exclude_none=True),
                    "last_seq": last_seq,
                },
            )
            return
        except Exception as error:
            if is_generation_cancelled(error):
                # 协作取消：cancelled 终态由取消端点落库（执行段不改写状态），
                # 这里只如实发 cancelled 事件
                last_seq = bus.last_seq
                bus.publish("cancelled", {"last_seq": last_seq})
                return
            # 防线：执行段应已把未归一异常归一为 EasyFillError，走到这里说明
            # 归一处理自身缺陷（如落库失败）——保证事件流不静默断掉
            _logger.exception("生成执行体未归一异常：task=%s", task_id)
            last_seq = bus.last_seq
            bus.publish(
                "error",
                {
                    "error": {
                        "code": CODE_INTERNAL_ERROR,
                        "message": INTERNAL_ERROR_MESSAGE,
                        "retryable": True,
                    },
                    "last_seq": last_seq,
                },
            )
            return
        bus.publish("done", done_payload)


# ============================================================================
# 启动恢复（SSE 流式改造批次步骤 6）：遗留 generating 任务的确定性收口
# ============================================================================

# 中断恢复检查点的 workflow_state 标记：沿用 graph.py 的 failed@<定位> 约定，
# "interrupted" 是合成定位（进程死亡时节点不可知），列宽 ≤40 字符约束内
INTERRUPTED_CHECKPOINT_STATE = "failed@interrupted"

# 检查点 request_summary_json 的合成节点名（与摘要白名单键 "node" 对齐）
INTERRUPTED_CHECKPOINT_NODE = "interrupted"


def _is_terminal_checkpoint(workflow_state: str) -> bool:
    """判定检查点的 workflow_state 是否为终态（completed / failed@* / cancelled@*）。

    与 graph.py 的 CHECKPOINT_COMPLETED 与 failed@/cancelled@ 前缀约定同口径；
    刻意不 import graph 的常量——本模块被 task_service 模块级依赖，顶层
    import graph 会形成 task_service → generation_execution → graph →
    task_service 的导入环（与 is_generation_cancelled 延迟导入同一原因）。
    """
    return workflow_state == "completed" or workflow_state.startswith(("failed@", "cancelled@"))


def _ensure_interrupted_checkpoint(
    checkpoints: WorkflowCheckpointRepository, task: RemoteTask, *, session: Session
) -> None:
    """为被恢复任务补写中断检查点：仅当该（任务，版本）尚无终态检查点。

    "未终态检查点补 failed"的判定口径：既有检查点只要存在任一终态行
    （如崩溃发生在检查点落库后、任务状态写库前的 completed@validate），
    说明该版本的运行已有权威终态记录，不重复补写；否则追加
    failed@interrupted（version 按既有最大序号递增，遵守唯一约束）。
    摘要只记白名单字段（error_code + 合成 node），不含提示词/正文/文件名。
    """
    existing = checkpoints.list_by_task_version(task.id, task.analysis_version, session=session)
    if any(_is_terminal_checkpoint(row.workflow_state) for row in existing):
        return
    next_version = max((row.version for row in existing), default=0) + 1
    checkpoints.save(
        remote_task_id=task.id,
        analysis_version=task.analysis_version,
        version=next_version,
        workflow_state=INTERRUPTED_CHECKPOINT_STATE,
        provider_binding_json={
            "provider_id": task.provider_id,
            "model_id": task.model_id,
            "adapter_version": task.adapter_version,
            "capability_version": task.capability_version,
        },
        request_summary_json={
            "error_code": CODE_GENERATION_INTERRUPTED,
            "node": INTERRUPTED_CHECKPOINT_NODE,
        },
        session=session,
    )


def recover_interrupted_generations(database_url: str) -> int:
    """服务启动恢复：遗留 generating/analyzing 任务批量确定性收口。

    语义（计划 §5 步骤 6 / 阶段 6 步骤 8 扩展）：
    - 生成在进程内后台线程执行，进程崩溃/重启后执行线程与暂存（TaskFileStore
      内存索引）一并消亡，遗留的 generating 任务永远无法自行到达终态——本
      函数在启动期把它们一次性收口为 failed，客户端可感知失败并经任务重建
      （restart_version 派生新 Analysis Version）重跑全链路；
    - 【阶段 6】遗留 analyzing 同口径置 failed(GENERATION_INTERRUPTED)；
      例外：该版本已有 analyzed 检查点（崩溃发生在"决策已落检查点、状态未
      写库"的窗口期）的任务改判为 analyzed——决策是权威产出且可恢复（GET
      analysis_result 可取），不误判失败，也不补写 failed@interrupted；
    - analyzed 是稳定暂停态（决策在检查点、无执行线程依赖），零触碰；
    - 全程经仓储方法（ORM）完成，无裸 SQL；状态翻转与检查点补写在同一事务
      内原子提交（任一步失败整体回滚，下次启动重试）；
    - 恢复使用短生命周期 engine（用毕 dispose），不与应用/执行器的惰性连接
      池共享——启动期一次性动作，不留驻连接。

    返回被恢复（状态被改写）的任务数（0 = 无遗留）。调用方（create_app）
    负责容错：恢复失败不得阻断服务启动。
    """
    engine = create_database_engine(database_url)
    try:
        session_factory: sessionmaker[Session] = create_session_factory(engine)
        tasks = RemoteTaskRepository(session_factory)
        checkpoints = WorkflowCheckpointRepository(session_factory)
        with session_factory() as session:
            with with_transaction(session):
                interrupted = tasks.fail_all_generating(
                    error_code=CODE_GENERATION_INTERRUPTED, session=session
                )
                for task in interrupted:
                    _ensure_interrupted_checkpoint(checkpoints, task, session=session)
                # 阶段 6：analyzing 遗留行收口（analyzed 检查点在者改判 analyzed）
                analyzing = tasks.fail_all_analyzing(
                    error_code=CODE_GENERATION_INTERRUPTED, session=session
                )
                for task in analyzing:
                    if _has_analyzed_checkpoint(checkpoints, task, session=session):
                        # 状态字面量 "analyzed" 是 task_service 状态机冻结值：本模块被
                        # task_service 依赖，不能反向 import 常量（与 generating 字面量
                        # 同口径），以字面量 + 注释锚定
                        tasks.update_status(task.id, status="analyzed", session=session)
                    else:
                        _ensure_interrupted_checkpoint(checkpoints, task, session=session)
        recovered = len(interrupted) + len(analyzing)
        if recovered:
            _logger.info(
                "启动恢复：%d 个遗留 generating/analyzing 任务已收口"
                "（failed(GENERATION_INTERRUPTED) 或 analyzed 纠正）",
                recovered,
            )
        return recovered
    finally:
        engine.dispose()


def _has_analyzed_checkpoint(
    checkpoints: WorkflowCheckpointRepository, task: RemoteTask, *, session: Session
) -> bool:
    """判定该（任务，版本）是否已有 analyzed 检查点（决策已权威落库）。

    "analyzed" 是填表工作流终态检查点的 workflow_state 冻结值（graph.py 的
    CHECKPOINT_ANALYZED）；不 import 该常量的原因与 _is_terminal_checkpoint
    相同（模块导入环）。
    """
    rows = checkpoints.list_by_task_version(task.id, task.analysis_version, session=session)
    return any(row.workflow_state == "analyzed" for row in rows)
