"""服务端临时文件台账生命周期契约测试（阶段 8 步骤 4）。

覆盖（计划 §5 步骤 4 验收 + §3 契约点 5，语义见 docs/api/tasks.md）：
- 登记：整批上传成功后 GET /api/tasks/{id} 附加 temporary_files（全部
  pending、按上传清单逐文件），条目为脱敏最小集——负向断言不含
  content_hash 与 provider_file_id（键集冻结 + 指纹值全文扫描）；
- 终态清理：cancel / generate completed / analyze analyzed / generate
  failed 四条收口路径后 GET 中台账行全部流转 deleted；
- 越权：他人任务 GET 403，响应不暴露 temporary_files 与文件名；
- 零破坏：无登记行（未上传任务）的 GET 不附加 temporary_files 键（既有
  消费方按可选字段兼容——test_tasks_routes 的精确键集断言同口径锚定）。

登记对象说明：当前 Provider 无远端临时对象（百炼 inline / Mock 空集），
台账行登记的是服务端 TaskFileStore 任务暂存；is_target 在上传期（角色
尚未声明）登记默认 False，远端对象 Provider 接入时按声明登记（演进方向）。
"""

import io
import json
from datetime import datetime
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
from src.persistence.db import create_database_engine
from src.persistence.models import ModelBase

PASSWORD = "super-secret-1"
ALICE = "tmpfile-alice"
BOB = "tmpfile-bob"
FILE_SET_HASH = "d" * 64
CLIENT_TASK_ID = "9a8b7c6d-1111-4222-8333-444455557777"
GENERATE_PROMPT = "请依据来源材料生成一份个人总结"

# 黄金夹具：真实可适配的目标表与来源（与 test_task_status_analysis_result 同源）
GOLDEN_DIR = Path(__file__).resolve().parents[1] / "fixtures" / "golden"
TARGET_FILE_NAME = "sample.xlsx"
TARGET_XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
SOURCE_FILE_NAME = "sample.txt"

# 摘要条目的冻结键集（脱敏最小集：不含 content_hash 与 provider_file_id）
SUMMARY_KEYS = {"file_name", "is_target", "cleanup_status", "expires_at"}

