"""人工审核提交端点契约测试（阶段 7 步骤 3：POST /api/tasks/{id}/resume）。

覆盖（计划 §5 步骤 3 验收 + §3 契约点 2）：
- 合法受理：真实链路（LangGraph 填表工作流 + Mock Provider）触发 analyze 至
  analyzed 后 resume → 200 ResumeAcceptedData（task_id/status=completed/
  analysis_version），行状态 completed、GET 不再附加 analysis_result；
- 守卫链：generate 任务 409（类型文案）、created/files_received/analyzing
  前置外状态 409（reason=resume_requires_analyzed_or_completed）、未登录 401、
  他人任务 403、不存在 404；
- 载荷复核：analysis_version 与任务当前版本不一致 409（reason=
  analysis_version_mismatch）；字段集合与该版本 analyzed 检查点决策不一致
  400 INVALID_REQUEST（reason=fields_mismatch：缺一个 field、多一个未知
  field、决策检查点缺失三种）；
- DEC-005 上限（Pydantic 既有口径 → 400 固定脱敏文案，不回显提交值）：
  final_value 2001 字符、fields 501 条；
- 幂等与再确认：重复相同 resume → 同一 200 且不新增检查点行；completed 携
  新输入再确认 → append 新 resumed 检查点（version+1）仍 200；
- M1 增补（收口链路审查修复）：崩溃窗口幂等（检查点已落 resumed 而状态仍
  analyzed 的半写后重发同载荷 → 200 零新增检查点行、状态自愈 completed）；
  并发同载荷（两线程真实并发 resume → 均 200、检查点恰一行，不裸 500）；
- 语义隔离（计划 2.1 / steps 3.9 对齐项）：form_fill 无提示词任务 resume
  正常（不触发提示词必填分支）；resume 链路不产生任何 markdown 产物语义
  （无 Provider/审计副作用行、检查点 JSON 无 markdown 键）。
"""

import io
import json
import threading
from pathlib import Path
from typing import Any

import pytest
from flask import Flask
from flask.testing import FlaskClient
from sqlalchemy import text
from sqlalchemy.engine import Engine

from src.api.auth import service as auth_service
from src.api.tasks.schema.analysis import ANALYSIS_OUTPUT_SCHEMA_VERSION
from src.api.tasks.service.generation_execution import (
    GENERATION_EXECUTION_EXTENSION_KEY,
    GenerationExecutionService,
)
from src.api.tasks.service.task_service import (
    RESUME_CHECKPOINT_STATE,
    RESUME_FOR_GENERATE_MESSAGE,
    reset_task_file_store,
)
from src.app import create_app
from src.persistence.db import create_database_engine
from src.persistence.models import ModelBase

# 契约冻结的默认测试凭据与任务输入（仅测试夹具，非任何真实数据）
PASSWORD = "super-secret-1"
ALICE = "resume-alice"
BOB = "resume-bob"
FILE_SET_HASH = "c" * 64
CLIENT_TASK_ID = "5e6f7a8b-1111-4222-8333-444455556666"
ANALYZE_PROMPT = "请如实依据来源材料填写目标表格"

# 黄金夹具：真实可适配的目标表与来源（与 test_task_status_analysis_result 同源）
GOLDEN_DIR = Path(__file__).resolve().parents[1] / "fixtures" / "golden"
TARGET_FILE_NAME = "sample.xlsx"
TARGET_XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
SOURCE_FILE_NAME = "sample.txt"
SOURCE_TEXT = (GOLDEN_DIR / SOURCE_FILE_NAME).read_text("utf-8")

# 2 字段 Form Schema（Mock 决策夹具冻结映射：首字段 Confirmed、次字段 Conflict）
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

# router 层请求体非法的固定脱敏文案（与 router.INVALID_TASK_REQUEST_MESSAGE 同值；
# 不 import 路由模块私有常量，契约断言用冻结字符串）
SANITIZED_REQUEST_MESSAGE = "请求参数无效：任务参数不符合要求"

# resume 载荷的输出产物事实夹具（客户端已写入输出的审计锚点形态）
OUTPUT_FILE_NAME = "sample_已填写.xlsx"
OUTPUT_CONTENT_HASH = "ab" * 32


