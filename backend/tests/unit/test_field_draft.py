"""field-draft 契约与端到端行为测试（风险字段 AI 草稿批次步骤 1/2）。

- 步骤 1 冻结形状：受理/请求/结果 DTO 的键形与上限（下方前三个测试类，保留）；
- 步骤 2 行为矩阵（夹具风格参照 tests/contract/test_analysis_flow.py 与
  test_analysis_stream.py：真实 create_app + 独立 MySQL schema + LangGraph
  填表工作流 + Mock Provider 端到端驱动，仲裁用例经 monkeypatch 挂起
  Mock 的流式方法获得确定性"在跑"停留）：
  - 守卫矩阵：非 form_fill / 非 analyzed / field_id 未命中 / 空批次 / 超 8 文件；
  - 受理与事件帧序：202 载荷 + meta→status(adapt_inputs)→status(generate_output)
    →delta×N→done；错误路径 error 帧且任务状态保持 analyzed；
  - 并发仲裁：同字段幂等同 202 载荷（同 request_id）、异字段 409
    （reason=field_draft_in_progress）；
  - 零持久化：workflow_checkpoint 行数不变、TaskFileStore 无残留、
    remote_task 状态与 error_code 不变；
  - 重复触发：完成后可再次受理（无状态残留，总线整体替换为新流）；
  - bailian 操作段规则：field_draft 规则进 JSON 模式提示且 analyze/generate
    既有规则文本零改动。
"""

import io
import json
import threading
from pathlib import Path
from typing import Any

import httpx
import pytest
from flask import Flask
from flask.testing import FlaskClient
from pydantic import BaseModel, ValidationError

from src.agent.providers.auth.api_key import ApiKeyMaterial
from src.agent.providers.bailian import BailianProvider
from src.agent.providers.base import StreamFinal
from src.agent.providers.mock import MockProvider
from src.api.auth import service as auth_service
from src.api.tasks.schema.analysis import ANALYSIS_OUTPUT_SCHEMA_VERSION
from src.api.tasks.schema.field_draft import (
    FIELD_DRAFT_MAX_TEXT_LENGTH,
    FieldDraftAcceptedData,
    FieldDraftModelOutput,
    FieldDraftRequest,
    FieldDraftResultData,
)
from src.api.tasks.service.generation_execution import (
    GENERATION_EXECUTION_EXTENSION_KEY,
    GenerationExecutionService,
)
from src.api.tasks.service.task_service import (
    get_task_file_store,
    reset_task_file_store,
)
from src.app import create_app
from src.persistence.db import create_database_engine, create_session_factory
from src.persistence.models import ModelBase
from src.persistence.repositories import WorkflowCheckpointRepository


class TestFieldDraftRequest:
    def test_minimal_valid_request(self):
        """最小合法请求：只带 field_id（约束均可空——客户端 Form Schema 可能没有）。"""
        parsed = FieldDraftRequest.model_validate({"field_id": "field-信息汇总-A2"})
        assert parsed.field_id == "field-信息汇总-A2"
        assert parsed.max_length is None
        assert parsed.data_type is None
        assert parsed.generative is None

    def test_full_request_with_constraints(self):
        """完整约束形状：max_length/data_type/generative 全携带。"""
        parsed = FieldDraftRequest.model_validate(
            {
                "field_id": "field-申请表-B16",
                "max_length": 300,
                "data_type": "string",
                "generative": True,
            }
        )
        assert parsed.max_length == 300
        assert parsed.data_type == "string"
        assert parsed.generative is True

    @pytest.mark.parametrize(
        "payload",
        [
            # extra=forbid：多余键拒绝（防请求形状漂移）
            {"field_id": "f1", "instruction": "帮我写得漂亮点"},
            # field_id 空串 / 超长
            {"field_id": ""},
            {"field_id": "f" * 65},
            # max_length 越界（1—2000 与 DEC-005 同源）
            {"field_id": "f1", "max_length": 0},
            {"field_id": "f1", "max_length": FIELD_DRAFT_MAX_TEXT_LENGTH + 1},
            # data_type 取值域外
            {"field_id": "f1", "data_type": "text"},
        ],
    )
    def test_invalid_shapes_rejected(self, payload):
        with pytest.raises(ValidationError):
            FieldDraftRequest.model_validate(payload)


