"""服务重启恢复集成测试（SSE 流式改造批次步骤 6）。

覆盖 create_app 启动钩子 ``recover_interrupted_generations`` 的确定性收口语义：
- 预置遗留 generating 行 → create_app（显式开启恢复门控）后批量置
  failed(GENERATION_INTERRUPTED)，经仓储方法完成（无裸 SQL），未终态版本补
  failed@interrupted 检查点；随后同一任务谱系可重新走全链路（restart_version
  派生新 Analysis Version → 上传 → 触发 → done）；
- 已有终态检查点的版本不重复补写（崩溃发生在检查点落库后、状态写库前的
  场景，completed 检查点是权威终态记录）；
- 非生成中状态（files_received/completed）零触碰；
- 恢复失败（如启动瞬间数据库不可用）不阻断 create_app（尽力而为语义）；
- 默认门控下（TestConfig 家族，未显式开启）create_app 保持"应用工厂期零连接
  副作用"的既有不变量，不修改任何任务行。

门控说明：pytest 进程内 create_app 默认跳过恢复（app.py 的
_startup_generation_recovery_enabled），恢复用例经配置实例属性
RUN_STARTUP_GENERATION_RECOVERY=True 显式开启——这正是生产启动路径
（flask run / waitress-serve 加载模块级 DevConfig 实例）执行的同一钩子。
"""

from __future__ import annotations

import io
import json
import logging
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest
from flask import Flask
from sqlalchemy import text

from src import config as src_config
from src.agent.workflows.graph import LangGraphGenerationRunner
from src.api.auth import service as auth_service
from src.api.tasks.service.generation_execution import (
    GENERATION_EXECUTION_EXTENSION_KEY,
    GenerationExecutionService,
)
from src.api.tasks.service.task_service import (
    hash_prompt,
    reset_task_file_store,
)
from src.app import STARTUP_GENERATION_RECOVERY_FLAG, create_app
from src.persistence.db import create_database_engine, create_session_factory
from src.persistence.models import ModelBase
from src.persistence.repositories import (
    RemoteTaskRepository,
    UserAccountRepository,
    WorkflowCheckpointRepository,
)

# 测试夹具常量（与 test_generation_workflow 同口径；仅测试数据，非真实凭据）
PASSWORD = "super-secret-1"
ALICE = "alice"
PROMPT_V1 = "请基于来源材料生成一份奖学金申请说明"
PROMPT_V2 = "请换一个角度重新生成奖学金申请说明"
FILE_SET_HASH = "c" * 64
CLIENT_TASK_ID = "0b1b2c3d-1111-4222-8333-444455557777"

# Mock Binding 四元组（resolve_provider_runtime 无激活配置时的兜底值）
_MOCK_BINDING = {
    "provider_id": "mock",
    "model_id": "easyfill-direct-mock-v1",
    "adapter_version": "1.0.0",
    "capability_version": "direct-context-v1",
}


@pytest.fixture(autouse=True)
def _reset_process_state(tmp_path):
    """每用例后清空进程级状态：auth 频控/会话工厂缓存 + 任务文件暂存。"""
    yield
    auth_service.reset_rate_limiter()
    auth_service.reset_auth_session_cache()
    reset_task_file_store(tmp_path / "task-files")


@pytest.fixture
def tables_config(mysql_test_config: src_config.TestConfig) -> Iterator[src_config.TestConfig]:
    """先建表再交给用例：启动恢复钩子在 create_app 期内查询 remote_task，
    schema 必须在应用工厂执行前就位（区别于"建表在 create_app 后"的常规夹具）。
    """
    engine = create_database_engine(mysql_test_config.DATABASE_URL)
    try:
        ModelBase.metadata.create_all(engine)
    finally:
        engine.dispose()
    yield mysql_test_config


@pytest.fixture
def app_factory(tables_config: src_config.TestConfig) -> Iterator[Any]:
    """按用例需要构造 app（recovery=True 显式开启启动恢复门控）并登记清理。

    清理口径与 test_generation_workflow 的 workflow_app 一致：先等停执行服务
    再释放 runner 惰性 engine，防止后台线程跨用例触碰已被 DROP 的 schema。
    """
    created: list[Flask] = []

    def _make(*, recovery: bool) -> Flask:
        # 开关属性显式回清：同一用例内先 recovery=True 再 recovery=False 时，
        # 残留的 True 会让第二个 app 意外执行启动恢复（夹具卫生，防隐性串扰）。
        if recovery:
            setattr(tables_config, STARTUP_GENERATION_RECOVERY_FLAG, True)
        elif hasattr(tables_config, STARTUP_GENERATION_RECOVERY_FLAG):
            delattr(tables_config, STARTUP_GENERATION_RECOVERY_FLAG)
        application = create_app(tables_config)
        application.config["PROPAGATE_EXCEPTIONS"] = False
        created.append(application)
        return application

    yield _make
    for application in created:
        execution = application.extensions.get(GENERATION_EXECUTION_EXTENSION_KEY)
        if isinstance(execution, GenerationExecutionService):
            execution.shutdown(wait=True)
        runner = application.config.get("TASKS_GENERATION_RUNNER")
        if isinstance(runner, LangGraphGenerationRunner):
            runner.close()


