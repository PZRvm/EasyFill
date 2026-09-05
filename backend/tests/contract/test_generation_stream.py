"""SSE 事件流端点契约测试（SSE 流式改造批次步骤 5）。

覆盖（docs/api/tasks.md 事件表冻结口径）：
- 事件序完整：meta 先行、verify/adapt/generate 三节点 status 先于 delta、
  validate status 在 delta 之后（真实工作流时序——计划示意"status×4→delta"
  中的 validate 节点实际位于模型调用之后）、done 收尾；seq 严格递增；
- 断开重连续传：Last-Event-ID 语义下不丢不重（合并两段连接的 id 序列为
  连续区间 1..N）；越界游标 → GENERATION_INTERRUPTED 关流；
- 心跳：无事件期间出现 `: ping` 注释行（不占 seq）；
- 归属守卫：他人任务 403、不存在 404（开流前普通 JSON 信封）；
- 未触发先订阅：订阅等待中收到后续全部事件；
- 失败路径：error 事件携带统一错误信封后连接关闭；
- 重启恢复语义：任务终态但进程内无总线（服务重启）→ GENERATION_INTERRUPTED。

桩说明：StreamingFakeRunner 经 event_sink 复刻工作流事件序（契约层验证
转发语义）；真实工作流的事件产生由 integration/test_generation_workflow.py
与 unit/test_generation_event_sink.py 锁定。
"""

import io
import json
import threading
from typing import Any

import pytest
from flask import Flask
from flask.testing import FlaskClient

from src.agent.workflows.state import WorkflowRunContext  # noqa: F401  # 类型注释用
from src.api.auth import service as auth_service
from src.api.tasks.service.generation_execution import (
    GENERATION_EXECUTION_EXTENSION_KEY,
    GenerationExecutionService,
)
from src.api.tasks.service.task_service import (
    GenerationContext,
    GenerationOutput,
    build_artifact_meta,
    reset_task_file_store,
)
from src.app import create_app
from src.errors import CODE_PROVIDER_TIMEOUT, EasyFillError
from src.persistence.db import create_database_engine
from src.persistence.models import ModelBase

PASSWORD = "super-secret-1"
ALICE = "alice"
BOB = "bob"
PROMPT = "请基于来源材料生成一份奖学金申请说明"
FILE_SET_HASH = "c" * 64
CLIENT_TASK_ID = "0b1b2c3d-1111-4222-8333-444455556666"

# 测试期心跳间隔（秒）：真实 15s 太慢，缩短到足以稳定观察 ping 又不让用例抖动
TEST_HEARTBEAT_SECONDS = 0.05

# 流式桩的确定性产物（切块拼接 == 全文，供 delta 累积断言）
STREAM_CHUNKS = ["# 流式契约结果\n", "第一段正文。\n", "第二段正文。\n"]


class StreamingFakeRunner:
    """流式契约桩：经 event_sink 复刻工作流事件序（status 真实时序 + 切块 delta）。

    - ``block_after_delta``：发布第 N 条 delta 后阻塞等待 release（续传/心跳
      用例的确定性手段；None = 不阻塞）；
    - ``block_before_any``：进入 run 即阻塞（心跳用例：订阅后只有 meta）；
    - ``fail_with``：抛出指定 EasyFillError（失败路径用例）。
    """

    def __init__(
        self,
        *,
        block_after_delta: int | None = None,
        block_before_any: bool = False,
        fail_with: EasyFillError | None = None,
    ) -> None:
        self.block_after_delta = block_after_delta
        self.block_before_any = block_before_any
        self.fail_with = fail_with
        self.entered = threading.Event()
        self.blocked = threading.Event()
        self.release = threading.Event()
        self.contexts: list[GenerationContext] = []

    def run(self, context, adapted_files) -> GenerationOutput:
        self.contexts.append(context)
        self.entered.set()
        if self.block_before_any:
            self.blocked.set()
            assert self.release.wait(timeout=10), "心跳用例阻塞超时"
        if self.fail_with is not None:
            raise self.fail_with
        sink = context.event_sink
        assert sink is not None, "触发链路必须注入 event_sink（步骤 4 接线）"
        # 模型调用前三节点（真实时序：verify → adapt → generate 进入）
        for phase in ("verify_files", "adapt_inputs", "generate_output"):
            sink("status", {"phase": phase, "started_at": "2026-09-05T22:00:00+08:00"})
        published = 0
        for chunk in STREAM_CHUNKS:
            if self.block_after_delta is not None and published >= self.block_after_delta:
                self.blocked.set()
                assert self.release.wait(timeout=10), "续传用例阻塞超时"
            sink("delta", {"text": chunk})
            published += 1
        # validate 节点在模型调用之后（真实时序）
        sink("status", {"phase": "validate", "started_at": "2026-09-05T22:00:01+08:00"})
        markdown = "".join(STREAM_CHUNKS)
        return GenerationOutput(markdown=markdown, artifact_meta=build_artifact_meta(markdown))


