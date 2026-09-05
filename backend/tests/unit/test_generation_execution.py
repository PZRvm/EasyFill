"""generation_execution 单元测试：事件总线与后台执行服务（SSE 批次步骤 2）。

覆盖口径（计划步骤 2 验收）：
- 总线（纯并发单测，无 DB）：发布分配单调 seq、events_since 重放不丢不重、
  delta 自动填 seq、环形淘汰只淘汰 delta（meta/status/终态永存）、
  wait_for_events/wait_for_terminal 的超时与唤醒、status 类型 API 支持
  （含 phase 载荷——本步骤执行体不发 status，但 API 必须就绪，主会话裁决 #2）；
- 执行服务（纯单测）：submit 受理、同任务在跑幂等返回既有 bus、终态后可重新受理；
- 全链路（真实 TaskService + MySQL schema + ScriptedRunner）：202 受理载荷、
  meta→done 事件序与载荷同构、EasyFillError → error 事件 + failed 落库、
  产物校验失败（空正文/元数据不一致）→ PROVIDER_INVALID_OUTPUT、未归一异常 →
  INTERNAL_ERROR 归一、生成中取消 → cancelled 事件且终态不被改写、
  两任务并发执行事件互不串流；
- 主会话裁决口径锚点：completed 再触发 409（终态封闭，"重新执行"走
  restart_version）；generating 但执行器不在跑（崩溃遗留）同样 409——
  "幂等 202 仅适用于任务在跑且执行器在跑"。
"""

import hashlib
import json
import threading
import time
from collections.abc import Iterator
from pathlib import Path

import pytest
from pydantic import ValidationError
from sqlalchemy.orm import Session, sessionmaker

from src.api.tasks.schema.generation import (
    GenerationAcceptedData,
    GenerationResultData,
    GenerationStreamDelta,
    GenerationStreamMeta,
    GenerationStreamStatus,
)
from src.api.tasks.service import task_service as svc
from src.api.tasks.service.generation_execution import (
    GenerationEventBus,
    GenerationExecutionService,
)
from src.api.tasks.service.task_service import (
    GenerationOutput,
    ProviderRuntime,
    TaskFileStore,
    TaskService,
    build_artifact_meta,
)
from src.errors import (
    CODE_FORBIDDEN,
    CODE_INTERNAL_ERROR,
    CODE_PROVIDER_INVALID_OUTPUT,
    CODE_PROVIDER_TIMEOUT,
    CODE_TASK_INVALID_STATE,
    INTERNAL_ERROR_MESSAGE,
    EasyFillError,
)
from src.persistence.db import create_database_engine, create_session_factory
from src.persistence.models import ModelBase
from src.persistence.repositories import UserAccountRepository

# 固定测试输入（非任何真实数据；与 task_service 单测同源口径）
PROMPT = "请基于来源材料生成一份奖学金申请说明"
FILE_SET_HASH = "a" * 64
CLIENT_TASK_ID = "client-task-exec-0001"


def _meta_payload(task_id: str = "t-bus") -> dict:
    """总线纯单测的合法 meta 载荷（与冻结模型逐字段对账）。"""
    return {
        "request_id": "req_unit_exec",
        "task_id": task_id,
        "analysis_version": 1,
        "provider": {"provider_id": "mock", "model_id": "mock-model"},
        "replayed": False,
    }


def _status_payload(phase: str = "verify_files") -> dict:
    """status 事件载荷（四节点 phase 枚举 + ISO 时间字符串）。"""
    return {"phase": phase, "started_at": "2026-09-05T21:00:00+08:00"}


def _done_payload(task_id: str = "t-bus", markdown: str = "# 产物\n\n正文。") -> dict:
    """done 事件载荷：result 与旧同步响应 GenerationResultData 同构。"""
    return {
        "result": {
            "task_id": task_id,
            "status": "completed",
            "analysis_version": 1,
            "markdown": markdown,
            "artifact_meta": {
                "artifact_type": "markdown",
                "content_hash": hashlib.sha256(markdown.encode("utf-8")).hexdigest(),
                "character_count": len(markdown),
            },
        }
    }


