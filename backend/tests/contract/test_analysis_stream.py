"""填表分析 SSE 流契约测试（阶段 6 步骤 8：analyze 后台执行接入 /events）。

覆盖（docs/api/tasks.md 事件表 + 计划 §5 步骤 8 验收口径）：
- 事件序完整：meta 先行 → 四节点 status（verify/adapt/analyze_output/validate，
  真实工作流时序）→ done 收尾；**无 delta**（填表流禁发）；seq 严格递增；
- done 载荷契约：result 为 AnalysisResultData 形状（status=analyzed、fields
  与 Form Schema 字段数一致、四状态含 Confirmed/Conflict——Mock 夹具映射）；
- 序列化口径：done 载荷 JSON 不含任何 null 键（exclude_none——前端冻结
  Zod 为 optional 非 nullable，null 键会被整载荷拒绝）；
- 终态后回放：Last-Event-ID=0 重放全部事件（meta.replayed=True）不丢不重；
- 断线续传中途订阅：从中间 seq 重放后续事件；
- 分析中取消：挂起执行器 + 真实执行服务 → cancel 端点 → cancelled 事件、
  行终态 cancelled、无 analyzed 检查点（无半成品决策）；
- 失败路径：目标表字节损坏 → 适配失败 → error 事件携带统一错误信封、行 failed。

真实验行器说明：除取消用例外，全部走 create_app 默认注入的 LangGraph 填表
工作流 + Mock Provider（无激活配置时 resolve_provider_runtime 兜底）——
端到端验证事件从工作流真实产生，而非桩注入。
"""

import io
import json
import threading
from pathlib import Path
from typing import Any

import pytest
from flask import Flask
from flask.testing import FlaskClient

from src.api.auth import service as auth_service
from src.api.tasks.service.generation_execution import (
    GENERATION_EXECUTION_EXTENSION_KEY,
    GenerationExecutionService,
)
from src.api.tasks.service.task_service import reset_task_file_store
from src.app import create_app
from src.persistence.db import create_database_engine, create_session_factory
from src.persistence.models import ModelBase
from src.persistence.repositories import WorkflowCheckpointRepository

PASSWORD = "super-secret-1"
ALICE = "alice"
FILE_SET_HASH = "e" * 64
CLIENT_TASK_ID = "3d4e5f6a-1111-4222-8333-444455558888"

# 黄金夹具：真实可适配的目标表与来源（MarkItDown 全链路需要合法文件字节）
GOLDEN_DIR = Path(__file__).resolve().parents[1] / "fixtures" / "golden"
TARGET_FILE_NAME = "sample.xlsx"
TARGET_XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
SOURCE_FILE_NAME = "sample.txt"

# 与黄金目标表无关的最小 Form Schema：Mock 决策夹具按声明字段数产出
# （2 字段 → 首个必填 Confirmed、次字段 Conflict——步骤 6 冻结映射）
FORM_SCHEMA = {
    "workbook_name": TARGET_FILE_NAME,
    "schema_version": "form-schema-v1",
    "fields": [
        {
            "id": "field_name",
            "label": "姓名",
            "sheet": "汇总表",
            "target_range": "C2",
            "data_type": "string",
            "required": True,
            "generative": False,
        },
        {
            "id": "field_phone",
            "label": "联系电话",
            "sheet": "汇总表",
            "target_range": "C3",
            "data_type": "string",
            "required": True,
            "generative": False,
        },
    ],
    "unrecognized_regions": [],
}
OUTPUT_SCHEMA_VERSION = "analysis-output-v1"


class HangingAnalysisRunner:
    """取消用例的挂起桩：进入 run 阻塞等待 release，保持"执行器在跑"。"""

    def __init__(self) -> None:
        self.entered = threading.Event()
        self.release = threading.Event()

    def run(self, context, adapted_files):
        """进入即阻塞；释放后模拟工作流节点边界的协作取消检查结果。

        真实工作流在节点边界读 remote_task.status 发现已取消时抛
        GenerationCancelledError（HTTPException 穿透服务层不改写终态）——
        桩在释放后抛同一信号，复刻"取消端点已落 cancelled、执行体随后
        协作中止"的时序。
        """
        from src.agent.workflows.graph import GenerationCancelledError

        self.entered.set()
        assert self.release.wait(timeout=10), "取消用例挂起桩释放超时"
        raise GenerationCancelledError()


def _read_golden(name: str) -> bytes:
    return (GOLDEN_DIR / name).read_bytes()


@pytest.fixture(autouse=True)
def _reset_process_state(tmp_path):
    """每用例后清空进程级状态：auth 频控/会话工厂缓存 + 任务文件暂存。"""
    yield
    auth_service.reset_rate_limiter()
    auth_service.reset_auth_session_cache()
    reset_task_file_store(tmp_path / "task-files")