@pytest.fixture(autouse=True)
def _reset_process_state(tmp_path):
    """每用例后清空进程级状态：auth 频控/会话工厂缓存 + 任务文件暂存。"""
    yield
    auth_service.reset_rate_limiter()
    auth_service.reset_auth_session_cache()
    reset_task_file_store(tmp_path / "task-files")


@pytest.fixture
def tasks_app(mysql_test_config) -> Flask:
    """SSE 专用应用：缩短心跳 + create_all；runner 由用例按需覆写应用配置。

    teardown 关停应用级生成执行服务，防止后台线程跨用例触碰已 DROP 的 schema。
    """
    application = create_app(mysql_test_config)
    application.config["PROPAGATE_EXCEPTIONS"] = False
    application.config["TASKS_SSE_HEARTBEAT_SECONDS"] = TEST_HEARTBEAT_SECONDS
    application.config["TASKS_GENERATION_RUNNER"] = StreamingFakeRunner()
    engine = create_database_engine(application.config["DATABASE_URL"])
    ModelBase.metadata.create_all(engine)
    engine.dispose()
    yield application
    execution = application.extensions.get(GENERATION_EXECUTION_EXTENSION_KEY)
    if isinstance(execution, GenerationExecutionService):
        execution.shutdown(wait=True)


@pytest.fixture
def client(tasks_app: Flask) -> FlaskClient:
    return tasks_app.test_client()


@pytest.fixture
def token(client: FlaskClient) -> str:
    body = client.post(
        "/api/auth/register", json={"login_name": ALICE, "password": PASSWORD}
    ).get_json()
    return body["data"]["token"]


def _auth(token_value: str | None) -> dict:
    return {"Authorization": f"Bearer {token_value}"} if token_value else {}


def _prepared_task(client: FlaskClient, token_value: str) -> str:
    """生成前置链路：创建（带提示词）→ 上传一份文本；返回 task_id。"""
    created = client.post(
        "/api/tasks",
        json={
            "client_task_id": CLIENT_TASK_ID,
            "task_type": "generate",
            "file_set_hash": FILE_SET_HASH,
            "prompt": PROMPT,
        },
        headers=_auth(token_value),
    ).get_json()["data"]
    upload = client.post(
        f"/api/tasks/{created['task_id']}/files",
        data={"files": [(io.BytesIO("奖学金申请材料内容".encode()), "材料.txt", "text/plain")]},
        content_type="multipart/form-data",
        headers=_auth(token_value),
    )
    assert upload.status_code == 200, upload.get_json()
    return created["task_id"]


def _trigger(client: FlaskClient, token_value: str, task_id: str):
    response = client.post(
        f"/api/tasks/{task_id}/generate", json={"prompt": PROMPT}, headers=_auth(token_value)
    )
    assert response.status_code == 202, response.get_json()
    return response.get_json()["data"]


def _open_stream(
    app: Flask,
    token_value: str,
    task_id: str,
    *,
    last_event_id: int | None = None,
):
    """打开 SSE 连接（独立 test client；流式响应逐块消费由调用方驱动）。"""
    headers = _auth(token_value)
    headers["Accept"] = "text/event-stream"
    if last_event_id is not None:
        headers["Last-Event-ID"] = str(last_event_id)
    stream_client = app.test_client()
    return stream_client.get(f"/api/tasks/{task_id}/events", headers=headers, buffered=False)