# ============================================================================
# 事件总线（纯并发单测）
# ============================================================================


class TestGenerationEventBus:
    def test_publish_assigns_monotonic_seq_and_replay_is_exact(self):
        bus = GenerationEventBus("t-bus")
        assert bus.last_seq == 0
        assert bus.events_since(0) == []

        first = bus.publish("meta", _meta_payload())
        second = bus.publish("status", _status_payload("adapt_inputs"))
        third = bus.publish_delta("第一段增量")
        assert (first, second, third) == (1, 2, 3)

        replay = bus.events_since(0)
        assert [(e.seq, e.event) for e in replay] == [
            (1, "meta"),
            (2, "status"),
            (3, "delta"),
        ]
        # delta 载荷的 seq 与 SSE id 同值（冻结契约），由总线自动填充
        assert replay[2].data == {"seq": 3, "text": "第一段增量"}
        # 任意断点续传不丢不重
        assert [e.seq for e in bus.events_since(1)] == [2, 3]
        assert bus.events_since(3) == []
        assert bus.terminal_event is None

    def test_event_payloads_validate_against_frozen_models(self):
        # 发布时按冻结模型校验载荷：meta/status/delta/done 全链路合规
        bus = GenerationEventBus("t-bus")
        bus.publish("meta", _meta_payload())
        bus.publish("status", _status_payload())
        bus.publish_delta("增量")
        bus.publish("done", _done_payload())
        meta, status, delta, done = bus.events_since(0)
        GenerationStreamMeta.model_validate(meta.data)
        GenerationStreamStatus.model_validate(status.data)
        GenerationStreamDelta.model_validate(delta.data)
        GenerationResultData.model_validate(done.data["result"])

    def test_status_event_api_supports_all_four_phases(self):
        # 主会话裁决 #2：本步骤执行体不发 status 事件（真实节点到达才发布，
        # 步骤 4 注入 event_sink），但总线 API 必须支持全部四节点 phase 载荷
        bus = GenerationEventBus("t-bus")
        for phase in ("verify_files", "adapt_inputs", "generate_output", "validate"):
            bus.publish("status", _status_payload(phase))
        payloads = bus.events_since(0)
        assert [p.data["phase"] for p in payloads] == [
            "verify_files",
            "adapt_inputs",
            "generate_output",
            "validate",
        ]

    def test_publish_rejects_unknown_type_and_invalid_payload(self):
        bus = GenerationEventBus("t-bus")
        with pytest.raises(ValueError, match="未知的生成事件类型"):
            bus.publish("heartbeat", {})
        with pytest.raises(ValidationError):
            # phase 不在四节点枚举内：契约校验 fail-fast
            bus.publish("status", {"phase": "not-a-node", "started_at": "2026-09-05"})

    def test_eviction_drops_oldest_deltas_only(self):
        bus = GenerationEventBus("t-bus", max_events=5)
        bus.publish("meta", _meta_payload())
        for index in range(10):
            bus.publish_delta(f"增量{index}")
        status_seq = bus.publish("status", _status_payload())
        done_seq = bus.publish("done", _done_payload())

        events = bus.events_since(0)
        # 非 delta 事件（meta/status/done）全部保留；delta 只保留最新两条
        assert [e.event for e in events] == ["meta", "delta", "delta", "status", "done"]
        assert [e.data["text"] for e in events if e.event == "delta"] == ["增量8", "增量9"]
        # 淘汰只针对 delta：meta（seq=1）仍在缓冲头部，终态事件也未被淘汰
        assert bus.oldest_seq == 1
        assert bus.terminal_event is not None
        assert bus.terminal_event.seq == done_seq == status_seq + 1

    def test_eviction_updates_oldest_seq_for_gap_detection(self):
        # 纯 delta 溢出：Last-Event-ID 早于 oldest_seq 即出现重放空洞，
        # SSE 层（步骤 5）按 GENERATION_INTERRUPTED 关流的判定输入
        bus = GenerationEventBus("t-bus", max_events=3)
        for index in range(8):
            bus.publish_delta(f"增量{index}")
        assert bus.last_seq == 8
        assert bus.oldest_seq == 6
        assert [e.seq for e in bus.events_since(0)] == [6, 7, 8]

    def test_terminal_events_never_evicted_even_without_deltas(self):
        # 缓冲内没有可淘汰的 delta 时允许小幅超限，终态与节点事实不可丢
        bus = GenerationEventBus("t-bus", max_events=2)
        bus.publish("meta", _meta_payload())
        bus.publish("status", _status_payload())
        bus.publish("done", _done_payload())
        assert [e.event for e in bus.events_since(0)] == ["meta", "status", "done"]

    def test_wait_for_events_times_out_with_empty_list(self):
        bus = GenerationEventBus("t-bus")
        assert bus.wait_for_events(0, timeout=0.05) == []

    def test_wait_for_events_wakes_on_cross_thread_publish(self):
        bus = GenerationEventBus("t-bus")
        # 0.1s 后从另一线程发布，等待方应被唤醒并拿到全部新事件
        timer = threading.Timer(0.1, lambda: bus.publish("meta", _meta_payload()))
        timer.start()
        try:
            events = bus.wait_for_events(0, timeout=2.0)
        finally:
            timer.join()
        assert [e.event for e in events] == ["meta"]

    def test_wait_for_terminal_times_out_then_resolves(self):
        bus = GenerationEventBus("t-bus")
        assert bus.wait_for_terminal(timeout=0.05) is None
        timer = threading.Timer(0.1, lambda: bus.publish("done", _done_payload()))
        timer.start()
        try:
            terminal = bus.wait_for_terminal(timeout=2.0)
        finally:
            timer.join()
        assert terminal is not None and terminal.event == "done"