class TestFieldDraftAcceptedData:
    def test_valid_accepted_payload(self):
        parsed = FieldDraftAcceptedData.model_validate(
            {
                "task_id": "t-1",
                "field_id": "f-1",
                "request_id": "req-1",
                "stream_path": "/api/tasks/t-1/events",
            }
        )
        assert parsed.stream_path.endswith("/events")

    def test_extra_keys_rejected(self):
        with pytest.raises(ValidationError):
            FieldDraftAcceptedData.model_validate(
                {
                    "task_id": "t-1",
                    "field_id": "f-1",
                    "request_id": "req-1",
                    "stream_path": "/api/tasks/t-1/events",
                    "status": "analyzing",
                }
            )


class TestFieldDraftResultData:
    def test_valid_result_bounds(self):
        parsed = FieldDraftResultData.model_validate(
            {"task_id": "t-1", "field_id": "f-1", "draft_text": "依据材料的草稿"}
        )
        assert parsed.draft_text == "依据材料的草稿"

    def test_empty_and_oversize_draft_rejected(self):
        """draft_text 1..2000：空草稿与超限草稿都拒绝（零产出与越界同非法）。"""
        base = {"task_id": "t-1", "field_id": "f-1"}
        with pytest.raises(ValidationError):
            FieldDraftResultData.model_validate({**base, "draft_text": ""})
        with pytest.raises(ValidationError):
            FieldDraftResultData.model_validate(
                {**base, "draft_text": "x" * (FIELD_DRAFT_MAX_TEXT_LENGTH + 1)}
            )


# ============================================================================
# 端到端行为测试（步骤 2）：夹具与前置链路
# ============================================================================

PASSWORD = "super-secret-1"
ALICE = "alice"
FILE_SET_HASH = "a" * 64
CLIENT_TASK_ID = "7a8b9c0d-1111-4222-8333-444455551234"

# 黄金夹具：真实可适配的目标表与来源（分析链路走 MarkItDown 全链路）
GOLDEN_DIR = Path(__file__).resolve().parents[1] / "fixtures" / "golden"
TARGET_FILE_NAME = "sample.xlsx"
TARGET_XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
SOURCE_FILE_NAME = "sample.txt"

# 2 字段 Form Schema：Mock 决策映射为 field_name=Confirmed、field_phone=Conflict
# （两字段均命中检查点——草稿守卫按"字段存在于决策"放行，不限状态）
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

# router 层固定脱敏文案（与 router.INVALID_TASK_REQUEST_MESSAGE 同值的冻结字符串）
SANITIZED_REQUEST_MESSAGE = "请求参数无效：任务参数不符合要求"
FIELD_DRAFT_REQUEST_REQUIRED_MESSAGE = "请求参数无效：必须携带 request 表单域"


def _read_golden(name: str) -> bytes:
    return (GOLDEN_DIR / name).read_bytes()


@pytest.fixture(autouse=True)
def _reset_process_state(tmp_path):
    """每用例后清空进程级状态：auth 频控/会话缓存 + 任务文件暂存。

    草稿在跑登记不再需要清理：登记随 GenerationExecutionService 实例（app 级）
    存亡，每用例的 tasks_app 各建新实例，天然隔离（审查修复 L3）。
    """
    yield
    auth_service.reset_rate_limiter()
    auth_service.reset_auth_session_cache()
    reset_task_file_store(tmp_path / "task-files")