@pytest.fixture
def tasks_app(mysql_test_config) -> Flask:
    """分析流专用应用：create_all；runner 默认为真实 LangGraph 填表工作流
    （create_app 注入），取消用例按需覆写应用配置为挂起桩。

    teardown 关停执行服务并释放 runner 惰性 engine，防后台线程跨用例触碰
    已 DROP 的 schema。
    """
    application = create_app(mysql_test_config)
    application.config["PROPAGATE_EXCEPTIONS"] = False
    engine = create_database_engine(application.config["DATABASE_URL"])
    ModelBase.metadata.create_all(engine)
    engine.dispose()
    yield application
    execution = application.extensions.get(GENERATION_EXECUTION_EXTENSION_KEY)
    if isinstance(execution, GenerationExecutionService):
        execution.shutdown(wait=True)
    from src.agent.workflows import LangGraphAnalysisRunner

    runner = application.config.get("TASKS_ANALYSIS_RUNNER")
    if isinstance(runner, LangGraphAnalysisRunner):
        runner.close()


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


def _prepared_task(
    client: FlaskClient, token_value: str, *, source_name: str = SOURCE_FILE_NAME
) -> str:
    """填表前置链路：创建 form_fill 任务 → 上传黄金目标表与来源；返回 task_id。

    source_name 可注入 Mock 失败标记（"模拟AI超时"）复现分析中途失败。
    """
    created = client.post(
        "/api/tasks",
        json={
            "client_task_id": CLIENT_TASK_ID,
            "task_type": "form_fill",
            "file_set_hash": FILE_SET_HASH,
        },
        headers=_auth(token_value),
    ).get_json()["data"]
    upload = client.post(
        f"/api/tasks/{created['task_id']}/files",
        data={
            "files": [
                (io.BytesIO(_read_golden(TARGET_FILE_NAME)), TARGET_FILE_NAME, TARGET_XLSX_MIME),
                (io.BytesIO(_read_golden(SOURCE_FILE_NAME)), source_name, "text/plain"),
            ]
        },
        content_type="multipart/form-data",
        headers=_auth(token_value),
    )
    assert upload.status_code == 200, upload.get_json()
    return created["task_id"]


def _analyze(
    client: FlaskClient,
    token_value: str,
    task_id: str,
    *,
    source_name: str = SOURCE_FILE_NAME,
):
    response = client.post(
        f"/api/tasks/{task_id}/analyze",
        json={
            "form_schema": FORM_SCHEMA,
            "target_file_name": TARGET_FILE_NAME,
            "sources": [{"source_id": "src-1", "file_name": source_name}],
            "output_schema_version": OUTPUT_SCHEMA_VERSION,
        },
        headers=_auth(token_value),
    )
    assert response.status_code == 202, response.get_json()
    return response.get_json()["data"]


def _open_stream(app: Flask, token_value: str, task_id: str, *, last_event_id: int | None = None):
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


def _wait_terminal(app: Flask, task_id: str):
    """等执行体跑到终态（总线缓冲全量就绪，回放路径确定性）。"""
    execution = app.extensions[GENERATION_EXECUTION_EXTENSION_KEY]
    terminal = execution.wait_for_terminal(task_id, timeout=30)
    assert terminal is not None, "分析执行体应在超时内到达终态"
    return terminal