# ============================================================================
# 执行服务（纯单测：受理与幂等，不经 TaskService/DB）
# ============================================================================


class TestGenerationExecutionServiceSubmit:
    def test_submit_idempotent_while_running_and_resubmit_after_terminal(self):
        executor = GenerationExecutionService()
        try:
            entered = threading.Event()
            release = threading.Event()

            def segment(bus: GenerationEventBus) -> dict:
                bus.publish("meta", _meta_payload("t-submit"))
                entered.set()
                release.wait(timeout=5)
                bus.publish("done", _done_payload("t-submit"))

            first = executor.submit(
                task_id="t-submit", meta_payload=_meta_payload("t-submit"), segment=segment
            )
            assert first.started is True
            assert entered.wait(timeout=5)
            assert executor.is_running("t-submit") is True

            # 同任务在跑：幂等返回既有 bus，不派生新执行
            second = executor.submit(
                task_id="t-submit", meta_payload=_meta_payload("t-submit"), segment=segment
            )
            assert second.started is False
            assert second.bus is first.bus

            release.set()
            terminal = executor.wait_for_terminal("t-submit", timeout=5)
            assert terminal is not None and terminal.event == "done"
            _wait_not_running(executor, "t-submit")

            # 终态结束后允许重新受理（restart_version 重开版本复用同一 task_id）：
            # 新执行以全新 bus 整体替换旧流
            third = executor.submit(
                task_id="t-submit", meta_payload=_meta_payload("t-submit"), segment=segment
            )
            assert third.started is True
            assert third.bus is not first.bus
            assert executor.wait_for_terminal("t-submit", timeout=5) is not None
        finally:
            executor.shutdown(wait=True)

    def test_bus_for_unknown_task_returns_none(self):
        executor = GenerationExecutionService()
        try:
            assert executor.bus_for("no-such-task") is None
            assert executor.wait_for_terminal("no-such-task", timeout=0.01) is None
            assert executor.is_running("no-such-task") is False
        finally:
            executor.shutdown(wait=True)


# ============================================================================
# 全链路（真实 TaskService + MySQL schema + ScriptedRunner）
# ============================================================================