@pytest.fixture
def tasks_app(mysql_test_config) -> Flask:
    """field-draft 专用应用：create_all；runner 为真实 LangGraph 填表工作流
    （create_app 注入），前置链路经 Mock Provider 确定性到达 analyzed。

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


def _error_of(response) -> dict:
    body = response.get_json()
    assert body["error"] is not None, body
    return body["error"]


def _task_status(client: FlaskClient, token_value: str, task_id: str) -> dict:
    return client.get(f"/api/tasks/{task_id}", headers=_auth(token_value)).get_json()["data"]


def _prepared_analyzed_task(client: FlaskClient, token_value: str) -> str:
    """field-draft 前置链路：建 form_fill 任务 → 上传黄金目标表与来源 → analyze
    到达 analyzed（真实验行器 + Mock Provider 确定性决策）。"""
    created = client.post(
        "/api/tasks",
        json={
            "client_task_id": CLIENT_TASK_ID,
            "task_type": "form_fill",
            "file_set_hash": FILE_SET_HASH,
        },
        headers=_auth(token_value),
    ).get_json()["data"]
    task_id = created["task_id"]
    upload = client.post(
        f"/api/tasks/{task_id}/files",
        data={
            "files": [
                (io.BytesIO(_read_golden(TARGET_FILE_NAME)), TARGET_FILE_NAME, TARGET_XLSX_MIME),
                (io.BytesIO(_read_golden(SOURCE_FILE_NAME)), SOURCE_FILE_NAME, "text/plain"),
            ]
        },
        content_type="multipart/form-data",
        headers=_auth(token_value),
    )
    assert upload.status_code == 200, upload.get_json()
    analyze = client.post(
        f"/api/tasks/{task_id}/analyze",
        json={
            "form_schema": FORM_SCHEMA,
            "target_file_name": TARGET_FILE_NAME,
            "sources": [{"source_id": "src-1", "file_name": SOURCE_FILE_NAME}],
            "output_schema_version": ANALYSIS_OUTPUT_SCHEMA_VERSION,
        },
        headers=_auth(token_value),
    )
    assert analyze.status_code == 202, analyze.get_json()
    execution = _execution_of(client.application)
    terminal = execution.wait_for_terminal(task_id, timeout=30)
    assert terminal is not None and terminal.event == "done", "分析应在超时内 done"
    assert _task_status(client, token_value, task_id)["status"] == "analyzed"
    return task_id


def _execution_of(app: Flask) -> GenerationExecutionService:
    execution = app.extensions[GENERATION_EXECUTION_EXTENSION_KEY]
    assert isinstance(execution, GenerationExecutionService)
    return execution


def _field_draft(
    client: FlaskClient,
    token_value: str,
    task_id: str,
    *,
    field_id: str = "field_name",
    files: list[tuple[io.BytesIO, str, str]] | None = None,
    request_value: str | object | None = None,
):
    """触发 field-draft：默认携带 1 份 txt 来源副本与最小 request 域 JSON。"""
    if files is None:
        files = [(io.BytesIO(_read_golden(SOURCE_FILE_NAME)), SOURCE_FILE_NAME, "text/plain")]
    if request_value is None:
        request_value = json.dumps({"field_id": field_id})
    elif not isinstance(request_value, str):
        request_value = json.dumps(request_value)
    return client.post(
        f"/api/tasks/{task_id}/field-draft",
        data={"files": files, "request": request_value},
        content_type="multipart/form-data",
        headers=_auth(token_value),
    )


def _open_stream(app: Flask, token_value: str, task_id: str):
    """打开 SSE 连接（独立 test client；流式响应逐块消费由调用方驱动）。"""
    headers = _auth(token_value)
    headers["Accept"] = "text/event-stream"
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


def _collect_until_terminal(response) -> list[dict[str, Any]]:
    """逐块消费流式响应，收集全部帧直到终态事件（done/error/cancelled）。"""
    frames: list[dict[str, Any]] = []
    buffer = ""
    for chunk in response.response:
        buffer += chunk.decode("utf-8")
        while "\n\n" in buffer:
            block, buffer = buffer.split("\n\n", 1)
            if not block:
                continue
            frame = _parse_frame(block)
            frames.append(frame)
            if not frame["comment"] and frame["event"] in {"done", "error", "cancelled"}:
                return frames
    return frames


def _wait_draft_terminal(app: Flask, task_id: str):
    """等草稿执行体到达终态（总线缓冲全量就绪，回放路径确定性）。"""
    terminal = _execution_of(app).wait_for_terminal(task_id, timeout=30)
    assert terminal is not None, "草稿执行体应在超时内到达终态"
    return terminal


def _checkpoint_rows(app: Flask, task_id: str) -> list[Any]:
    """读该（任务，版本 1）的全部检查点行（零持久化断言的数据源）。"""
    engine = create_database_engine(app.config["DATABASE_URL"])
    try:
        return WorkflowCheckpointRepository(create_session_factory(engine)).list_by_task_version(
            task_id, 1
        )
    finally:
        engine.dispose()


# ============================================================================
# 场景 1：守卫矩阵
# ============================================================================


class TestFieldDraftGuards:
    def test_generate_task_rejected_409(self, client, token):
        """generate 任务触发 field-draft → 409（固定脱敏文案，只含类型语义）。"""
        created = client.post(
            "/api/tasks",
            json={
                "client_task_id": CLIENT_TASK_ID,
                "task_type": "generate",
                "file_set_hash": FILE_SET_HASH,
                "prompt": "生成一份摘要",
            },
            headers=_auth(token),
        ).get_json()["data"]
        upload = client.post(
            f"/api/tasks/{created['task_id']}/files",
            data={"files": [(io.BytesIO(b"plain text"), "a.txt", "text/plain")]},
            content_type="multipart/form-data",
            headers=_auth(token),
        )
        assert upload.status_code == 200, upload.get_json()

        response = _field_draft(client, token, created["task_id"])
        assert response.status_code == 409
        error = _error_of(response)
        assert error["code"] == "TASK_INVALID_STATE"
        assert error["message"] == "字段草稿只服务填表任务（task_type=form_fill）"
        assert error["details"]["task_type"] == "generate"

    def test_not_analyzed_rejected_409(self, client, token):
        """未分析（files_received 停留）→ 409（reason=field_draft_requires_analyzed）。"""
        created = client.post(
            "/api/tasks",
            json={
                "client_task_id": CLIENT_TASK_ID,
                "task_type": "form_fill",
                "file_set_hash": FILE_SET_HASH,
            },
            headers=_auth(token),
        ).get_json()["data"]
        upload = client.post(
            f"/api/tasks/{created['task_id']}/files",
            data={
                "files": [
                    (
                        io.BytesIO(_read_golden(TARGET_FILE_NAME)),
                        TARGET_FILE_NAME,
                        TARGET_XLSX_MIME,
                    ),
                    (io.BytesIO(_read_golden(SOURCE_FILE_NAME)), SOURCE_FILE_NAME, "text/plain"),
                ]
            },
            content_type="multipart/form-data",
            headers=_auth(token),
        )
        assert upload.status_code == 200, upload.get_json()

        response = _field_draft(client, token, created["task_id"])
        assert response.status_code == 409
        error = _error_of(response)
        assert error["code"] == "TASK_INVALID_STATE"
        assert error["details"]["current_status"] == "files_received"
        assert error["details"]["reason"] == "field_draft_requires_analyzed"

    def test_field_not_in_decisions_400(self, client, token):
        """field_id 未命中检查点决策 → 400 INVALID_REQUEST（reason 固定）。"""
        task_id = _prepared_analyzed_task(client, token)
        response = _field_draft(client, token, task_id, field_id="field_ghost")
        assert response.status_code == 400
        error = _error_of(response)
        assert error["code"] == "INVALID_REQUEST"
        assert error["details"]["reason"] == "field_not_in_decisions"
        assert error["details"]["field_id"] == "field_ghost"

    def test_empty_batch_400(self, client, token):
        """空批次（未携带 files 部件）→ 400（reason=files_required，复用上传校验）。"""
        task_id = _prepared_analyzed_task(client, token)
        response = _field_draft(client, token, task_id, files=[])
        assert response.status_code == 400
        error = _error_of(response)
        assert error["code"] == "INVALID_REQUEST"
        assert error["details"]["reason"] == "files_required"

    def test_file_count_exceeded_400(self, client, token):
        """超 8 文件（Mock 能力 max_files_per_request=8）→ 400 file_count_exceeded。"""
        task_id = _prepared_analyzed_task(client, token)
        files = [
            (io.BytesIO(f"材料 {index}".encode()), f"材料{index}.txt", "text/plain")
            for index in range(9)
        ]
        response = _field_draft(client, token, task_id, files=files)
        assert response.status_code == 400
        error = _error_of(response)
        assert error["code"] == "FILE_UNSUPPORTED"
        assert error["details"]["reason"] == "file_count_exceeded"
        assert error["details"]["max_files"] == 8
        assert error["details"]["file_count"] == 9


# ============================================================================
# 场景 2：受理、事件帧序与零持久化
# ============================================================================


class TestFieldDraftAcceptance:
    def test_accepted_202_stream_frames_and_zero_persistence(self, client, token, tasks_app):
        """受理 202 + 事件帧序 meta→status(adapt_inputs)→status(generate_output)
        →delta×N→done；任务零状态迁移、检查点零新增、过境暂存无残留。"""
        task_id = _prepared_analyzed_task(client, token)
        checkpoint_count_before = len(_checkpoint_rows(tasks_app, task_id))

        response = _field_draft(client, token, task_id)
        assert response.status_code == 202, response.get_json()
        data = response.get_json()["data"]
        assert data["task_id"] == task_id
        assert data["field_id"] == "field_name"
        assert data["request_id"]
        assert data["stream_path"] == f"/api/tasks/{task_id}/events"

        terminal = _wait_draft_terminal(tasks_app, task_id)
        assert terminal.event == "done"

        frames = _collect_until_terminal(_open_stream(tasks_app, token, task_id))
        events = [f["event"] for f in frames if not f["comment"]]
        # 帧序冻结：meta → status(adapt_inputs) → status(generate_output) → delta×N → done
        assert events[0] == "meta"
        assert events[1:3] == ["status", "status"]
        assert [frames[1]["data"]["phase"], frames[2]["data"]["phase"]] == [
            "adapt_inputs",
            "generate_output",
        ]
        assert events[-1] == "done"
        delta_frames = [f for f in frames if not f["comment"] and f["event"] == "delta"]
        assert len(delta_frames) >= 1, "Mock 草稿必须产出增量（流式语义）"
        # seq 严格递增且连续（1..N，与总线分配序一致）
        ids = [f["id"] for f in frames if not f["comment"]]
        assert ids == list(range(1, len(ids) + 1))

        result = frames[-1]["data"]["result"]
        assert result["task_id"] == task_id
        assert result["field_id"] == "field_name"
        assert 1 <= len(result["draft_text"]) <= FIELD_DRAFT_MAX_TEXT_LENGTH
        assert "演示" in result["draft_text"]  # Mock 明示演示口径
        # delta 拼接与最终文本逐字符一致（Mock 分段契约）
        assert "".join(f["data"]["text"] for f in delta_frames) == result["draft_text"]
        # meta 与 202 载荷同 request_id（客户端绑定流防错接）
        assert frames[0]["data"]["request_id"] == data["request_id"]

        # 零持久化：状态与 error_code 不变、检查点行数不变、过境暂存无残留
        status = _task_status(client, token, task_id)
        assert status["status"] == "analyzed"
        assert status["error_code"] is None
        assert len(_checkpoint_rows(tasks_app, task_id)) == checkpoint_count_before
        assert get_task_file_store().load(task_id) == []

    def test_error_path_error_frame_keeps_analyzed(self, client, token, tasks_app):
        """失败注入（来源名含"模拟AI超时"）→ error 帧 + 任务状态保持 analyzed。"""
        task_id = _prepared_analyzed_task(client, token)
        checkpoint_count_before = len(_checkpoint_rows(tasks_app, task_id))

        files = [(io.BytesIO(_read_golden(SOURCE_FILE_NAME)), "模拟AI超时.txt", "text/plain")]
        response = _field_draft(client, token, task_id, files=files)
        assert response.status_code == 202, response.get_json()

        terminal = _wait_draft_terminal(tasks_app, task_id)
        assert terminal.event == "error"
        assert terminal.data["error"]["code"] == "PROVIDER_TIMEOUT"

        frames = _collect_until_terminal(_open_stream(tasks_app, token, task_id))
        events = [f["event"] for f in frames if not f["comment"]]
        assert events[0] == "meta"
        assert events[-1] == "error"
        assert "delta" not in events  # 失败注入在流首生效：零增量
        # 草稿失败不落任务状态：analyzed 保持、error_code 不落库、检查点零新增
        status = _task_status(client, token, task_id)
        assert status["status"] == "analyzed"
        assert status["error_code"] is None
        assert len(_checkpoint_rows(tasks_app, task_id)) == checkpoint_count_before
        assert get_task_file_store().load(task_id) == []


# ============================================================================
# 场景 3b：草稿长度截断（审查修复 L4：真实模型超字段上限时服务端确定性截断）
# ============================================================================


class TestFieldDraftMaxLengthTruncation:
    def test_over_length_model_draft_truncated_to_field_max_length(
        self, client, token, tasks_app, monkeypatch
    ):
        """模型面输出超字段 max_length → 信封组装处截断（与 Mock 口径一致）；
        未声明 max_length 时维持 2000 全局上限不截。"""

        def _long_stream(self, *, operation, payload, response_schema):
            yield StreamFinal(
                result=response_schema.model_validate(
                    {"draft_text": "这是一段远超字段上限的超长模型草稿文本" * 3}
                )
            )

        monkeypatch.setattr(MockProvider, "structured_generate_stream", _long_stream)
        task_id = _prepared_analyzed_task(client, token)

        first = _field_draft(
            client,
            token,
            task_id,
            field_id="field_name",
            request_value={"field_id": "field_name", "max_length": 10},
        )
        assert first.status_code == 202, first.get_json()
        frames = _collect_until_terminal(_open_stream(tasks_app, token, task_id))
        assert frames[-1]["event"] == "done"
        result = frames[-1]["data"]["result"]
        assert len(result["draft_text"]) == 10
        assert result["draft_text"] == ("这是一段远超字段上限的超长模型草稿文本" * 3)[:10]

        second = _field_draft(client, token, task_id, field_id="field_name")
        assert second.status_code == 202, second.get_json()
        frames2 = _collect_until_terminal(_open_stream(tasks_app, token, task_id))
        result2 = frames2[-1]["data"]["result"]
        assert result2["draft_text"] == "这是一段远超字段上限的超长模型草稿文本" * 3


# ============================================================================
# 场景 3：并发仲裁（同字段幂等 / 异字段 409）
# ============================================================================


class TestFieldDraftArbitration:
    def test_same_field_idempotent_other_field_409(self, client, token, tasks_app, monkeypatch):
        """同字段在跑 → 幂等同一 202 载荷（同 request_id）；异字段在跑 → 409。

        挂起桩经 monkeypatch 替换 Mock 的流式方法（分析链路走非流式方法不受
        影响），获得确定性的"草稿在跑"停留；释放后正常收尾。
        """
        entered = threading.Event()
        release = threading.Event()
        calls: list[str] = []

        def _hanging_stream(self, *, operation, payload, response_schema):
            calls.append(operation)
            entered.set()
            assert release.wait(timeout=10), "挂起桩释放超时"
            yield StreamFinal(
                result=response_schema.model_validate({"draft_text": "挂起桩释放后的确定性草稿"})
            )

        monkeypatch.setattr(MockProvider, "structured_generate_stream", _hanging_stream)
        try:
            task_id = _prepared_analyzed_task(client, token)

            first = _field_draft(client, token, task_id, field_id="field_name")
            assert first.status_code == 202, first.get_json()
            assert entered.wait(timeout=10), "草稿执行体应已进入流式方法"

            # 同字段重触发：幂等返回同一 202 载荷（同 request_id/stream_path）
            second = _field_draft(client, token, task_id, field_id="field_name")
            assert second.status_code == 202, second.get_json()
            assert second.get_json()["data"] == first.get_json()["data"]

            # 异字段触发：409 TASK_INVALID_STATE（reason=field_draft_in_progress）
            third = _field_draft(client, token, task_id, field_id="field_phone")
            assert third.status_code == 409
            error = _error_of(third)
            assert error["code"] == "TASK_INVALID_STATE"
            assert error["details"]["reason"] == "field_draft_in_progress"
            assert error["details"]["field_id"] == "field_phone"

            # 幂等与 409 分支都不派生新执行（流式方法只进入一次）
            assert calls == ["field_draft"]
        finally:
            release.set()
        terminal = _wait_draft_terminal(tasks_app, task_id)
        assert terminal.event == "done"
        assert _task_status(client, token, task_id)["status"] == "analyzed"

    def test_claim_race_closed_by_atomic_claim(self, client, token, tasks_app):
        """并发窗口闭合（审查修复 M1）：预置占用模拟"先到者已 claim、尚未 submit"
        的窗口——同字段第二请求按既有占用幂等返回**占用方**的 request_id（不错接
        流、不覆盖登记），异字段 409；释放占用后可正常受理（无永久占位）。
        """
        task_id = _prepared_analyzed_task(client, token)
        execution = tasks_app.extensions[GENERATION_EXECUTION_EXTENSION_KEY]
        preclaimed = ("field_name", "req-preclaimed-race-window")
        assert execution.claim_field_draft(task_id, preclaimed) is True

        # 同字段：幂等返回占用方的同一 202 载荷（绑定占用方流）
        same = _field_draft(client, token, task_id, field_id="field_name")
        assert same.status_code == 202, same.get_json()
        assert same.get_json()["data"]["request_id"] == "req-preclaimed-race-window"

        # 异字段：409（仲裁 reason 保留）
        other = _field_draft(client, token, task_id, field_id="field_phone")
        assert other.status_code == 409
        assert _error_of(other)["details"]["reason"] == "field_draft_in_progress"

        # 释放占用后正常受理：无永久占位残留
        execution.release_field_draft(task_id, preclaimed)
        normal = _field_draft(client, token, task_id, field_id="field_name")
        assert normal.status_code == 202, normal.get_json()
        assert normal.get_json()["data"]["request_id"] != "req-preclaimed-race-window"
        assert _wait_draft_terminal(tasks_app, task_id).event == "done"

    def test_retrigger_after_completion_accepted(self, client, token, tasks_app):
        """完成后重复触发：可再次受理（无状态残留），总线整体替换为新流。"""
        task_id = _prepared_analyzed_task(client, token)

        first = _field_draft(client, token, task_id)
        assert first.status_code == 202, first.get_json()
        assert _wait_draft_terminal(tasks_app, task_id).event == "done"

        second = _field_draft(client, token, task_id)
        assert second.status_code == 202, second.get_json()
        second_data = second.get_json()["data"]
        assert second_data["request_id"] != first.get_json()["data"]["request_id"]
        assert _wait_draft_terminal(tasks_app, task_id).event == "done"

        # 新总线只承载第二场草稿：meta.request_id 与第二份 202 回执一致
        frames = _collect_until_terminal(_open_stream(tasks_app, token, task_id))
        assert frames[0]["data"]["request_id"] == second_data["request_id"]
        assert frames[-1]["event"] == "done"
        assert frames[-1]["data"]["result"]["field_id"] == "field_name"
        # 状态零迁移复断言：两次草稿后任务仍 analyzed
        assert _task_status(client, token, task_id)["status"] == "analyzed"
        assert get_task_file_store().load(task_id) == []


# ============================================================================
# 场景 4：router 层 multipart request 域解析
# ============================================================================


class TestFieldDraftRequestDomain:
    def test_missing_request_domain_400(self, client, token):
        """request 表单域缺失 → 400（固定文案）。"""
        task_id = _prepared_analyzed_task(client, token)
        response = client.post(
            f"/api/tasks/{task_id}/field-draft",
            data={
                "files": [
                    (io.BytesIO(_read_golden(SOURCE_FILE_NAME)), SOURCE_FILE_NAME, "text/plain")
                ]
            },
            content_type="multipart/form-data",
            headers=_auth(token),
        )
        assert response.status_code == 400
        error = _error_of(response)
        assert error["code"] == "INVALID_REQUEST"
        assert error["message"] == FIELD_DRAFT_REQUEST_REQUIRED_MESSAGE

    def test_invalid_request_domain_json_400(self, client, token):
        """request 域非法 JSON → 400（固定脱敏文案，不回显提交值）。"""
        task_id = _prepared_analyzed_task(client, token)
        response = _field_draft(client, token, task_id, request_value='{"field_id": "f1", 不合法')
        assert response.status_code == 400
        error = _error_of(response)
        assert error["code"] == "INVALID_REQUEST"
        assert error["message"] == SANITIZED_REQUEST_MESSAGE

    def test_invalid_request_shape_400(self, client, token):
        """request 域 JSON 形状不符（多余键）→ 400 固定脱敏文案。"""
        task_id = _prepared_analyzed_task(client, token)
        response = _field_draft(
            client, token, task_id, request_value={"field_id": "f1", "instruction": "写好点"}
        )
        assert response.status_code == 400
        error = _error_of(response)
        assert error["code"] == "INVALID_REQUEST"
        assert error["message"] == SANITIZED_REQUEST_MESSAGE


# ============================================================================
# 场景 5：bailian 操作段规则（field_draft 提示词，既有规则零改动）
# ============================================================================

# 测试用哨兵 Key：仅用于构造 Provider，不是任何真实凭据
BAILIAN_SENTINEL_KEY = "sk-test-sentinel-not-a-real-key-000000"


class _ProbeOutput(BaseModel):
    """JSON 模式最小输出模型（提示词规则测试的 response_schema，形状无关紧要）。"""

    ok: bool


class TestBailianFieldDraftRules:
    def _captured_provider(self, captured: list[httpx.Request], *, content: str) -> BailianProvider:
        """构造经 MockTransport 捕获请求的百炼 Provider（绝不外呼真实端点）。

        content 由调用方按所用 response_schema 提供可校验的应答 JSON 串——
        本组用例只断言请求侧提示词，应答内容仅保证调用正常返回。
        """

        def handler(request: httpx.Request) -> httpx.Response:
            captured.append(request)
            return httpx.Response(
                200,
                json={"choices": [{"message": {"role": "assistant", "content": content}}]},
            )

        return BailianProvider(
            ApiKeyMaterial(BAILIAN_SENTINEL_KEY), transport=httpx.MockTransport(handler)
        )

    @staticmethod
    def _messages(captured: list[httpx.Request]) -> tuple[str, str]:
        body = json.loads(captured[0].content)
        return body["messages"][0]["content"], body["messages"][1]["content"]

    def test_field_draft_rules_in_json_system_prompt(self):
        """operation=field_draft：操作段规则进 JSON 模式系统提示并在用户消息
        末尾重复（与 analyze_rules 同结构），载荷携带字段事实与约束。"""
        captured: list[httpx.Request] = []
        provider = self._captured_provider(
            captured,
            content=json.dumps({"draft_text": "草稿"}),
        )
        provider.structured_generate(
            operation="field_draft",
            payload={
                "task_id": "t1",
                "field": {
                    "field_id": "field_intro",
                    "label": "个人简介",
                    "required": True,
                    "max_length": 300,
                    "data_type": "string",
                },
                "sources": [{"file_name": "奖学金.txt", "content": "材料正文"}],
            },
            response_schema=FieldDraftModelOutput,
        )
        system_content, user_content = self._messages(captured)
        assert "字段草稿追加约束" in system_content
        assert "不得编造" in system_content
        assert "max_length" in system_content and "data_type" in system_content
        assert "无来源引用要求" in system_content
        # 用户消息末尾重复一遍（收尾指令注意力更强，与 analyze 口径同构）
        assert "字段草稿追加约束" in user_content
        # 载荷字段事实进入用户消息（服务端组装，客户端无自由指令位）
        assert "个人简介" in user_content

    def test_existing_operations_rules_unchanged(self):
        """既有操作零改动：analyze 规则保持原文、不掺草稿规则；generate 原文
        模式系统提示不携带任何操作段规则。"""
        captured: list[httpx.Request] = []
        provider = self._captured_provider(captured, content=json.dumps({"ok": True}))
        provider.structured_generate(
            operation="analyze",
            payload={
                "task_id": "t1",
                "form_schema": {"fields": [{"id": "f1"}]},
                "sources": [{"source_id": "src-1", "file_name": "a.txt", "content": "x"}],
            },
            response_schema=_ProbeOutput,
        )
        analyze_system, _ = self._messages(captured)
        assert "填表分析追加约束" in analyze_system
        assert "字段草稿追加约束" not in analyze_system

        captured.clear()
        provider.structured_generate(
            operation="generate",
            payload={"task_id": "t1", "sources": [{"file_name": "a.txt", "content": "x"}]},
            response_schema=_ProbeOutput,
        )
        generate_system, _ = self._messages(captured)
        # JSON 模式系统提示含目标 Schema，但 generate 操作不携带任何操作段规则
        assert "填表分析追加约束" not in generate_system
        assert "字段草稿追加约束" not in generate_system