@contextmanager
def _seed_session(database_url: str):
    """预置期短生命周期会话工厂（用毕释放 engine，不留驻连接）。"""
    engine = create_database_engine(database_url)
    try:
        yield create_session_factory(engine)
    finally:
        engine.dispose()


def _seed_user(database_url: str) -> str:
    """预置与 auth 服务同哈希口径的用户（后续经 /api/auth/login 换取令牌，
    保证预置任务与 API 操作归属同一 user_id，restart_version 才能命中同谱系）。
    """
    with _seed_session(database_url) as factory:
        account = UserAccountRepository(factory).create(
            login_name=ALICE, password_hash=auth_service.hash_password(PASSWORD)
        )
        return account.id


def _seed_task(
    factory: Any,
    user_id: str,
    *,
    status: str,
    client_task_id: str,
    prompt: str,
) -> str:
    """按服务层同口径预置任务行（prompt 只落指纹，status 由用例指定）。"""
    task = RemoteTaskRepository(factory).create(
        user_id=user_id,
        client_task_id=client_task_id,
        provider_id=_MOCK_BINDING["provider_id"],
        model_id=_MOCK_BINDING["model_id"],
        adapter_version=_MOCK_BINDING["adapter_version"],
        capability_version=_MOCK_BINDING["capability_version"],
        file_set_hash=FILE_SET_HASH,
        analysis_version=1,
        status=status,
        task_type="generate",
        prompt_hash=hash_prompt(prompt),
    )
    return task.id


def _task_row(database_url: str, task_id: str) -> dict[str, Any]:
    """直连读取单行任务（状态断言的真实落库视角）。"""
    engine = create_database_engine(database_url)
    try:
        with engine.connect() as connection:
            row = connection.execute(
                text(
                    "SELECT status, error_code, analysis_version FROM remote_task "
                    "WHERE id = :task_id"
                ),
                {"task_id": task_id},
            ).one()
    finally:
        engine.dispose()
    return {"status": row[0], "error_code": row[1], "analysis_version": row[2]}


def _checkpoint_rows(database_url: str, task_id: str) -> list[dict[str, Any]]:
    """直连读取该任务的检查点行（ORDER BY version，与仓储升序口径一致）。"""
    engine = create_database_engine(database_url)
    try:
        with engine.connect() as connection:
            rows = connection.execute(
                text(
                    "SELECT version, workflow_state, provider_binding_json, "
                    "request_summary_json FROM workflow_checkpoint "
                    "WHERE remote_task_id = :task_id ORDER BY version ASC"
                ),
                {"task_id": task_id},
            ).all()
    finally:
        engine.dispose()
    return [
        dict(zip(("version", "workflow_state", "binding", "summary"), row, strict=True))
        for row in rows
    ]


def _auth(token_value: str) -> dict:
    return {"Authorization": f"Bearer {token_value}"}