class HangingAnalysisRunner:
    """挂起桩：进入 run 即阻塞等待 release，保持任务确定性地停留在 analyzing。"""

    def __init__(self) -> None:
        self.entered = threading.Event()
        self.release = threading.Event()

    def run(self, context, adapted_files):
        from src.api.tasks.schema.analysis import AnalysisFieldDecision, AnalysisResultData
        from src.api.tasks.service.task_service import AnalysisOutput

        self.entered.set()
        assert self.release.wait(timeout=10), "挂起桩释放超时"
        # 释放后返回最小合法决策，供 teardown 前后台线程正常收尾
        return AnalysisOutput(
            result=AnalysisResultData(
                task_id=context.task_id,
                status="analyzed",
                analysis_version=context.analysis_version,
                fields=[
                    AnalysisFieldDecision(
                        field_id="field_name",
                        label="姓名",
                        required=True,
                        status="Confirmed",
                        proposed_value="张三",
                        user_modified=False,
                        requires_review=False,
                    ),
                    AnalysisFieldDecision(
                        field_id="field_phone",
                        label="联系电话",
                        required=True,
                        status="Missing",
                        user_modified=False,
                        requires_review=True,
                    ),
                ],
            )
        )


@pytest.fixture(autouse=True)
def _reset_process_state(tmp_path):
    """每用例后清空进程级状态：auth 频控/会话工厂缓存 + 任务文件暂存。"""
    yield
    auth_service.reset_rate_limiter()
    auth_service.reset_auth_session_cache()
    reset_task_file_store(tmp_path / "task-files")


