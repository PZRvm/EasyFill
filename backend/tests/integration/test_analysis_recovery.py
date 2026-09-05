"""填表分析启动恢复集成测试（阶段 6 步骤 8：recover_interrupted_generations 扩展）。

覆盖（计划 §5 步骤 8 验收 + backend-structure §11A-6 恢复口径）：
- 遗留 analyzing（无 analyzed 检查点）→ failed(GENERATION_INTERRUPTED) +
  补 failed@interrupted 检查点（可重试，经任务重建重跑）；
- 遗留 analyzing 且该版本已有 analyzed 检查点（崩溃发生在"决策已落检查点、
  状态未写库"的窗口期）→ 改判 analyzed（决策是权威产出且可恢复，不误判
  失败、不补 failed@interrupted）；
- analyzed 是稳定暂停态：零触碰；
- generating 遗留恢复不受扩展影响（同函数既有语义的交叉断言）。

调用口径：直接调用 recover_interrupted_generations（生产路径同一函数——
create_app 启动钩子经门控调用；门控本身的行为由 test_generation_recovery
覆盖，此处不重复）。
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest
from sqlalchemy import text

from src import config as src_config
from src.api.auth import service as auth_service
from src.api.tasks.service.generation_execution import (
    INTERRUPTED_CHECKPOINT_STATE,
    recover_interrupted_generations,
)
from src.api.tasks.service.task_service import hash_prompt, reset_task_file_store
from src.errors import CODE_GENERATION_INTERRUPTED
from src.persistence.db import create_database_engine, create_session_factory
from src.persistence.models import ModelBase
from src.persistence.repositories import (
    RemoteTaskRepository,
    UserAccountRepository,
    WorkflowCheckpointRepository,
)

PASSWORD = "super-secret-1"
ALICE = "recovery-alice"
PROMPT = "请如实依据来源材料填写目标表格"
FILE_SET_HASH = "e" * 64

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
    """先建表再交给用例（直连预置与恢复函数都需要 schema 就位）。"""
    engine = create_database_engine(mysql_test_config.DATABASE_URL)
    try:
        ModelBase.metadata.create_all(engine)
    finally:
        engine.dispose()
    yield mysql_test_config


@contextmanager
def _session(database_url: str):
    """短生命周期会话工厂（用毕释放 engine，不留驻连接）。"""
    engine = create_database_engine(database_url)
    try:
        yield create_session_factory(engine)
    finally:
        engine.dispose()


def _seed_task(factory: Any, user_id: str, *, status: str, client_task_id: str) -> str:
    """按服务层同口径预置 form_fill 任务行（prompt 只落指纹）。"""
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
        task_type="form_fill",
        prompt_hash=hash_prompt(PROMPT),
    )
    return task.id


def _seed_analyzed_checkpoint(factory: Any, task_id: str) -> None:
    """预置 analyzed 检查点（复刻"决策已落、状态未写"的崩溃窗口现场）。"""
    WorkflowCheckpointRepository(factory).save(
        remote_task_id=task_id,
        analysis_version=1,
        version=1,
        workflow_state="analyzed",
        field_decisions_json={"fields": [{"field_id": "field_name", "status": "Missing"}]},
        provider_binding_json=dict(_MOCK_BINDING),
        request_summary_json={"request_id": "req_seed"},
    )


def _row(database_url: str, table: str, task_id: str) -> dict[str, Any]:
    """直连读取单行（状态断言的真实落库视角）。"""
    engine = create_database_engine(database_url)
    try:
        with engine.connect() as connection:
            if table == "remote_task":
                row = connection.execute(
                    text("SELECT status, error_code FROM remote_task WHERE id = :task_id"),
                    {"task_id": task_id},
                ).one()
                return {"status": row[0], "error_code": row[1]}
            rows = connection.execute(
                text(
                    "SELECT workflow_state FROM workflow_checkpoint "
                    "WHERE remote_task_id = :task_id ORDER BY version"
                ),
                {"task_id": task_id},
            ).all()
            return {"states": [row[0] for row in rows]}
    finally:
        engine.dispose()


class TestAnalysisStartupRecovery:
    def test_analyzing_without_checkpoint_failed(self, tables_config):
        """遗留 analyzing（无决策检查点）→ failed + failed@interrupted 检查点。"""
        database_url = tables_config.DATABASE_URL
        with _session(database_url) as factory:
            user_id = (
                UserAccountRepository(factory)
                .create(login_name=ALICE, password_hash=auth_service.hash_password(PASSWORD))
                .id
            )
            task_id = _seed_task(
                factory, user_id, status="analyzing", client_task_id="recover-analyzing-1"
            )

        recovered = recover_interrupted_generations(database_url)
        assert recovered >= 1

        task_row = _row(database_url, "remote_task", task_id)
        assert task_row["status"] == "failed"
        assert task_row["error_code"] == CODE_GENERATION_INTERRUPTED
        checkpoint = _row(database_url, "workflow_checkpoint", task_id)
        assert checkpoint["states"] == [INTERRUPTED_CHECKPOINT_STATE]

    def test_analyzing_with_analyzed_checkpoint_corrected(self, tables_config):
        """已有 analyzed 检查点的遗留 analyzing → 改判 analyzed（决策可恢复）。"""
        database_url = tables_config.DATABASE_URL
        with _session(database_url) as factory:
            user_id = (
                UserAccountRepository(factory)
                .create(login_name=f"{ALICE}-2", password_hash=auth_service.hash_password(PASSWORD))
                .id
            )
            task_id = _seed_task(
                factory, user_id, status="analyzing", client_task_id="recover-analyzing-2"
            )
            _seed_analyzed_checkpoint(factory, task_id)

        recover_interrupted_generations(database_url)

        task_row = _row(database_url, "remote_task", task_id)
        assert task_row["status"] == "analyzed"
        assert task_row["error_code"] is None
        # 不补写 failed@interrupted（analyzed 检查点是权威终态记录）
        checkpoint = _row(database_url, "workflow_checkpoint", task_id)
        assert checkpoint["states"] == ["analyzed"]

    def test_analyzed_row_untouched(self, tables_config):
        """analyzed 稳定暂停态：恢复零触碰（决策在检查点，无执行线程依赖）。"""
        database_url = tables_config.DATABASE_URL
        with _session(database_url) as factory:
            user_id = (
                UserAccountRepository(factory)
                .create(login_name=f"{ALICE}-3", password_hash=auth_service.hash_password(PASSWORD))
                .id
            )
            task_id = _seed_task(
                factory, user_id, status="analyzed", client_task_id="recover-analyzed-3"
            )
            _seed_analyzed_checkpoint(factory, task_id)

        recover_interrupted_generations(database_url)

        task_row = _row(database_url, "remote_task", task_id)
        assert task_row["status"] == "analyzed"
        assert task_row["error_code"] is None

    def test_generating_recovery_unaffected(self, tables_config):
        """交叉断言：扩展后 generating 遗留恢复语义不变（failed + interrupted 检查点）。"""
        database_url = tables_config.DATABASE_URL
        with _session(database_url) as factory:
            user_id = (
                UserAccountRepository(factory)
                .create(login_name=f"{ALICE}-4", password_hash=auth_service.hash_password(PASSWORD))
                .id
            )
            task_id = _seed_task(
                factory, user_id, status="generating", client_task_id="recover-generating-4"
            )

        recover_interrupted_generations(database_url)

        task_row = _row(database_url, "remote_task", task_id)
        assert task_row["status"] == "failed"
        assert task_row["error_code"] == CODE_GENERATION_INTERRUPTED
        checkpoint = _row(database_url, "workflow_checkpoint", task_id)
        assert checkpoint["states"] == [INTERRUPTED_CHECKPOINT_STATE]