class ScriptedRunner:
    """可编排的测试执行器：支持阻塞放行、失败注入、非法产物与取消信号。"""

    def __init__(
        self,
        *,
        markdown: str = "# 生成结果\n\n确定性执行产物。",
        fail_with: EasyFillError | None = None,
        bad_meta: bool = False,
        raise_runtime: bool = False,
        raise_cancel: bool = False,
        blocking: bool = False,
        barrier: threading.Barrier | None = None,
    ) -> None:
        self.markdown = markdown
        self._fail_with = fail_with
        self._bad_meta = bad_meta
        self._raise_runtime = raise_runtime
        self._raise_cancel = raise_cancel
        self._blocking = blocking
        self._barrier = barrier
        self.contexts: list = []
        self.entered = threading.Event()
        self.release = threading.Event()

    def run(self, context, adapted_files) -> GenerationOutput:
        self.contexts.append(context)
        self.entered.set()
        if self._barrier is not None:
            # 并发用例：两执行体都到达才放行（屏障超时防死锁）
            self._barrier.wait()
        elif self._blocking:
            # 阻塞用例：等待测试放行（10s 防死锁上限：未放行时自动继续触发终态）
            self.release.wait(timeout=10)
        if self._raise_cancel:
            from src.agent.workflows.graph import GenerationCancelledError

            raise GenerationCancelledError()
        if self._raise_runtime:
            raise RuntimeError("执行器内部缺陷")
        if self._fail_with is not None:
            raise self._fail_with
        meta = build_artifact_meta(self.markdown)
        if self._bad_meta:
            meta = meta.model_copy(update={"character_count": meta.character_count + 1})
        return GenerationOutput(markdown=self.markdown, artifact_meta=meta)


@pytest.fixture
def session_factory(mysql_schema: str) -> Iterator[sessionmaker[Session]]:
    """每用例独立 MySQL schema（create_all 建全部 MVP 表），用例结束释放连接池。"""
    engine = create_database_engine(mysql_schema)
    ModelBase.metadata.create_all(engine)
    factory = create_session_factory(engine)
    yield factory
    engine.dispose()


@pytest.fixture
def file_store(tmp_path: Path) -> TaskFileStore:
    """磁盘兜底指向测试临时目录：绝不触碰 backend/data/。"""
    return TaskFileStore(tmp_path / "task-files")


@pytest.fixture
def runtime(mysql_schema: str) -> ProviderRuntime:
    """真实解析链的 Mock 兜底口径：空 schema 无激活行 → Mock Provider。"""
    return svc.resolve_provider_runtime(mysql_schema)


@pytest.fixture
def execution() -> Iterator[GenerationExecutionService]:
    """被测执行服务：默认 max_workers=2（与生产同参）；teardown 等待收尾。"""
    executor = GenerationExecutionService()
    yield executor
    executor.shutdown(wait=True)


def _txt(name: str, text: str) -> tuple[str, str, bytes]:
    """构造 text/plain 上传三元组 (file_name, mime, bytes)。"""
    return (name, "text/plain", text.encode("utf-8"))


def _create_user(factory: sessionmaker[Session], login_name: str = "alice") -> str:
    """建一个真实用户行（remote_task 外键守卫需要）。"""
    return UserAccountRepository(factory).create(login_name=login_name, password_hash="hashed").id


def _prepared(
    session_factory: sessionmaker[Session],
    file_store: TaskFileStore,
    runtime: ProviderRuntime,
    execution: GenerationExecutionService,
    runner: ScriptedRunner,
    *,
    client_task_id: str = CLIENT_TASK_ID,
    login_name: str = "alice",
):
    """组装服务并走完生成前置链路（创建 → 上传），返回 (service, user_id, task_id)。"""
    service = TaskService(
        session_factory, file_store=file_store, runner=runner, execution=execution
    )
    user_id = _create_user(session_factory, login_name)
    task_id = service.create_task(
        user_id,
        client_task_id=client_task_id,
        task_type="generate",
        file_set_hash=FILE_SET_HASH,
        prompt=PROMPT,
        runtime=runtime,
    )["task_id"]
    service.upload_files(user_id, task_id, uploads=[_txt("a.txt", "材料内容")], runtime=runtime)
    return service, user_id, task_id