def _parse_frame(block: str) -> dict[str, Any]:
    """解析一个 SSE 事件块（event/id/data 或 `: comment` 心跳）。"""
    if block.startswith(":"):
        return {"comment": True, "text": block}
    frame: dict[str, Any] = {"comment": False, "event": None, "id": None, "data": None}
    data_lines: list[str] = []
    for line in block.split("\n"):
        if line.startswith("event: "):
            frame["event"] = line[len("event: ") :]
        elif line.startswith("id: "):
            frame["id"] = int(line[len("id: ") :])
        elif line.startswith("data: "):
            data_lines.append(line[len("data: ") :])
    if data_lines:
        frame["data"] = json.loads("\n".join(data_lines))
    return frame


def _iter_frames(response, *, max_frames: int = 500):
    """逐块消费流式响应并产出解析后的事件帧（防呆上限避免失控迭代）。"""
    buffer = ""
    produced = 0
    for chunk in response.response:
        buffer += chunk.decode("utf-8")
        while "\n\n" in buffer:
            block, buffer = buffer.split("\n\n", 1)
            if block:
                produced += 1
                assert produced <= max_frames, "流式响应帧数超出防呆上限"
                yield _parse_frame(block)


def _collect_until_terminal(response) -> list[dict[str, Any]]:
    """收集全部帧直到终态事件（done/error/cancelled）后流关闭。"""
    frames: list[dict[str, Any]] = []
    for frame in _iter_frames(response):
        frames.append(frame)
        if not frame["comment"] and frame["event"] in {"done", "error", "cancelled"}:
            break
    return frames


# ============================================================================
# 响应形状与事件序
# ============================================================================


class TestSseResponseShape:
    def test_headers_and_full_event_order(self, client, token, tasks_app):
        """触发后订阅：响应头 + 回放（meta.replayed=True）+ 事件序完整。"""
        task_id = _prepared_task(client, token)
        _trigger(client, token, task_id)
        # 等执行体跑到终态（总线缓冲全量就绪，回放路径确定性）
        execution = tasks_app.extensions[GENERATION_EXECUTION_EXTENSION_KEY]
        assert execution.wait_for_terminal(task_id, timeout=10) is not None

        response = _open_stream(tasks_app, token, task_id)

        assert response.status_code == 200
        assert response.content_type.startswith("text/event-stream")
        assert response.headers["Cache-Control"] == "no-cache"
        assert response.headers["X-Accel-Buffering"] == "no"

        frames = _collect_until_terminal(response)
        events = [f["event"] for f in frames if not f["comment"]]
        # 真实时序：meta → verify/adapt/generate status → delta×3 → validate status → done
        assert events[0] == "meta"
        assert events[-1] == "done"
        assert events[1:4] == ["status", "status", "status"]
        assert [frames[i]["data"]["phase"] for i in (1, 2, 3)] == [
            "verify_files",
            "adapt_inputs",
            "generate_output",
        ]
        assert events[4:7] == ["delta", "delta", "delta"]
        assert events[7] == "status"
        assert frames[7]["data"]["phase"] == "validate"
        # seq 严格递增且连续（1..9）
        ids = [f["id"] for f in frames if not f["comment"]]
        assert ids == list(range(1, len(ids) + 1))
        # 订阅时事件已缓冲：回放批次的 meta 覆写 replayed=True
        assert frames[0]["data"]["replayed"] is True
        assert frames[0]["data"]["task_id"] == task_id
        # delta 累积 == done 全文（utf-8 原样，无 \uXXXX 转义）
        accumulated = "".join(frames[i]["data"]["text"] for i in (4, 5, 6))
        assert accumulated == "".join(STREAM_CHUNKS)
        assert frames[-1]["data"]["result"]["markdown"] == accumulated

    def test_subscribe_before_trigger_receives_all_events(
        self, client, token, tasks_app, monkeypatch
    ):
        """未触发先订阅：订阅进入等待后触发，收到全部事件且序完整。

        线程模型：流式响应必须由打开它的线程消费（stream_with_context 的
        上下文经 contextvars 跟线程绑定，跨线程迭代会 LookupError），因此
        触发请求放后台线程（独立 test client，与 integration 测试的跨线程
        POST 模式一致）。monkeypatch 握手保证触发确定发生在订阅进入等待
        之后：wait_for_bus 首次被调用即视为订阅已就位。
        """
        task_id = _prepared_task(client, token)
        response = _open_stream(tasks_app, token, task_id)

        original_wait_for_bus = GenerationExecutionService.wait_for_bus
        subscribed = threading.Event()

        def _spy_wait_for_bus(self, task_id, *, timeout):
            subscribed.set()
            return original_wait_for_bus(self, task_id, timeout=timeout)

        monkeypatch.setattr(GenerationExecutionService, "wait_for_bus", _spy_wait_for_bus)

        def _do_trigger() -> None:
            assert subscribed.wait(timeout=5), "订阅未在超时内进入等待"
            with tasks_app.test_client() as trigger_client:
                _trigger(trigger_client, token, task_id)

        worker = threading.Thread(target=_do_trigger)
        worker.start()
        try:
            frames: list[dict[str, Any]] = []
            for frame in _iter_frames(response):
                frames.append(frame)
                if not frame["comment"] and frame["event"] in {"done", "error", "cancelled"}:
                    break
        finally:
            worker.join(timeout=15)
            response.close()
        assert not worker.is_alive(), "触发线程未退出"

        events = [f["event"] for f in frames if not f["comment"]]
        assert events[0] == "meta"
        assert events[-1] == "done"
        ids = [f["id"] for f in frames if not f["comment"]]
        assert ids == list(range(1, len(ids) + 1))
        # replayed 标记语义：订阅方拿到总线时 meta 已入缓冲（执行体注册即发），
        # 即使连接建立早于触发，meta 仍经回放批次到达（replayed=True 诚实反映
        # 投递来源）；此处只断言"先订阅也能收全事件序"，True/False 不作断言。
        first_event = next(f for f in frames if not f["comment"])
        assert first_event["event"] == "meta"