# 2 字段 Form Schema 冻结副本（Mock 决策夹具映射：首字段 Confirmed、次字段
# Conflict；与 test_task_status_analysis_result 同形制，本文件自持防跨文件耦合）
ANALYZE_FORM_SCHEMA = {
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
    """生命周期契约专用应用：create_all；runner 默认为真实 LangGraph 工作流
    （create_app 注入，Provider 走无激活配置的 Mock 兜底口径）。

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
    from src.agent.workflows import LangGraphAnalysisRunner, LangGraphGenerationRunner

    for runner in (
        application.config.get("TASKS_ANALYSIS_RUNNER"),
        application.config.get("TASKS_GENERATION_RUNNER"),
    ):
        if isinstance(runner, (LangGraphAnalysisRunner, LangGraphGenerationRunner)):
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


def _create_task(client: FlaskClient, token_value: str, *, task_type: str) -> str:
    """创建任务（generate 携带提示词），返回 task_id。"""
    body: dict[str, Any] = {
        "client_task_id": CLIENT_TASK_ID,
        "task_type": task_type,
        "file_set_hash": FILE_SET_HASH,
    }
    if task_type == "generate":
        body["prompt"] = GENERATE_PROMPT
    created = client.post("/api/tasks", json=body, headers=_auth(token_value))
    assert created.status_code == 200, created.get_json()
    return created.get_json()["data"]["task_id"]


def _upload(
    client: FlaskClient,
    token_value: str,
    task_id: str,
    files: list[tuple[str, str, bytes]],
) -> dict[str, Any]:
    """整批上传并断言 200，返回上传载荷（含逐文件 content_hash，供负向断言）。"""
    upload = client.post(
        f"/api/tasks/{task_id}/files",
        data={"files": [(io.BytesIO(content), name, mime) for name, mime, content in files]},
        content_type="multipart/form-data",
        headers=_auth(token_value),
    )
    assert upload.status_code == 200, upload.get_json()
    return upload.get_json()["data"]


def _upload_golden_pair(
    client: FlaskClient, token_value: str, task_id: str, *, source_name: str = SOURCE_FILE_NAME
) -> dict[str, Any]:
    """填表链路前置：上传黄金目标表 + 来源文件。"""
    return _upload(
        client,
        token_value,
        task_id,
        [
            (TARGET_FILE_NAME, TARGET_XLSX_MIME, _read_golden(TARGET_FILE_NAME)),
            (source_name, "text/plain", _read_golden(SOURCE_FILE_NAME)),
        ],
    )


def _get_status(client: FlaskClient, token_value: str, task_id: str) -> dict[str, Any]:
    """GET 状态视图并断言 200（统一信封内 data 键）。"""
    response = client.get(f"/api/tasks/{task_id}", headers=_auth(token_value))
    assert response.status_code == 200, response.get_json()
    return response.get_json()["data"]


def _wait_terminal(app: Flask, task_id: str):
    """等执行体跑到终态（后台执行段完成落库后 GET 才有台账终态）。"""
    execution = app.extensions[GENERATION_EXECUTION_EXTENSION_KEY]
    terminal = execution.wait_for_terminal(task_id, timeout=30)
    assert terminal is not None, "执行体应在超时内到达终态"
    return terminal


def _assert_summary_shapes(summaries: list[dict[str, Any]], *, expected_names: set[str]) -> None:
    """断言摘要列表形状：键集冻结、文件名一致、expires_at 可解析为 ISO 时间。"""
    assert {entry["file_name"] for entry in summaries} == expected_names
    for entry in summaries:
        assert set(entry) == SUMMARY_KEYS
        # 北京墙钟 ISO 字符串（naive，与 created_at/updated_at 同口径）
        datetime.fromisoformat(entry["expires_at"])


class TestTemporaryFileLifecycleContract:
    def test_upload_registers_pending_rows(self, client, token):
        """整批上传成功后 GET 可见 temporary_files=pending（逐文件、脱敏键集）。

        负向断言：摘要不含 content_hash（上传载荷中的指纹值全文扫描）与
        provider_file_id（键集冻结）；is_target 上传期尚未声明角色，默认 False。
        """
        task_id = _create_task(client, token, task_type="form_fill")
        upload = _upload_golden_pair(client, token, task_id)

        data = _get_status(client, token, task_id)
        assert data["status"] == "files_received"
        summaries = data["temporary_files"]
        assert len(summaries) == upload["file_count"] == 2
        _assert_summary_shapes(summaries, expected_names={TARGET_FILE_NAME, SOURCE_FILE_NAME})
        assert all(entry["cleanup_status"] == "pending" for entry in summaries)
        assert all(entry["is_target"] is False for entry in summaries)
        # 脱敏负向断言：content_hash 指纹值绝不进入状态视图
        serialized = json.dumps(data, ensure_ascii=False)
        for uploaded in upload["files"]:
            assert uploaded["content_hash"] not in serialized
        assert "provider_file_id" not in serialized

    def test_cancel_marks_rows_deleted(self, client, token):
        """取消收口：cancel 后台账行全部流转 deleted（GET 可见、如实呈现）。"""
        task_id = _create_task(client, token, task_type="form_fill")
        _upload_golden_pair(client, token, task_id)
        assert all(
            entry["cleanup_status"] == "pending"
            for entry in _get_status(client, token, task_id)["temporary_files"]
        )

        cancelled = client.post(f"/api/tasks/{task_id}/cancel", headers=_auth(token))
        assert cancelled.status_code == 200, cancelled.get_json()

        data = _get_status(client, token, task_id)
        assert data["status"] == "cancelled"
        _assert_summary_shapes(
            data["temporary_files"], expected_names={TARGET_FILE_NAME, SOURCE_FILE_NAME}
        )
        assert all(entry["cleanup_status"] == "deleted" for entry in data["temporary_files"])

    def test_generate_completed_marks_rows_deleted(self, client, token, tasks_app):
        """生成完成收口：generate 至 completed 后台账行全部 deleted。"""
        task_id = _create_task(client, token, task_type="generate")
        _upload(
            client,
            token,
            task_id,
            [(SOURCE_FILE_NAME, "text/plain", _read_golden(SOURCE_FILE_NAME))],
        )
        accepted = client.post(
            f"/api/tasks/{task_id}/generate",
            json={"prompt": GENERATE_PROMPT},
            headers=_auth(token),
        )
        assert accepted.status_code == 202, accepted.get_json()
        _wait_terminal(tasks_app, task_id)

        data = _get_status(client, token, task_id)
        assert data["status"] == "completed"
        assert [entry["file_name"] for entry in data["temporary_files"]] == [SOURCE_FILE_NAME]
        assert all(entry["cleanup_status"] == "deleted" for entry in data["temporary_files"])

    def test_generate_failed_marks_rows_deleted(self, client, token, tasks_app):
        """生成失败收口：来源名含 Mock 失败标记 → failed，台账行同样收口 deleted。

        失败路径暂存留存语义（阶段 8 步骤 4 盘点结论）：失败重试经任务重建
        （新 Analysis Version 重新上传）不消费旧暂存，failed 终态即清理时点。
        """
        failing_name = "模拟AI超时.txt"
        task_id = _create_task(client, token, task_type="generate")
        _upload(
            client,
            token,
            task_id,
            [(failing_name, "text/plain", _read_golden(SOURCE_FILE_NAME))],
        )
        accepted = client.post(
            f"/api/tasks/{task_id}/generate",
            json={"prompt": GENERATE_PROMPT},
            headers=_auth(token),
        )
        assert accepted.status_code == 202, accepted.get_json()
        terminal = _wait_terminal(tasks_app, task_id)
        assert terminal.event == "error"

        data = _get_status(client, token, task_id)
        assert data["status"] == "failed"
        assert [entry["file_name"] for entry in data["temporary_files"]] == [failing_name]
        assert all(entry["cleanup_status"] == "deleted" for entry in data["temporary_files"])

    def test_analyze_analyzed_marks_rows_deleted(self, client, token, tasks_app):
        """分析暂停点收口：analyze 至 analyzed 后台账行全部 deleted（阶段 6.5
        裁决——resume 不依赖暂存，analyzed 即物理清理时点）。"""
        task_id = _create_task(client, token, task_type="form_fill")
        _upload_golden_pair(client, token, task_id)
        accepted = client.post(
            f"/api/tasks/{task_id}/analyze",
            json={
                "form_schema": ANALYZE_FORM_SCHEMA,
                "target_file_name": TARGET_FILE_NAME,
                "sources": [{"source_id": "src-1", "file_name": SOURCE_FILE_NAME}],
                "output_schema_version": "analysis-output-v1",
            },
            headers=_auth(token),
        )
        assert accepted.status_code == 202, accepted.get_json()
        _wait_terminal(tasks_app, task_id)

        data = _get_status(client, token, task_id)
        assert data["status"] == "analyzed"
        _assert_summary_shapes(
            data["temporary_files"], expected_names={TARGET_FILE_NAME, SOURCE_FILE_NAME}
        )
        assert all(entry["cleanup_status"] == "deleted" for entry in data["temporary_files"])

    def test_foreign_user_get_returns_403_without_summaries(self, client, token):
        """越权 GET（他人任务）403：信封错误载荷不暴露 temporary_files 与文件名。"""
        task_id = _create_task(client, token, task_type="form_fill")
        _upload_golden_pair(client, token, task_id)

        bob_token = client.post(
            "/api/auth/register", json={"login_name": BOB, "password": PASSWORD}
        ).get_json()["data"]["token"]
        response = client.get(f"/api/tasks/{task_id}", headers=_auth(bob_token))

        assert response.status_code == 403
        assert response.get_json()["error"]["code"] == "FORBIDDEN"
        body_text = response.get_data(as_text=True)
        assert "temporary_files" not in body_text
        assert TARGET_FILE_NAME not in body_text
        assert SOURCE_FILE_NAME not in body_text

    def test_no_registered_rows_omits_field(self, client, token):
        """零破坏：未上传（无登记行）任务的 GET 不附加 temporary_files 键。"""
        task_id = _create_task(client, token, task_type="generate")
        data = _get_status(client, token, task_id)
        assert "temporary_files" not in data

    def test_task_status_data_validates_summaries(self, client, token):
        """响应经冻结契约复核：temporary_files 载荷通过 TaskStatusData 校验。"""
        from src.api.tasks.schema.task_io import TaskStatusData

        task_id = _create_task(client, token, task_type="form_fill")
        _upload_golden_pair(client, token, task_id)
        data = _get_status(client, token, task_id)
        TaskStatusData.model_validate(data)