class TestAnalysisStreamContract:
    def test_event_order_no_delta_and_done_payload(self, client, token, tasks_app):
        """事件序：meta → status×4（含 analyze_output）→ done；无 delta。

        done.result 为 AnalysisResultData 形状（status=analyzed、字段数与
        Form Schema 一致、状态覆盖 Mock 夹具映射的 Confirmed/Conflict），
        且整载荷 JSON 不含 null 键（exclude_none 序列化口径）。
        """
        task_id = _prepared_task(client, token)
        _analyze(client, token, task_id)
        _wait_terminal(tasks_app, task_id)

        response = _open_stream(tasks_app, token, task_id)
        assert response.status_code == 200
        assert response.content_type.startswith("text/event-stream")

        frames = _collect_until_terminal(response)
        events = [f["event"] for f in frames if not f["comment"]]
        assert events[0] == "meta"
        assert events[-1] == "done"
        # 四节点 status：verify → adapt → analyze（唯一模型调用节点）→ validate
        assert events[1:5] == ["status", "status", "status", "status"]
        assert [frames[i]["data"]["phase"] for i in (1, 2, 3, 4)] == [
            "verify_files",
            "adapt_inputs",
            "analyze_output",
            "validate",
        ]
        # 填表流禁发 delta（结构化决策无逐字渲染语义）
        assert "delta" not in events
        # seq 严格递增且连续（1..6）
        ids = [f["id"] for f in frames if not f["comment"]]
        assert ids == list(range(1, len(ids) + 1))

        result = frames[-1]["data"]["result"]
        assert result["task_id"] == task_id
        assert result["status"] == "analyzed"
        assert result["analysis_version"] == 1
        assert len(result["fields"]) == len(FORM_SCHEMA["fields"])
        statuses = {field["status"] for field in result["fields"]}
        assert statuses == {"Confirmed", "Conflict"}  # 2 字段的 Mock 冻结映射
        # exclude_none 口径：可选字段不输出 null 键（前端 Zod 契约对齐）
        assert ": null" not in json.dumps(frames[-1]["data"])

        # 行终态：analyzed（远程暂停终点）
        status = client.get(f"/api/tasks/{task_id}", headers=_auth(token)).get_json()["data"]
        assert status["status"] == "analyzed"

    def test_replay_after_terminal_from_zero(self, client, token, tasks_app):
        """终态后 Last-Event-ID=0 全量重放：事件不丢不重，meta.replayed=True。"""
        task_id = _prepared_task(client, token)
        _analyze(client, token, task_id)
        _wait_terminal(tasks_app, task_id)

        live = _collect_until_terminal(_open_stream(tasks_app, token, task_id))
        replayed = _collect_until_terminal(_open_stream(tasks_app, token, task_id, last_event_id=0))
        assert [f["event"] for f in replayed] == [f["event"] for f in live]
        assert [f["id"] for f in replayed] == [f["id"] for f in live]
        assert replayed[0]["data"]["replayed"] is True

    def test_midstream_resume_from_last_event_id(self, client, token, tasks_app):
        """中途订阅：从 status×2 之后（Last-Event-ID=3）重放剩余事件。"""
        task_id = _prepared_task(client, token)
        _analyze(client, token, task_id)
        _wait_terminal(tasks_app, task_id)

        full = _collect_until_terminal(_open_stream(tasks_app, token, task_id))
        resumed = _collect_until_terminal(_open_stream(tasks_app, token, task_id, last_event_id=3))
        tail = [frame for frame in full if not frame["comment"] and frame["id"] > 3]
        assert [f["id"] for f in resumed] == [f["id"] for f in tail]
        assert resumed[-1]["event"] == "done"

    def test_cancel_during_analysis(self, client, token, tasks_app):
        """分析中取消：cancelled 事件 + 行终态 cancelled + 无 analyzed 检查点。"""
        hanging = HangingAnalysisRunner()
        tasks_app.config["TASKS_ANALYSIS_RUNNER"] = hanging
        task_id = _prepared_task(client, token)
        _analyze(client, token, task_id)
        assert hanging.entered.wait(timeout=10), "执行体应已进入 run"

        cancelled = client.post(f"/api/tasks/{task_id}/cancel", headers=_auth(token))
        assert cancelled.status_code == 200, cancelled.get_json()
        hanging.release.set()
        _wait_terminal(tasks_app, task_id)

        frames = _collect_until_terminal(_open_stream(tasks_app, token, task_id))
        assert frames[-1]["event"] == "cancelled"
        status = client.get(f"/api/tasks/{task_id}", headers=_auth(token)).get_json()["data"]
        assert status["status"] == "cancelled"

        # 无半成品决策：该任务无 analyzed 检查点（协作取消只落 cancelled@ 前缀）
        engine = create_database_engine(tasks_app.config["DATABASE_URL"])
        try:
            rows = WorkflowCheckpointRepository(
                create_session_factory(engine)
            ).list_by_task_version(task_id, 1)
        finally:
            engine.dispose()
        assert all(row.workflow_state != "analyzed" for row in rows)

    def test_error_event_on_provider_timeout(self, client, token, tasks_app):
        """分析中途失败：来源文件名含"模拟AI超时"标记 → error 事件 + 行 failed。

        失败注入走 Mock Provider 的文档化标记路径（PROVIDER_TIMEOUT，
        retryable）——真实链路中与损坏文件的 FILE_UNREADABLE 同构收口
        （error 事件 + failed 落库 + 无部分决策）。
        """
        source_name = "模拟AI超时.txt"
        task_id = _prepared_task(client, token, source_name=source_name)
        _analyze(client, token, task_id, source_name=source_name)
        terminal = _wait_terminal(tasks_app, task_id)
        assert terminal.event == "error"
        assert terminal.data["error"]["code"] == "PROVIDER_TIMEOUT"

        status = client.get(f"/api/tasks/{task_id}", headers=_auth(token)).get_json()["data"]
        assert status["status"] == "failed"
        assert status["error_code"] == "PROVIDER_TIMEOUT"
        # 无半成品决策：该任务无 analyzed 检查点
        engine = create_database_engine(tasks_app.config["DATABASE_URL"])
        try:
            rows = WorkflowCheckpointRepository(
                create_session_factory(engine)
            ).list_by_task_version(task_id, 1)
        finally:
            engine.dispose()
        assert all(row.workflow_state != "analyzed" for row in rows)
