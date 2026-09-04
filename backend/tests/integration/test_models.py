"""模型行为集成测试：唯一约束、外键开启、事务助手与无客户端路径列。

MySQL 版（2026-09-04 引擎切换）：每用例经 mysql_schema fixture 独立建库，
先跑真实迁移链到 head 再取 engine（结构即发布口径）。

0002（remote_task 增 task_type/prompt_hash）覆盖：ORM 默认值与显式读写，
保证模型定义与迁移结构对齐。
"""

from collections.abc import Iterator
from datetime import timedelta

import pytest
from sqlalchemy.engine import Engine
from sqlalchemy.exc import IntegrityError

from src.persistence.db import create_database_engine, create_session_factory, with_transaction
from src.persistence.models import (
    ModelBase,
    ProviderConfig,
    ProviderTemporaryFile,
    RemoteTask,
    UserAccount,
    beijing_now,
)


@pytest.fixture()
def migrated_engine(mysql_schema: str, mysql_alembic) -> Iterator[Engine]:
    """升级到 head 的每用例 MySQL 库 engine（模块级覆盖旧的 SQLite 版夹具）。

    用例结束先 dispose 连接池，再由 mysql_schema 的 finally DROP SCHEMA 回收库。
    """
    mysql_alembic("upgrade", "head", dsn=mysql_schema)
    engine = create_database_engine(mysql_schema)
    yield engine
    engine.dispose()


def _insert_user_and_task(session, login_name: str) -> str:
    """插入合法的 user_account + remote_task 链路，返回任务 ID。"""
    user = UserAccount(login_name=login_name, password_hash="hashed-secret")
    session.add(user)
    session.flush()
    task = RemoteTask(
        user_id=user.id,
        client_task_id="client-1",
        provider_id="mock",
        model_id="mock-mini",
        adapter_version="md-1",
        capability_version="cap-1",
        file_set_hash="a" * 64,
    )
    session.add(task)
    session.flush()
    return task.id


def test_no_client_path_columns():
    """安全契约：任何表不得出现 path / local_ref 类客户端路径列。"""
    banned_tokens = ("path", "local_ref")
    for table in ModelBase.metadata.tables.values():
        for column in table.columns:
            lowered = column.name.lower()
            for token in banned_tokens:
                assert token not in lowered, (
                    f"{table.name}.{column.name} 含疑似客户端路径列名 {token!r}"
                )


def test_foreign_keys_enforced(migrated_engine):
    """InnoDB 原生 enforce 外键：伪造 user_id 的任务插入被外键约束拒绝。"""
    factory = create_session_factory(migrated_engine)
    with pytest.raises(IntegrityError):
        with factory() as session, with_transaction(session):
            session.add(
                RemoteTask(
                    user_id="00000000-0000-0000-0000-000000000000",
                    client_task_id="client-orphan",
                    provider_id="mock",
                    model_id="mock-mini",
                    adapter_version="md-1",
                    capability_version="cap-1",
                    file_set_hash="a" * 64,
                )
            )


def test_provider_temporary_file_unique_triple(migrated_engine):
    """(remote_task_id, analysis_version, provider_file_id) 唯一约束生效。"""
    factory = create_session_factory(migrated_engine)
    with factory() as session, with_transaction(session):
        task_id = _insert_user_and_task(session, "alice")

    base_kwargs = {
        "remote_task_id": task_id,
        "analysis_version": 1,
        "provider_id": "mock",
        "provider_file_id": "file-echo",
        "content_hash": "b" * 64,
        # expires_at 非空：以 24 小时后的北京时间作为测试值
        "expires_at": beijing_now() + timedelta(hours=24),
    }
    with factory() as session, with_transaction(session):
        session.add(ProviderTemporaryFile(**base_kwargs))
    # 同三元组重复登记必须被唯一约束拒绝
    with pytest.raises(IntegrityError):
        with factory() as session, with_transaction(session):
            session.add(ProviderTemporaryFile(**base_kwargs))
    # 不同 provider_file_id 的登记不受约束影响
    with factory() as session, with_transaction(session):
        session.add(ProviderTemporaryFile(**{**base_kwargs, "provider_file_id": "file-2"}))