# ============================================================================
# 断线续传与心跳
# ============================================================================


class TestSseResumeAndHeartbeat:
    def test_last_event_id_resume_no_loss_no_dup(self, client, token, tasks_app):
        """断开重连：合并两段连接的 id 序列为连续区间（不丢不重）。"""
        runner = StreamingFakeRunner(block_after_delta=2)
        tasks_app.config["TASKS_GENERATION_RUNNER"] = runner
        task_id = _prepared_task(client, token)
        _trigger(client, token, task_id)
        # 等桩发布到第 2 条 delta 后阻塞（meta+status×3+delta×2 共 6 条已入缓冲）
        assert runner.blocked.wait(timeout=10), "流式桩未进入阻塞点"

        first = _open_stream(tasks_app, token, task_id)
        first_frames: list[dict[str, Any]] = []
        for frame in _iter_frames(first):
            first_frames.append(frame)
            if not frame["comment"] and frame["id"] is not None and frame["id"] >= 6:
                break
        first.close()  # 模拟客户端断开

        # 重连：携带最后收到的 id；随后放行桩，delta3 + validate + done 经实时转发到达
        resumed = _open_stream(tasks_app, token, task_id, last_event_id=6)
        runner.release.set()
        resumed_frames = _collect_until_terminal(resumed)

        combined = [f["id"] for f in first_frames + resumed_frames if not f["comment"]]
        assert combined == list(range(1, 10)), f"续传不丢不重失败: {combined}"
        assert [f["event"] for f in resumed_frames if not f["comment"]] == [
            "delta",
            "status",
            "done",
        ]

    def test_last_event_id_out_of_range_interrupted(self, client, token, tasks_app):
        """越界游标（大于总线最后 seq）：GENERATION_INTERRUPTED 后关流。"""
        task_id = _prepared_task(client, token)
        _trigger(client, token, task_id)
        execution = tasks_app.extensions[GENERATION_EXECUTION_EXTENSION_KEY]
        terminal = execution.wait_for_terminal(task_id, timeout=10)
        assert terminal is not None

        response = _open_stream(tasks_app, token, task_id, last_event_id=9999)
        frames = _collect_until_terminal(response)
        assert len(frames) == 1
        assert frames[0]["event"] == "error"
        assert frames[0]["data"]["error"]["code"] == "GENERATION_INTERRUPTED"
        assert frames[0]["data"]["error"]["retryable"] is True

    def test_heartbeat_ping_when_idle(self, client, token, tasks_app):
        """无事件期间出现 `: ping` 心跳注释行（不占 seq、无 id）。"""
        runner = StreamingFakeRunner(block_before_any=True)
        tasks_app.config["TASKS_GENERATION_RUNNER"] = runner
        task_id = _prepared_task(client, token)
        _trigger(client, token, task_id)
        assert runner.blocked.wait(timeout=10), "心跳桩未进入阻塞"

        response = _open_stream(tasks_app, token, task_id)
        seen_events: list[dict[str, Any]] = []
        seen_ping = False
        for frame in _iter_frames(response):
            if frame["comment"]:
                seen_ping = True
                break
            seen_events.append(frame)
        try:
            assert seen_ping, "空闲期未观察到心跳注释行"
            # 心跳前只有 meta（桩阻塞在发布任何 sink 事件之前）
            assert [f["event"] for f in seen_events] == ["meta"]
        finally:
            runner.release.set()
            response.close()