def _wait_terminal(execution: GenerationExecutionService, task_id: str, *, timeout: float = 10.0):
    """确定性等待任务执行终态（拒绝固定 sleep 依赖时序）。"""
    terminal = execution.wait_for_terminal(task_id, timeout=timeout)
    assert terminal is not None, f"任务 {task_id} 在 {timeout}s 内未达终态"
    return terminal


def _wait_not_running(
    execution: GenerationExecutionService, task_id: str, *, timeout: float = 5.0
) -> None:
    """确定性等待在跑登记摘除。

    终态事件发布与 future 完成回调（摘除 _futures 登记项）之间存在微小
    窗口：终态事件先可见、is_running 稍后翻转为 False，这里做有界等待。
    """
    deadline = time.monotonic() + timeout
    while execution.is_running(task_id) and time.monotonic() < deadline:
        time.sleep(0.01)
    assert execution.is_running(task_id) is False, f"任务 {task_id} 的在跑登记未摘除"


class TestExecutionFullFlow:
    def test_trigger_returns_202_payload_and_meta_done_event_flow(
        self, session_factory, file_store, runtime, execution
    ):
        runner = ScriptedRunner()
        service, user_id, task_id = _prepared(
            session_factory, file_store, runtime, execution, runner
        )

        payload = service.trigger_generation(
            user_id, task_id, prompt=PROMPT, request_id="req_exec_happy"
        )

        # 202 受理载荷：GenerationAcceptedData 同构，立即返回（不等待执行完成）
        GenerationAcceptedData.model_validate(payload)
        assert payload == {
            "task_id": task_id,
            "status": "generating",
            "stream_path": f"/api/tasks/{task_id}/events",
            "analysis_version": 1,
        }

        terminal = _wait_terminal(execution, task_id)
        assert terminal.event == "done"
        events = execution.bus_for(task_id).events_since(0)
        # 本步骤事件序：meta 恒为首条 → done 终态（无 status/delta，不伪造进度）
        assert [(e.seq, e.event) for e in events] == [(1, "meta"), (2, "done")]
        meta = events[0].data
        assert meta["request_id"] == "req_exec_happy"
        assert meta["task_id"] == task_id
        assert meta["analysis_version"] == 1
        # Provider 标识取任务 Binding（无激活行时为 Mock 兜底口径）
        assert meta["provider"] == {"provider_id": "mock", "model_id": "easyfill-direct-mock-v1"}
        # done 载荷与旧同步响应 GenerationResultData 完全同构
        result = GenerationResultData.model_validate(events[1].data["result"])
        assert result.markdown == runner.markdown
        expected_hash = hashlib.sha256(result.markdown.encode("utf-8")).hexdigest()
        assert result.artifact_meta.content_hash == expected_hash
        # 执行器收到任务上下文（提示词原文只在执行线程栈内传递）
        assert runner.contexts[0].prompt == PROMPT
        assert runner.contexts[0].task_id == task_id
        # 终态落库与暂存清理与旧同步链路一致
        status = service.get_status(user_id, task_id)
        assert status["status"] == "completed"
        assert status["error_code"] is None
        assert file_store.load(task_id) == []
        # 安全负向断言：事件流载荷不出现提示词原文
        assert PROMPT not in json.dumps([e.data for e in events], ensure_ascii=False)

    def test_error_path_publishes_error_event_and_marks_failed(
        self, session_factory, file_store, runtime, execution
    ):
        timeout_error = EasyFillError(
            CODE_PROVIDER_TIMEOUT,
            "AI 服务响应超时，请重试同一输入集",
            status_code=504,
            retryable=True,
        )
        runner = ScriptedRunner(fail_with=timeout_error)
        service, user_id, task_id = _prepared(
            session_factory, file_store, runtime, execution, runner
        )

        payload = service.trigger_generation(user_id, task_id, prompt=PROMPT, request_id="r")
        assert payload["status"] == "generating"

        terminal = _wait_terminal(execution, task_id)
        assert terminal.event == "error"
        assert terminal.data["error"]["code"] == CODE_PROVIDER_TIMEOUT
        assert terminal.data["error"]["retryable"] is True
        # last_seq = 出错前最后一条事件（meta）的 seq
        assert terminal.data["last_seq"] == 1
        status = service.get_status(user_id, task_id)
        assert status["status"] == "failed"
        assert status["error_code"] == CODE_PROVIDER_TIMEOUT

    @pytest.mark.parametrize("bad_output", ["empty", "bad_meta"])
    def test_artifact_validation_failure_paths(
        self, session_factory, file_store, runtime, execution, bad_output
    ):
        runner = ScriptedRunner(
            markdown="   " if bad_output == "empty" else "# 正常产物",
            bad_meta=bad_output == "bad_meta",
        )
        service, user_id, task_id = _prepared(
            session_factory, file_store, runtime, execution, runner
        )

        service.trigger_generation(user_id, task_id, prompt=PROMPT, request_id="r")

        terminal = _wait_terminal(execution, task_id)
        assert terminal.event == "error"
        assert terminal.data["error"]["code"] == CODE_PROVIDER_INVALID_OUTPUT
        status = service.get_status(user_id, task_id)
        assert status["status"] == "failed"
        assert status["error_code"] == CODE_PROVIDER_INVALID_OUTPUT

    def test_unnormalized_exception_becomes_internal_error_event(
        self, session_factory, file_store, runtime, execution
    ):
        # 后台线程没有 HTTP 栈兜底：未归一异常必须归一为 failed(INTERNAL_ERROR)
        # + error 事件，不允许任务卡死在 generating 或流静默断掉
        runner = ScriptedRunner(raise_runtime=True)
        service, user_id, task_id = _prepared(
            session_factory, file_store, runtime, execution, runner
        )

        service.trigger_generation(user_id, task_id, prompt=PROMPT, request_id="r")

        terminal = _wait_terminal(execution, task_id)
        assert terminal.event == "error"
        assert terminal.data["error"]["code"] == CODE_INTERNAL_ERROR
        assert terminal.data["error"]["message"] == INTERNAL_ERROR_MESSAGE
        assert terminal.data["error"]["retryable"] is True
        status = service.get_status(user_id, task_id)
        assert status["status"] == "failed"
        assert status["error_code"] == CODE_INTERNAL_ERROR

    def test_cancelled_during_generation_publishes_cancelled_event(
        self, session_factory, file_store, runtime, execution
    ):
        runner = ScriptedRunner(raise_cancel=True, blocking=True)
        service, user_id, task_id = _prepared(
            session_factory, file_store, runtime, execution, runner
        )

        service.trigger_generation(user_id, task_id, prompt=PROMPT, request_id="r")
        assert runner.entered.wait(timeout=5)
        # 执行中取消：取消端点落 cancelled 终态并清暂存（执行器已进入 run，
        # 适配产物已在执行线程内存中，暂存清理不影响本次执行）
        service.cancel_task(user_id, task_id)
        runner.release.set()

        terminal = _wait_terminal(execution, task_id)
        assert terminal.event == "cancelled"
        assert terminal.data["last_seq"] == 1
        # cancelled 终态不被执行段改写（终态落库逻辑与现状一致）
        status = service.get_status(user_id, task_id)
        assert status["status"] == "cancelled"
        assert status["error_code"] is None

    def test_two_tasks_run_concurrently_without_cross_stream(
        self, session_factory, file_store, runtime, execution
    ):
        # 两任务同时执行：屏障确保两个执行体真正并发占用线程池；各自总线
        # 只含本任务事件（meta.task_id / done.result.task_id 互不串流）
        barrier = threading.Barrier(2, timeout=15)
        runner = ScriptedRunner(barrier=barrier)
        first = _prepared(
            session_factory,
            file_store,
            runtime,
            execution,
            runner,
            client_task_id="ct-1",
            login_name="alice",
        )
        second = _prepared(
            session_factory,
            file_store,
            runtime,
            execution,
            runner,
            client_task_id="ct-2",
            login_name="bob",
        )
        service, first_user, first_task = first
        _, second_user, second_task = second

        service.trigger_generation(first_user, first_task, prompt=PROMPT, request_id="r1")
        service.trigger_generation(second_user, second_task, prompt=PROMPT, request_id="r2")

        for task_id in (first_task, second_task):
            terminal = _wait_terminal(execution, task_id)
            assert terminal.event == "done"
        assert len(runner.contexts) == 2

        for task_id in (first_task, second_task):
            events = execution.bus_for(task_id).events_since(0)
            assert [(e.seq, e.event) for e in events] == [(1, "meta"), (2, "done")]
            assert all(e.data["task_id"] == task_id for e in events if e.event == "meta")
            assert all(e.data["result"]["task_id"] == task_id for e in events if e.event == "done")
        # 两任务互不串流的集合级断言 + 双双 completed
        first_events = execution.bus_for(first_task).events_since(0)
        assert {e.data["task_id"] for e in first_events if e.event == "meta"} == {first_task}
        assert service.get_status(first_user, first_task)["status"] == "completed"
        assert service.get_status(second_user, second_task)["status"] == "completed"