def test_provider_config_single_active_row(migrated_engine):
    """同一 Provider 至多一个激活配置：(provider_id, is_active) 唯一索引。

    MySQL NULL 语义（2026-09-04 基线冻结）：唯一索引忽略 NULL，
    历史/停用行（is_active=NULL）可多条共存，激活行（is_active=1）至多一条。
    """
    factory = create_session_factory(migrated_engine)
    common_kwargs = {
        "provider_id": "bailian",
        "adapter_version": "md-1",
        "capability_version": "cap-1",
        "model_id": "qwen-max",
    }
    with factory() as session, with_transaction(session):
        session.add(ProviderConfig(**common_kwargs, is_active=True))
    # 第二条激活行违反 (provider_id, is_active=1) 唯一索引
    with pytest.raises(IntegrityError):
        with factory() as session, with_transaction(session):
            session.add(ProviderConfig(**common_kwargs, is_active=True))
    # 历史行（NULL）不受唯一索引约束：多条共存，且与激活行互不冲突
    with factory() as session, with_transaction(session):
        session.add(ProviderConfig(**common_kwargs, is_active=None))
    with factory() as session, with_transaction(session):
        session.add(ProviderConfig(**common_kwargs, is_active=None))
    with factory() as session:
        stored = session.query(ProviderConfig).filter_by(provider_id="bailian").all()
    assert sum(1 for row in stored if row.is_active is True) == 1
    assert sum(1 for row in stored if row.is_active is None) == 2


def test_with_transaction_commit_and_rollback(migrated_engine):
    """事务助手：正常路径提交，异常路径回滚且半写不落库。"""
    factory = create_session_factory(migrated_engine)
    with factory() as session, with_transaction(session):
        session.add(UserAccount(login_name="u1", password_hash="h1"))

    with pytest.raises(RuntimeError, match="boom"):
        with factory() as session, with_transaction(session):
            session.add(UserAccount(login_name="u2", password_hash="h2"))
            raise RuntimeError("boom")

    with factory() as session:
        login_names = [user.login_name for user in session.query(UserAccount).all()]
    assert login_names == ["u1"]


def test_remote_task_generation_column_defaults(migrated_engine):
    """0002 模型对齐：不传两列时 ORM 默认 task_type='form_fill'、prompt_hash 为空。"""
    factory = create_session_factory(migrated_engine)
    with factory() as session, with_transaction(session):
        task_id = _insert_user_and_task(session, "carol")

    # 换新会话从库中读回，验证默认值真实落库而非仅对象内存态
    with factory() as session:
        task = session.get(RemoteTask, task_id)
        assert task.task_type == "form_fill"
        assert task.prompt_hash is None


def test_remote_task_accepts_generate_type_and_prompt_hash(migrated_engine):
    """生成任务两列可显式写入并读回（模型定义与 0002 迁移结构一致）。"""
    factory = create_session_factory(migrated_engine)
    with factory() as session, with_transaction(session):
        user = UserAccount(login_name="dave", password_hash="hashed-secret")
        session.add(user)
        session.flush()
        session.add(
            RemoteTask(
                user_id=user.id,
                client_task_id="client-gen",
                task_type="generate",
                prompt_hash="c" * 64,
                provider_id="mock",
                model_id="mock-mini",
                adapter_version="md-1",
                capability_version="cap-1",
                file_set_hash="a" * 64,
            )
        )

    with factory() as session:
        task = session.query(RemoteTask).filter_by(client_task_id="client-gen").one()
        assert task.task_type == "generate"
        assert task.prompt_hash == "c" * 64