# ============================================================================
# 失败路径与归属守卫
# ============================================================================


class TestSseFailureAndOwnership:
    def test_error_event_closes_stream(self, client, token, tasks_app):
        """执行失败：error 帧携带统一错误信封后连接关闭。"""
        tasks_app.config["TASKS_GENERATION_RUNNER"] = StreamingFakeRunner(
            fail_with=EasyFillError(
                CODE_PROVIDER_TIMEOUT, "Provider 请求超时", status_code=504, retryable=True
            )
        )
        task_id = _prepared_task(client, token)
        _trigger(client, token, task_id)

        response = _open_stream(tasks_app, token, task_id)
        frames = _collect_until_terminal(response)
        events = [f["event"] for f in frames if not f["comment"]]
        assert events == ["meta", "error"]
        error_frame = frames[-1]
        assert error_frame["data"]["error"]["code"] == "PROVIDER_TIMEOUT"
        assert error_frame["data"]["error"]["retryable"] is True
        assert error_frame["data"]["last_seq"] == 1

    def test_non_owner_forbidden_and_missing_not_found(self, client, token, tasks_app):
        """归属守卫在开流前：他人任务 403、不存在 404（普通 JSON 信封）。"""
        task_id = _prepared_task(client, token)
        bob_client = tasks_app.test_client()
        bob_token = bob_client.post(
            "/api/auth/register", json={"login_name": BOB, "password": PASSWORD}
        ).get_json()["data"]["token"]

        forbidden = _open_stream(tasks_app, bob_token, task_id)
        assert forbidden.status_code == 403
        assert forbidden.get_json()["error"]["code"] == "FORBIDDEN"

        missing = _open_stream(tasks_app, token, "0" * 32)
        assert missing.status_code == 404
        assert missing.get_json()["error"]["code"] == "TASK_NOT_FOUND"

    def test_terminal_without_bus_after_restart_interrupted(
        self, client, token, tasks_app, mysql_test_config
    ):
        """服务重启语义：任务终态但新进程无总线 → GENERATION_INTERRUPTED。"""
        task_id = _prepared_task(client, token)
        _trigger(client, token, task_id)
        execution = tasks_app.extensions[GENERATION_EXECUTION_EXTENSION_KEY]
        assert execution.wait_for_terminal(task_id, timeout=10) is not None
        status = client.get(f"/api/tasks/{task_id}", headers=_auth(token)).get_json()["data"]
        assert status["status"] == "completed"

        # 模拟重启：同库新 app 实例（执行服务/总线登记表为空）
        restarted = create_app(mysql_test_config)
        restarted.config["PROPAGATE_EXCEPTIONS"] = False
        restarted.config["TASKS_SSE_HEARTBEAT_SECONDS"] = TEST_HEARTBEAT_SECONDS
        try:
            response = _open_stream(restarted, token, task_id)
            frames = _collect_until_terminal(response)
            assert len(frames) == 1
            assert frames[0]["event"] == "error"
            assert frames[0]["data"]["error"]["code"] == "GENERATION_INTERRUPTED"
        finally:
            restarted_execution = restarted.extensions.get(GENERATION_EXECUTION_EXTENSION_KEY)
            if isinstance(restarted_execution, GenerationExecutionService):
                restarted_execution.shutdown(wait=True)