@pytest.fixture
def tasks_app(mysql_test_config) -> Flask:
    """resume 契约专用应用：create_all；runner 默认为真实 LangGraph 填表工作流
    （create_app 注入），analyzing 过渡态用例按需覆写为挂起桩。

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
    """注册默认账户并返回其访问令牌。"""
    body = client.post(
        "/api/auth/register", json={"login_name": ALICE, "password": PASSWORD}
    ).get_json()
    return body["data"]["token"]


def _auth(token_value: str | None) -> dict:
    return {"Authorization": f"Bearer {token_value}"} if token_value else {}


def _read_golden(name: str) -> bytes:
    return (GOLDEN_DIR / name).read_bytes()


def _prepared_task(client: FlaskClient, token_value: str, *, prompt: str | None = None) -> str:
    """填表前置链路：创建 form_fill 任务 → 上传黄金目标表与来源；返回 task_id。"""
    payload: dict[str, Any] = {
        "client_task_id": CLIENT_TASK_ID,
        "task_type": "form_fill",
        "file_set_hash": FILE_SET_HASH,
    }
    if prompt is not None:
        payload["prompt"] = prompt
    task_id = client.post("/api/tasks", json=payload, headers=_auth(token_value)).get_json()[
        "data"
    ]["task_id"]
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
    return task_id


def _analyze(client: FlaskClient, token_value: str, task_id: str, *, prompt: str | None = None):
    body: dict[str, Any] = {
        "form_schema": FORM_SCHEMA,
        "target_file_name": TARGET_FILE_NAME,
        "sources": [{"source_id": "src-1", "file_name": SOURCE_FILE_NAME}],
        "output_schema_version": ANALYSIS_OUTPUT_SCHEMA_VERSION,
    }
    if prompt is not None:
        body["prompt"] = prompt
    response = client.post(f"/api/tasks/{task_id}/analyze", json=body, headers=_auth(token_value))
    assert response.status_code == 202, response.get_json()
    return response


def _wait_analyzed(
    app: Flask, client: FlaskClient, token_value: str, task_id: str, *, prompt: str | None = None
) -> dict:
    """驱动 analyze 至 analyzed 终态并返回携带 analysis_result 的状态视图。"""
    _analyze(client, token_value, task_id, prompt=prompt)
    execution = app.extensions[GENERATION_EXECUTION_EXTENSION_KEY]
    terminal = execution.wait_for_terminal(task_id, timeout=30)
    assert terminal is not None, "分析执行体应在超时内到达终态"
    data = _get_status(client, token_value, task_id)
    assert data["status"] == "analyzed", data
    assert data["analysis_result"] is not None, "analyzed 任务应携带决策快照"
    return data


def _analyzed_task(
    app: Flask, client: FlaskClient, token_value: str, *, prompt: str | None = None
) -> tuple[str, dict]:
    """一步到位的 analyzed 前置：返回 (task_id, 携 analysis_result 的状态视图)。"""
    task_id = _prepared_task(client, token_value, prompt=prompt)
    return task_id, _wait_analyzed(app, client, token_value, task_id, prompt=prompt)


def _get_status(client: FlaskClient, token_value: str, task_id: str) -> dict[str, Any]:
    response = client.get(f"/api/tasks/{task_id}", headers=_auth(token_value))
    assert response.status_code == 200, response.get_json()
    return response.get_json()["data"]


def _resume_body(analysis_result: dict, **overrides) -> dict:
    """按服务端决策快照组装合法 resume 载荷（field_id 集合与决策完全一致）。"""
    fields = [
        {
            "field_id": field["field_id"],
            "action": "accept",
            "final_value": field.get("proposed_value") or "人工确认值",
            "user_modified": False,
        }
        for field in analysis_result["fields"]
    ]
    body = {
        "analysis_version": analysis_result["analysis_version"],
        "fields": fields,
        "output": {"file_name": OUTPUT_FILE_NAME, "content_hash": OUTPUT_CONTENT_HASH},
    }
    body.update(overrides)
    return body


def _resume(client: FlaskClient, token_value: str, task_id: str, *, body: dict):
    return client.post(f"/api/tasks/{task_id}/resume", json=body, headers=_auth(token_value))


def _error_of(response) -> dict:
    body = response.get_json()
    assert body["error"] is not None, body
    return body["error"]


def _query_all(app: Flask, sql: str, params: dict) -> list[dict]:
    """直连引擎查询（检查点/副作用行的真实落库视角）。"""
    engine: Engine = create_database_engine(app.config["DATABASE_URL"])
    try:
        with engine.connect() as connection:
            return [dict(row) for row in connection.execute(text(sql), params).mappings().all()]
    finally:
        engine.dispose()


_JSON_COLUMNS = (
    "field_decisions_json",
    "user_input_json",
    "provider_binding_json",
    "request_summary_json",
)


def _parse_json_columns(row: dict) -> dict:
    """JSON 列归一：裸 pymysql 读取把 JSON 列按字符串返回（None 落库形态是
    字面量 'null'），此处统一反序列化为 Python 对象，与 ORM 读取口径一致。"""
    for column in _JSON_COLUMNS:
        if column in row and isinstance(row[column], str):
            row[column] = json.loads(row[column])
    return row


def _checkpoints(app: Flask, task_id: str) -> list[dict]:
    """按 version 升序读取该任务检查点行（workflow_state/JSON 列已归一）。"""
    rows = _query_all(
        app,
        "SELECT version, workflow_state, field_decisions_json, user_input_json, "
        "provider_binding_json, request_summary_json "
        "FROM workflow_checkpoint WHERE remote_task_id = :task_id ORDER BY version",
        {"task_id": task_id},
    )
    return [_parse_json_columns(row) for row in rows]


def _scalar(app: Flask, sql: str, params: dict) -> int:
    engine: Engine = create_database_engine(app.config["DATABASE_URL"])
    try:
        with engine.connect() as connection:
            return int(connection.execute(text(sql), params).scalar_one())
    finally:
        engine.dispose()


def _execute(app: Flask, sql: str, params: dict) -> int:
    """直连引擎执行写语句（快照删除等篡改场景），返回受影响行数。"""
    engine: Engine = create_database_engine(app.config["DATABASE_URL"])
    try:
        with engine.begin() as connection:
            return connection.execute(text(sql), params).rowcount
    finally:
        engine.dispose()


# ============================================================================
# 场景 1：合法受理
# ============================================================================


class TestResumeAcceptance:
    def test_valid_resume_without_prompt_200(self, client, token, tasks_app):
        """合法受理（语义隔离：无提示词 form_fill 任务不触发提示词必填分支）。

        analyzed + 字段集合与决策一致 → 200 ResumeAcceptedData 同构载荷；
        行状态收口 completed，GET 不再附加 analysis_result；resumed 检查点
        携带 user_input_json（fields 裸列表 + output 事实）。
        """
        task_id, status_view = _analyzed_task(tasks_app, client, token)
        assert status_view["analysis_version"] == 1

        response = _resume(
            client, token, task_id, body=_resume_body(status_view["analysis_result"])
        )
        assert response.status_code == 200, response.get_json()
        data = response.get_json()["data"]
        assert data["task_id"] == task_id
        assert data["status"] == "completed"
        assert data["analysis_version"] == 1

        after = _get_status(client, token, task_id)
        assert after["status"] == "completed"
        # completed 后 GET 不再附加 analysis_result（状态视图仅在 analyzed 附带）
        assert "analysis_result" not in after

        resumed = [
            row for row in _checkpoints(tasks_app, task_id) if row["workflow_state"] == "resumed"
        ]
        assert len(resumed) == 1
        user_input = resumed[0]["user_input_json"]
        assert set(user_input.keys()) == {"fields", "output"}
        assert {field["field_id"] for field in user_input["fields"]} == {
            field["field_id"] for field in status_view["analysis_result"]["fields"]
        }

    def test_valid_resume_with_prompt_task_200(self, client, token, tasks_app):
        """创建时携带提示词的填表任务：analyze 提交同文 → analyzed → resume 200。"""
        task_id, status_view = _analyzed_task(tasks_app, client, token, prompt=ANALYZE_PROMPT)
        response = _resume(
            client, token, task_id, body=_resume_body(status_view["analysis_result"])
        )
        assert response.status_code == 200, response.get_json()
        assert response.get_json()["data"]["status"] == "completed"

    def test_without_token_returns_401(self, client, token, tasks_app):
        task_id, status_view = _analyzed_task(tasks_app, client, token)
        response = client.post(
            f"/api/tasks/{task_id}/resume", json=_resume_body(status_view["analysis_result"])
        )
        assert response.status_code == 401
        assert _error_of(response)["code"] == "AUTH_REQUIRED"


# ============================================================================
# 场景 2：类型/状态/归属守卫
# ============================================================================


class TestResumeGuards:
    def test_generate_task_rejected_409(self, client, token):
        """generate 任务 resume → 409（固定脱敏类型文案，守卫链先于状态判定）。"""
        created = client.post(
            "/api/tasks",
            json={
                "client_task_id": CLIENT_TASK_ID,
                "task_type": "generate",
                "file_set_hash": FILE_SET_HASH,
                "prompt": ANALYZE_PROMPT,
            },
            headers=_auth(token),
        ).get_json()["data"]
        response = _resume(
            client,
            token,
            created["task_id"],
            body={
                "analysis_version": 1,
                "fields": [{"field_id": "field_name", "action": "accept", "user_modified": False}],
                "output": {"file_name": OUTPUT_FILE_NAME, "content_hash": OUTPUT_CONTENT_HASH},
            },
        )
        assert response.status_code == 409
        error = _error_of(response)
        assert error["code"] == "TASK_INVALID_STATE"
        assert error["message"] == RESUME_FOR_GENERATE_MESSAGE

    @pytest.mark.parametrize("prepared", [False, True], ids=["created", "files_received"])
    def test_pre_analyzed_states_rejected_409(self, client, token, prepared):
        """analyzed 前置外状态（created / files_received）→ 409（状态守卫 reason）。"""
        if prepared:
            task_id = _prepared_task(client, token)
        else:
            task_id = client.post(
                "/api/tasks",
                json={
                    "client_task_id": CLIENT_TASK_ID,
                    "task_type": "form_fill",
                    "file_set_hash": FILE_SET_HASH,
                },
                headers=_auth(token),
            ).get_json()["data"]["task_id"]
        current = _get_status(client, token, task_id)["status"]

        response = _resume(
            client,
            token,
            task_id,
            body={
                "analysis_version": 1,
                "fields": [{"field_id": "field_name", "action": "accept", "user_modified": False}],
                "output": {"file_name": OUTPUT_FILE_NAME, "content_hash": OUTPUT_CONTENT_HASH},
            },
        )
        assert response.status_code == 409
        error = _error_of(response)
        assert error["code"] == "TASK_INVALID_STATE"
        assert error["details"] == {
            "current_status": current,
            "reason": "resume_requires_analyzed_or_completed",
        }
        # 守卫拒绝零写入：任务保持原状
        assert _get_status(client, token, task_id)["status"] == current

    def test_analyzing_rejected_409(self, client, token, tasks_app):
        """analyzing（挂起桩保持执行器在跑）→ 409 状态守卫。"""
        hanging = HangingAnalysisRunner()
        tasks_app.config["TASKS_ANALYSIS_RUNNER"] = hanging
        task_id = _prepared_task(client, token)
        try:
            _analyze(client, token, task_id)
            assert hanging.entered.wait(timeout=10), "执行体应已进入 run"
            assert _get_status(client, token, task_id)["status"] == "analyzing"

            response = _resume(
                client,
                token,
                task_id,
                body={
                    "analysis_version": 1,
                    "fields": [
                        {"field_id": "field_name", "action": "accept", "user_modified": False}
                    ],
                    "output": {
                        "file_name": OUTPUT_FILE_NAME,
                        "content_hash": OUTPUT_CONTENT_HASH,
                    },
                },
            )
            assert response.status_code == 409
            error = _error_of(response)
            assert error["code"] == "TASK_INVALID_STATE"
            assert error["details"]["reason"] == "resume_requires_analyzed_or_completed"
        finally:
            hanging.release.set()
            execution = tasks_app.extensions[GENERATION_EXECUTION_EXTENSION_KEY]
            execution.wait_for_terminal(task_id, timeout=30)

    def test_missing_task_404(self, client, token):
        response = _resume(
            client,
            token,
            "0" * 32,
            body={
                "analysis_version": 1,
                "fields": [{"field_id": "field_name", "action": "accept", "user_modified": False}],
                "output": {"file_name": OUTPUT_FILE_NAME, "content_hash": OUTPUT_CONTENT_HASH},
            },
        )
        assert response.status_code == 404
        assert _error_of(response)["code"] == "TASK_NOT_FOUND"

    def test_other_users_task_403(self, client, token, tasks_app):
        task_id = _prepared_task(client, token)
        bob_client = tasks_app.test_client()
        bob_token = bob_client.post(
            "/api/auth/register", json={"login_name": BOB, "password": PASSWORD}
        ).get_json()["data"]["token"]

        response = _resume(
            bob_client,
            bob_token,
            task_id,
            body={
                "analysis_version": 1,
                "fields": [{"field_id": "field_name", "action": "accept", "user_modified": False}],
                "output": {"file_name": OUTPUT_FILE_NAME, "content_hash": OUTPUT_CONTENT_HASH},
            },
        )
        assert response.status_code == 403
        assert _error_of(response)["code"] == "FORBIDDEN"


# ============================================================================
# 场景 3：载荷复核（版本一致 / 字段集合一致 / DEC-005 上限）
# ============================================================================


class TestResumePayloadValidation:
    def test_analysis_version_mismatch_409(self, client, token, tasks_app):
        """payload.analysis_version ≠ 任务当前版本 → 409（reason=version_mismatch）。"""
        task_id, status_view = _analyzed_task(tasks_app, client, token)
        body = _resume_body(status_view["analysis_result"], analysis_version=2)
        response = _resume(client, token, task_id, body=body)
        assert response.status_code == 409
        error = _error_of(response)
        assert error["code"] == "TASK_INVALID_STATE"
        assert error["details"]["reason"] == "analysis_version_mismatch"
        # 版本守卫拒绝零写入：任务保持 analyzed、无 resumed 检查点
        assert _get_status(client, token, task_id)["status"] == "analyzed"
        assert _checkpoints(tasks_app, task_id)[-1]["workflow_state"] == "analyzed"

    def test_fields_missing_one_400(self, client, token, tasks_app):
        """缺一个 field（决策有 2 个只提交 1 个）→ 400 fields_mismatch。"""
        task_id, status_view = _analyzed_task(tasks_app, client, token)
        body = _resume_body(status_view["analysis_result"])
        body["fields"] = body["fields"][:1]
        response = _resume(client, token, task_id, body=body)
        assert response.status_code == 400
        error = _error_of(response)
        assert error["code"] == "INVALID_REQUEST"
        assert error["details"]["reason"] == "fields_mismatch"

    def test_fields_unknown_extra_400(self, client, token, tasks_app):
        """多一个未知 field（决策 2 个却提交 3 个）→ 400 fields_mismatch。"""
        task_id, status_view = _analyzed_task(tasks_app, client, token)
        body = _resume_body(status_view["analysis_result"])
        body["fields"] = body["fields"] + [
            {"field_id": "field_unknown", "action": "keep_empty", "user_modified": False}
        ]
        response = _resume(client, token, task_id, body=body)
        assert response.status_code == 400
        assert _error_of(response)["details"]["reason"] == "fields_mismatch"

    def test_decisions_checkpoint_missing_400(self, client, token, tasks_app):
        """决策为空（analyzed 检查点被删除，决策集合退化为空）→ 400 fields_mismatch。"""
        task_id, status_view = _analyzed_task(tasks_app, client, token)
        deleted = _execute(
            tasks_app,
            "DELETE FROM workflow_checkpoint WHERE remote_task_id = :task_id",
            {"task_id": task_id},
        )
        assert deleted >= 1, "应已删除该任务的决策检查点行"

        response = _resume(
            client, token, task_id, body=_resume_body(status_view["analysis_result"])
        )
        assert response.status_code == 400
        error = _error_of(response)
        assert error["code"] == "INVALID_REQUEST"
        assert error["details"]["reason"] == "fields_mismatch"

    def test_final_value_over_limit_400(self, client, token):
        """DEC-005：final_value 2001 字符 → 400（固定脱敏文案，不回显提交值）。"""
        task_id = _prepared_task(client, token)
        oversized = "长" * 2001
        response = _resume(
            client,
            token,
            task_id,
            body={
                "analysis_version": 1,
                "fields": [
                    {
                        "field_id": "field_name",
                        "action": "manual_input",
                        "final_value": oversized,
                        "user_modified": True,
                    }
                ],
                "output": {"file_name": OUTPUT_FILE_NAME, "content_hash": OUTPUT_CONTENT_HASH},
            },
        )
        assert response.status_code == 400
        error = _error_of(response)
        assert error["code"] == "INVALID_REQUEST"
        assert error["message"] == SANITIZED_REQUEST_MESSAGE
        # 负向断言：超长字段值绝不进入错误响应（固定脱敏文案契约）
        assert oversized not in json.dumps(response.get_json())

    def test_fields_over_limit_400(self, client, token):
        """DEC-005：fields 501 条（上限 500）→ 400（固定脱敏文案）。"""
        task_id = _prepared_task(client, token)
        fields = [
            {"field_id": f"field_{index:03d}", "action": "keep_empty", "user_modified": False}
            for index in range(501)
        ]
        response = _resume(
            client,
            token,
            task_id,
            body={
                "analysis_version": 1,
                "fields": fields,
                "output": {"file_name": OUTPUT_FILE_NAME, "content_hash": OUTPUT_CONTENT_HASH},
            },
        )
        assert response.status_code == 400
        error = _error_of(response)
        assert error["code"] == "INVALID_REQUEST"
        assert error["message"] == SANITIZED_REQUEST_MESSAGE


# ============================================================================
# 场景 4：幂等与 completed 再确认
# ============================================================================


class TestResumeIdempotency:
    def test_repeat_same_payload_idempotent(self, client, token, tasks_app):
        """重复相同 resume → 同一 200 载荷，不新增检查点行。"""
        task_id, status_view = _analyzed_task(tasks_app, client, token)
        body = _resume_body(status_view["analysis_result"])

        first = _resume(client, token, task_id, body=body)
        assert first.status_code == 200, first.get_json()
        rows_after_first = _checkpoints(tasks_app, task_id)
        resumed_after_first = [
            row for row in rows_after_first if row["workflow_state"] == RESUME_CHECKPOINT_STATE
        ]
        assert len(resumed_after_first) == 1

        second = _resume(client, token, task_id, body=body)
        assert second.status_code == 200, second.get_json()
        # 幂等口径：同一 200 载荷，resumed 检查点行数不变（零写入）
        assert second.get_json()["data"] == first.get_json()["data"]
        rows_after_second = _checkpoints(tasks_app, task_id)
        assert [
            row for row in rows_after_second if row["workflow_state"] == RESUME_CHECKPOINT_STATE
        ] == resumed_after_first
        assert _get_status(client, token, task_id)["status"] == "completed"

    def test_completed_reconfirm_appends_checkpoint(self, client, token, tasks_app):
        """completed 携新输入再确认（重开审核改值）→ append 新 resumed 检查点仍 200。"""
        task_id, status_view = _analyzed_task(tasks_app, client, token)
        first_body = _resume_body(status_view["analysis_result"])
        first = _resume(client, token, task_id, body=first_body)
        assert first.status_code == 200, first.get_json()

        # 再确认载荷：同 field_id 集合、改值 + 新输出事实（新产物版本形态）
        reconfirm_body = _resume_body(
            status_view["analysis_result"],
            output={"file_name": "sample_已填写_v2.xlsx", "content_hash": "cd" * 32},
        )
        for field in reconfirm_body["fields"]:
            field["final_value"] = "重开审核后的新值"
            field["user_modified"] = True
        second = _resume(client, token, task_id, body=reconfirm_body)
        assert second.status_code == 200, second.get_json()
        assert second.get_json()["data"] == {
            "task_id": task_id,
            "status": "completed",
            "analysis_version": 1,
        }

        rows = _checkpoints(tasks_app, task_id)
        resumed = [row for row in rows if row["workflow_state"] == RESUME_CHECKPOINT_STATE]
        assert len(resumed) == 2, "再确认应 append 新 resumed 检查点"
        # version 按既有最大序号 +1 递增，两条 resumed 各自独立
        assert resumed[0]["version"] < resumed[1]["version"]
        assert resumed[1]["user_input_json"]["output"]["file_name"] == "sample_已填写_v2.xlsx"
        assert _get_status(client, token, task_id)["status"] == "completed"


# ============================================================================
# 场景 5：语义隔离（无 markdown 产物 / 无 Provider 副作用）
# ============================================================================


class TestResumeSemanticIsolation:
    def test_resume_no_artifact_or_provider_side_effects(self, client, token, tasks_app):
        """resume 链路不产生任何产物/Provider 副作用（填表语义隔离，steps 3.9）。

        - Provider 临时对象与激活审计表零新增行（无 Provider 交互语义）；
        - 任务行数不变（1 行），仅状态推进；
        - 检查点只增一行 resumed（user_input_json 无 markdown/产物正文键）；
        - 错误/成功信封不含来源正文。
        """
        task_id, status_view = _analyzed_task(tasks_app, client, token)
        temp_before = _scalar(
            tasks_app,
            "SELECT COUNT(*) FROM provider_temporary_file WHERE remote_task_id = :task_id",
            {"task_id": task_id},
        )
        audit_before = _scalar(tasks_app, "SELECT COUNT(*) FROM provider_activation_audit", {})
        checkpoints_before = _checkpoints(tasks_app, task_id)

        response = _resume(
            client, token, task_id, body=_resume_body(status_view["analysis_result"])
        )
        assert response.status_code == 200, response.get_json()

        assert (
            _scalar(
                tasks_app,
                "SELECT COUNT(*) FROM provider_temporary_file WHERE remote_task_id = :task_id",
                {"task_id": task_id},
            )
            == temp_before
        )
        assert _scalar(tasks_app, "SELECT COUNT(*) FROM provider_activation_audit", {}) == (
            audit_before
        )
        assert (
            _scalar(
                tasks_app,
                "SELECT COUNT(*) FROM remote_task WHERE id = :task_id",
                {"task_id": task_id},
            )
            == 1
        )
        # 检查点：仅新增一行 resumed；resumed 行不复制决策快照/Binding
        checkpoints_after = _checkpoints(tasks_app, task_id)
        assert len(checkpoints_after) == len(checkpoints_before) + 1
        appended = checkpoints_after[-1]
        assert appended["workflow_state"] == RESUME_CHECKPOINT_STATE
        assert appended["field_decisions_json"] is None
        assert appended["provider_binding_json"] is None
        # 无 markdown 产物语义：user_input_json 不含 markdown/产物正文字段
        dump = json.dumps(appended["user_input_json"], ensure_ascii=False)
        assert "markdown" not in dump
        assert "artifact" not in dump
        assert SOURCE_TEXT not in dump
        assert SOURCE_TEXT not in json.dumps(response.get_json(), ensure_ascii=False)


# ============================================================================
# 场景 6（M1 增补）：崩溃窗口幂等恢复 / 并发同载荷容错
# ============================================================================


class TestResumeCrashWindowRecovery:
    def test_half_written_state_retry_idempotent(self, client, token, tasks_app):
        """崩溃窗口幂等（M1-①）：检查点已落 resumed 而状态未更（直连改库把
        completed 回拨为 analyzed，模拟单事务化之前"save 已提交、状态更新未
        提交"的半写）后重发同载荷 resume → 200 同一载荷、不新增检查点行，
        状态被自愈重新收口 completed。"""
        task_id, status_view = _analyzed_task(tasks_app, client, token)
        body = _resume_body(status_view["analysis_result"])
        first = _resume(client, token, task_id, body=body)
        assert first.status_code == 200, first.get_json()
        rows_after_first = _checkpoints(tasks_app, task_id)
        assert _get_status(client, token, task_id)["status"] == "completed"

        # 模拟崩溃窗口：resumed 检查点已提交、任务状态更新未提交（回拨状态）
        updated = _execute(
            tasks_app,
            "UPDATE remote_task SET status = 'analyzed' WHERE id = :task_id",
            {"task_id": task_id},
        )
        assert updated == 1

        retry = _resume(client, token, task_id, body=body)
        assert retry.status_code == 200, retry.get_json()
        assert retry.get_json()["data"] == first.get_json()["data"]
        # 幂等：检查点零新增（行集合与首次收口后完全一致）
        assert _checkpoints(tasks_app, task_id) == rows_after_first
        # 状态自愈：任务行重新收口 completed
        assert _get_status(client, token, task_id)["status"] == "completed"


class TestResumeConcurrentSamePayload:
    def test_concurrent_same_payload_both_200_single_row(self, tasks_app, client, token):
        """并发同载荷（M1-③）：两个线程经独立测试客户端并发 resume 同任务同
        载荷（真实 MySQL 并发）→ 两者均 200 且载荷一致、resumed 检查点恰一行
        ——无论交错命中"后到者撞唯一约束后等价短路"还是"顺序执行后幂等短路"，
        结果保证一致，绝不 500。"""
        task_id, status_view = _analyzed_task(tasks_app, client, token)
        body = _resume_body(status_view["analysis_result"])
        barrier = threading.Barrier(2)
        outcomes: list[tuple[int, dict]] = []
        lock = threading.Lock()

        def worker() -> None:
            # Flask 测试客户端非线程安全，并发线程各自新建客户端共享同一 app
            worker_client = tasks_app.test_client()
            barrier.wait(timeout=10)
            response = worker_client.post(
                f"/api/tasks/{task_id}/resume", json=body, headers=_auth(token)
            )
            with lock:
                outcomes.append((response.status_code, response.get_json()))

        threads = [threading.Thread(target=worker) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=60)
        assert not any(thread.is_alive() for thread in threads), "并发线程应在超时内收尾"

        assert len(outcomes) == 2
        for status_code, payload in outcomes:
            assert status_code == 200, payload
        assert outcomes[0][1]["data"] == outcomes[1][1]["data"]
        assert outcomes[0][1]["data"] == {
            "task_id": task_id,
            "status": "completed",
            "analysis_version": 1,
        }

        resumed = [
            row for row in _checkpoints(tasks_app, task_id) if row["workflow_state"] == "resumed"
        ]
        assert len(resumed) == 1, "并发同载荷应只落一行 resumed 检查点"
        assert _get_status(client, token, task_id)["status"] == "completed"
