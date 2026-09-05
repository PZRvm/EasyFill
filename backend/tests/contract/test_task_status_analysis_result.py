"""GET /api/tasks/{id} analysis_result 恢复通道契约测试（阶段 6 步骤 9）。

覆盖（计划 §5 步骤 9 验收 + §3 契约点 9）：
- 端到端：真实链路（LangGraph 填表工作流 + Mock Provider）触发 analyze 至
  analyzed 后，GET 携带 decision 载荷——status==analyzed、fields 与 Form
  Schema 字段数一致、载荷经冻结契约 AnalysisResultData 复核通过、载荷 JSON
  不含 null 键（exclude_none 序列化口径，前端冻结 Zod 为 optional 非
  nullable）；
- 过渡态不含：files_received（触发前）与 analyzing（挂起桩保持执行器在跑）
  的 GET 均不含 analysis_result 键；
- 语义隔离：generate 任务（触发生成至 completed）GET 不含该键；
- 失败路径：来源名含"模拟AI超时"标记 → failed，GET 不含该键；
- 快照缺失防御（异常态如实处理不崩溃）：直连删除 analyzed 检查点行 → GET
  仍 200 且省略 analysis_result（警告日志路径）；决策快照形状被篡改 → 同样
  200 且省略（服务端复核拦截）。

既有消费方零回归门禁：tests/contract/test_tasks_routes.py 的
test_get_status_sanitized_view（generate 任务精确键集断言）必须保持绿——
本步骤只对 form_fill+analyzed 命中条件时附加可选键。
"""

import io
import json
import logging
import threading
from pathlib import Path
from typing import Any

import pytest
from flask import Flask
from flask.testing import FlaskClient
from sqlalchemy import text
from sqlalchemy.engine import Engine

from src.api.auth import service as auth_service
from src.api.tasks.schema.analysis import AnalysisResultData
from src.api.tasks.service.generation_execution import (
    GENERATION_EXECUTION_EXTENSION_KEY,
    GenerationExecutionService,
)
from src.api.tasks.service.task_service import reset_task_file_store
from src.app import create_app
from src.persistence.db import create_database_engine
from src.persistence.models import ModelBase

PASSWORD = "super-secret-1"
ALICE = "status-alice"
FILE_SET_HASH = "e" * 64
CLIENT_TASK_ID = "7a8b9c0d-1111-4222-8333-444455559999"
GENERATE_PROMPT = "请依据来源材料生成一份个人简历"

# 黄金夹具：真实可适配的目标表与来源（与 test_analysis_stream 同源）
GOLDEN_DIR = Path(__file__).resolve().parents[1] / "fixtures" / "golden"
TARGET_FILE_NAME = "sample.xlsx"
TARGET_XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
SOURCE_FILE_NAME = "sample.txt"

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
OUTPUT_SCHEMA_VERSION = "analysis-output-v1"