class TestStartupGenerationRecovery:
    def test_leftover_generating_failed_then_full_chain_reruns(self, app_factory, tables_config):
        """主链路：预置 generating → 启动置 failed + 补检查点 → 同谱系重走全链路。

        预置三行任务（generating / files_received / completed），只有 generating
        被恢复收口；随后同一 client_task_id 以新提示词重建（restart_version 派生
        v2）→ 上传 → 触发 202 → done，证明恢复后的系统与任务谱系均可正常重跑。
        """
        database_url = tables_config.DATABASE_URL
        user_id = _seed_user(database_url)
        with _seed_session(database_url) as factory:
            generating_id = _seed_task(
                factory,
                user_id,
                status="generating",
                client_task_id=CLIENT_TASK_ID,
                prompt=PROMPT_V1,
            )
            other_client_id = "0b1b2c3d-9999-4222-8333-444455556666"
            files_received_id = _seed_task(
                factory,
                user_id,
                status="files_received",
                client_task_id=other_client_id,
                prompt=PROMPT_V1,
            )
            completed_id = _seed_task(
                factory,
                user_id,
                status="completed",
                client_task_id="0b1b2c3d-8888-4222-8333-444455556666",
                prompt=PROMPT_V1,
            )

        application = app_factory(recovery=True)

        # 1) 遗留 generating → failed(GENERATION_INTERRUPTED)，未终态版本补检查点
        row = _task_row(database_url, generating_id)
        assert row == {
            "status": "failed",
            "error_code": "GENERATION_INTERRUPTED",
            "analysis_version": 1,
        }
        checkpoints = _checkpoint_rows(database_url, generating_id)
        assert len(checkpoints) == 1
        checkpoint = checkpoints[0]
        assert checkpoint["version"] == 1
        assert checkpoint["workflow_state"] == "failed@interrupted"
        # Binding 快照来自任务行（恢复时一致性校验依据），摘要只记白名单字段
        assert json.loads(checkpoint["binding"]) == _MOCK_BINDING
        summary = json.loads(checkpoint["summary"])
        assert summary == {"error_code": "GENERATION_INTERRUPTED", "node": "interrupted"}
        # 2) 非生成中状态零触碰（files_received / completed 原样保留、无检查点补写）
        assert _task_row(database_url, files_received_id)["status"] == "files_received"
        assert _task_row(database_url, completed_id)["status"] == "completed"
        assert _checkpoint_rows(database_url, files_received_id) == []
        assert _checkpoint_rows(database_url, completed_id) == []

        # 3) 同谱系重走全链路：登录 → 重建（新提示词 → restart_version v2）
        client = application.test_client()
        token = client.post(
            "/api/auth/login", json={"login_name": ALICE, "password": PASSWORD}
        ).get_json()["data"]["token"]
        recreated = client.post(
            "/api/tasks",
            json={
                "client_task_id": CLIENT_TASK_ID,
                "task_type": "generate",
                "file_set_hash": FILE_SET_HASH,
                "prompt": PROMPT_V2,
            },
            headers=_auth(token),
        )
        assert recreated.status_code == 200, recreated.get_json()
        data = recreated.get_json()["data"]
        assert data["task_id"] == generating_id
        assert data["analysis_version"] == 2

        # 上传 → 触发 202 → 等待 done（后台执行体经 LangGraph + Mock 全链路）
        material = "奖学金申请材料内容"
        upload = client.post(
            f"/api/tasks/{generating_id}/files",
            data={"files": [(io.BytesIO(material.encode("utf-8")), "材料.txt", "text/plain")]},
            content_type="multipart/form-data",
            headers=_auth(token),
        )
        assert upload.status_code == 200, upload.get_json()
        triggered = client.post(
            f"/api/tasks/{generating_id}/generate", json={"prompt": PROMPT_V2}, headers=_auth(token)
        )
        assert triggered.status_code == 202, triggered.get_json()

        execution = application.extensions[GENERATION_EXECUTION_EXTENSION_KEY]
        terminal = execution.wait_for_terminal(generating_id, timeout=15.0)
        assert terminal is not None, "恢复后重跑未在超时内到达终态"
        assert terminal.event == "done"
        assert terminal.data["result"]["analysis_version"] == 2

        status = client.get(f"/api/tasks/{generating_id}", headers=_auth(token)).get_json()["data"]
        assert status["status"] == "completed"
        assert status["error_code"] is None
        # v2 到达 completed 终态检查点（v1 的 failed@interrupted 保留为审计轨迹）
        states = [row["workflow_state"] for row in _checkpoint_rows(database_url, generating_id)]
        assert states[0] == "failed@interrupted"
        assert states[-1] == "completed"

    def test_terminal_checkpoint_not_supplemented(self, app_factory, tables_config):
        """已有终态检查点的版本不补写：崩溃发生在检查点落库后、状态写库前，
        completed 检查点是权威终态记录，恢复只翻转任务行、不追加 failed@interrupted。
        """
        database_url = tables_config.DATABASE_URL
        user_id = _seed_user(database_url)
        with _seed_session(database_url) as factory:
            task_id = _seed_task(
                factory,
                user_id,
                status="generating",
                client_task_id=CLIENT_TASK_ID,
                prompt=PROMPT_V1,
            )
            WorkflowCheckpointRepository(factory).save(
                remote_task_id=task_id,
                analysis_version=1,
                version=1,
                workflow_state="completed",
                provider_binding_json=dict(_MOCK_BINDING),
                request_summary_json={"request_id": "req_pre", "node": "validate_model_output"},
            )

        app_factory(recovery=True)

        assert _task_row(database_url, task_id)["status"] == "failed"
        checkpoints = _checkpoint_rows(database_url, task_id)
        assert [row["workflow_state"] for row in checkpoints] == ["completed"]
        assert [row["version"] for row in checkpoints] == [1]

    def test_recovery_failure_does_not_block_startup(
        self, app_factory, tables_config, monkeypatch, caplog
    ):
        """尽力而为：恢复自身失败（数据库暂不可用等）只记警告，服务照常启动。"""
        from src.api.tasks.service import generation_execution

        def _boom(url: str):
            raise RuntimeError("simulated database unavailable")

        monkeypatch.setattr(generation_execution, "create_database_engine", _boom)
        with caplog.at_level(logging.WARNING):
            application = app_factory(recovery=True)

        assert isinstance(application, Flask)
        # 警告可见（带异常上下文），服务可用性以健康端点为准
        assert any("启动恢复" in record.getMessage() for record in caplog.records)
        response = application.test_client().get("/api/health")
        assert response.status_code == 200

    def test_default_test_factory_skips_recovery(self, app_factory, tables_config):
        """门控不变量：未显式开启时 create_app 保持应用工厂期零连接副作用，
        遗留 generating 行原样保留（TestConfig 家族 + pytest 进程的默认门控）。
        """
        database_url = tables_config.DATABASE_URL
        user_id = _seed_user(database_url)
        with _seed_session(database_url) as factory:
            task_id = _seed_task(
                factory,
                user_id,
                status="generating",
                client_task_id=CLIENT_TASK_ID,
                prompt=PROMPT_V1,
            )

        app_factory(recovery=False)

        assert _task_row(database_url, task_id)["status"] == "generating"
        assert _checkpoint_rows(database_url, task_id) == []