class TestTriggerIdempotencySemantics:
    def test_same_task_trigger_while_running_returns_same_payload_once(
        self, session_factory, file_store, runtime, execution
    ):
        runner = ScriptedRunner(blocking=True)
        service, user_id, task_id = _prepared(
            session_factory, file_store, runtime, execution, runner
        )

        first = service.trigger_generation(user_id, task_id, prompt=PROMPT, request_id="r1")
        assert execution.is_running(task_id) is True
        second = service.trigger_generation(user_id, task_id, prompt=PROMPT, request_id="r2")

        # 幂等受理：同一 202 载荷（不派生新版本/新执行）
        assert second == first
        runner.release.set()
        assert _wait_terminal(execution, task_id).event == "done"
        _wait_not_running(execution, task_id)
        assert len(runner.contexts) == 1

    def test_completed_retrigger_rejected_by_terminal_state(
        self, session_factory, file_store, runtime, execution
    ):
        # 主会话裁决 #1：completed 再触发保持 409——"重新执行"走任务重建的
        # restart_version 路径（创建端既有语义），ensure_transition 终态封闭
        runner = ScriptedRunner()
        service, user_id, task_id = _prepared(
            session_factory, file_store, runtime, execution, runner
        )
        service.trigger_generation(user_id, task_id, prompt=PROMPT, request_id="r")
        assert _wait_terminal(execution, task_id).event == "done"

        with pytest.raises(EasyFillError) as exc_info:
            service.trigger_generation(user_id, task_id, prompt=PROMPT, request_id="r2")

        assert exc_info.value.code == CODE_TASK_INVALID_STATE
        assert exc_info.value.status_code == 409
        # 幂等 202 不适用于终态：未派生新执行
        _wait_not_running(execution, task_id)

    def test_stale_generating_without_running_executor_rejected(
        self, session_factory, file_store, runtime, execution
    ):
        # 崩溃遗留形态：状态停在 generating 但执行器不在跑（重启恢复随步骤 6
        # 落地）——generate→generate 非法迁移按 409 拒绝，不误判为幂等命中
        runner = ScriptedRunner()
        service, user_id, task_id = _prepared(
            session_factory, file_store, runtime, execution, runner
        )
        service._tasks.update_status(task_id, status="generating", error_code=None)

        with pytest.raises(EasyFillError) as exc_info:
            service.trigger_generation(user_id, task_id, prompt=PROMPT, request_id="r")

        assert exc_info.value.code == CODE_TASK_INVALID_STATE
        assert exc_info.value.status_code == 409
        assert len(runner.contexts) == 0

    def test_foreign_task_still_forbidden_before_submit(
        self, session_factory, file_store, runtime, execution
    ):
        # 所有权守卫先于受理：他人任务不进入执行服务（防线位置回归锚点）
        runner = ScriptedRunner()
        service, user_id, task_id = _prepared(
            session_factory, file_store, runtime, execution, runner
        )
        bob = _create_user(session_factory, "bob")

        with pytest.raises(EasyFillError) as exc_info:
            service.trigger_generation(bob, task_id, prompt=PROMPT, request_id="r")

        assert exc_info.value.code == CODE_FORBIDDEN
        assert execution.bus_for(task_id) is None