class HangingAnalysisRunner:
    """过渡态用例的挂起桩：进入 run 阻塞等待 release，保持"执行器在跑"。

    释放后抛协作取消信号（复刻 test_analysis_stream 取消用例的桩口径），
    供用例收尾前先把任务置为 cancelled 终态，避免行悬挂在 analyzing。
    """

    def __init__(self) -> None:
        self.entered = threading.Event()
        self.release = threading.Event()

    def run(self, context, adapted_files):
        """进入即阻塞；释放后抛 GenerationCancelledError（协作取消穿透）。"""
        from src.agent.workflows.graph import GenerationCancelledError

        self.entered.set()
        assert self.release.wait(timeout=10), "过渡态挂起桩释放超时"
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
    """状态契约专用应用：create_all；runner 默认为真实 LangGraph 填表工作流
    （create_app 注入），过渡态用例按需覆写为挂起桩。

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


def _get_status(client: FlaskClient, token_value: str, task_id: str) -> dict[str, Any]:
    """GET 状态视图并断言 200（统一信封内 data 键）。"""
    response = client.get(f"/api/tasks/{task_id}", headers=_auth(token_value))
    assert response.status_code == 200, response.get_json()
    return response.get_json()["data"]


def _wait_terminal(app: Flask, task_id: str):
    """等执行体跑到终态（后台执行段完成落库后 GET 才有决策快照）。"""
    execution = app.extensions[GENERATION_EXECUTION_EXTENSION_KEY]
    terminal = execution.wait_for_terminal(task_id, timeout=30)
    assert terminal is not None, "执行体应在超时内到达终态"
    return terminal


def _direct_engine(app: Flask) -> Engine:
    """直连引擎（快照篡改/删除用例的真实落库视角）。"""
    return create_database_engine(app.config["DATABASE_URL"])


class TestTaskStatusAnalysisResult:
    def test_analyzed_task_get_includes_decision_payload(self, client, token, tasks_app):
        """端到端：analyzed 任务 GET 含 decision 载荷且经冻结契约复核。

        - 触发前（files_received）过渡态不含 analysis_result；
        - analyzed 后：status/信封字段、fields 与 Form Schema 一致、载荷经
          AnalysisResultData.model_validate 通过、JSON 无 null 键（exclude_none）。
        """
        task_id = _prepared_task(client, token)

        before = _get_status(client, token, task_id)
        assert before["status"] == "files_received"
        assert before.get("analysis_result") is None

        _analyze(client, token, task_id)
        _wait_terminal(tasks_app, task_id)

        data = _get_status(client, token, task_id)
        assert data["status"] == "analyzed"
        result = data["analysis_result"]
        assert result is not None, "analyzed 任务应携带决策快照"
        # 信封字段由任务行补齐（检查点只存 fields 列表）
        assert result["task_id"] == task_id
        assert result["status"] == "analyzed"
        assert result["analysis_version"] == data["analysis_version"] == 1
        # 字段集合与 Form Schema 声明一致（2 字段 Mock 冻结映射：Confirmed/Conflict）
        assert len(result["fields"]) == len(FORM_SCHEMA["fields"])
        assert {field["status"] for field in result["fields"]} == {"Confirmed", "Conflict"}
        # exclude_none 口径：可选字段不输出 null 键（前端 Zod 契约对齐）
        assert ": null" not in json.dumps(result, ensure_ascii=False)
        # 服务端自校验：载荷经冻结契约模型复核通过
        AnalysisResultData.model_validate(result)

    def test_intermediate_states_omit_payload(self, client, token, tasks_app):
        """过渡态不含：files_received（触发前）与 analyzing（挂起桩在跑）。"""
        task_id = _prepared_task(client, token)

        # files_received：触发前 GET 不含 analysis_result 键（省略而非 null）
        files_received = _get_status(client, token, task_id)
        assert files_received["status"] == "files_received"
        assert "analysis_result" not in files_received

        # analyzing：挂起桩保持"执行器在跑"，状态停留在 analyzing
        hanging = HangingAnalysisRunner()
        tasks_app.config["TASKS_ANALYSIS_RUNNER"] = hanging
        _analyze(client, token, task_id)
        assert hanging.entered.wait(timeout=10), "执行体应已进入 run"

        analyzing = _get_status(client, token, task_id)
        assert analyzing["status"] == "analyzing"
        assert "analysis_result" not in analyzing

        # 收尾：先经取消端点置终态，再释放桩（协作取消穿透不改写 cancelled）
        cancelled = client.post(f"/api/tasks/{task_id}/cancel", headers=_auth(token))
        assert cancelled.status_code == 200, cancelled.get_json()
        hanging.release.set()
        _wait_terminal(tasks_app, task_id)
        terminal_view = _get_status(client, token, task_id)
        assert terminal_view["status"] == "cancelled"
        assert "analysis_result" not in terminal_view

    def test_generate_task_completed_omits_payload(self, client, token, tasks_app):
        """语义隔离：generate 任务触发生成至 completed，GET 不含该键。"""
        created = client.post(
            "/api/tasks",
            json={
                "client_task_id": CLIENT_TASK_ID,
                "task_type": "generate",
                "file_set_hash": FILE_SET_HASH,
                "prompt": GENERATE_PROMPT,
            },
            headers=_auth(token),
        ).get_json()["data"]
        task_id = created["task_id"]
        upload = client.post(
            f"/api/tasks/{task_id}/files",
            data={
                "files": [
                    (io.BytesIO(_read_golden(SOURCE_FILE_NAME)), SOURCE_FILE_NAME, "text/plain")
                ]
            },
            content_type="multipart/form-data",
            headers=_auth(token),
        )
        assert upload.status_code == 200, upload.get_json()
        accepted = client.post(
            f"/api/tasks/{task_id}/generate",
            json={"prompt": GENERATE_PROMPT},
            headers=_auth(token),
        )
        assert accepted.status_code == 202, accepted.get_json()
        _wait_terminal(tasks_app, task_id)

        data = _get_status(client, token, task_id)
        assert data["status"] == "completed"
        assert data["task_type"] == "generate"
        assert "analysis_result" not in data

    def test_failed_task_omits_payload(self, client, token, tasks_app):
        """失败路径：来源名含"模拟AI超时"标记 → failed，GET 不含该键。"""
        source_name = "模拟AI超时.txt"
        task_id = _prepared_task(client, token, source_name=source_name)
        _analyze(client, token, task_id, source_name=source_name)
        terminal = _wait_terminal(tasks_app, task_id)
        assert terminal.event == "error"

        data = _get_status(client, token, task_id)
        assert data["status"] == "failed"
        assert data["error_code"] == "PROVIDER_TIMEOUT"
        assert "analysis_result" not in data

    def test_missing_checkpoint_get_still_ok(self, client, token, tasks_app, caplog):
        """快照缺失防御：删除 analyzed 检查点行 → GET 仍 200 且省略该键。

        异常态如实处理不崩溃：走警告日志路径，状态视图本身仍有效。
        """
        task_id = _prepared_task(client, token)
        _analyze(client, token, task_id)
        _wait_terminal(tasks_app, task_id)
        assert _get_status(client, token, task_id)["analysis_result"] is not None

        engine = _direct_engine(tasks_app)
        try:
            with engine.begin() as connection:
                deleted = connection.execute(
                    text("DELETE FROM workflow_checkpoint WHERE remote_task_id = :task_id"),
                    {"task_id": task_id},
                ).rowcount
        finally:
            engine.dispose()
        assert deleted >= 1, "应已删除该任务的 analyzed 检查点行"

        with caplog.at_level(logging.WARNING, logger="src.api.tasks.service.task_service"):
            data = _get_status(client, token, task_id)
        assert data["status"] == "analyzed"
        assert "analysis_result" not in data
        # 防御路径有观测：警告日志登记缺失事实（只含任务标识与版本）
        assert any("缺少决策检查点" in record.message for record in caplog.records)

    def test_corrupted_snapshot_get_still_ok(self, client, token, tasks_app):
        """形状漂移防御：篡改决策快照 JSON → GET 仍 200 且省略该键。

        服务端复核（AnalysisResultData.model_validate）拦截漂移快照，按无
        快照降级——不因快照损坏 500，决策载荷不进入客户端。
        """
        task_id = _prepared_task(client, token)
        _analyze(client, token, task_id)
        _wait_terminal(tasks_app, task_id)
        assert _get_status(client, token, task_id)["analysis_result"] is not None

        engine = _direct_engine(tasks_app)
        try:
            with engine.begin() as connection:
                updated = connection.execute(
                    text(
                        "UPDATE workflow_checkpoint SET field_decisions_json = :snapshot "
                        "WHERE remote_task_id = :task_id AND workflow_state = 'analyzed'"
                    ),
                    # 合法 JSON 但非决策形状：复核必然失败（缺必填键 + extra=forbid）
                    {"task_id": task_id, "snapshot": json.dumps({"fields": [{"bogus": True}]})},
                ).rowcount
        finally:
            engine.dispose()
        assert updated >= 1, "应已篡改该任务的 analyzed 决策快照"

        data = _get_status(client, token, task_id)
        assert data["status"] == "analyzed"
        assert "analysis_result" not in data
