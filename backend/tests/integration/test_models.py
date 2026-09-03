"""模型行为集成测试：唯一约束、外键开启、事务助手与无客户端路径列。

0002（remote_task 增 task_type/prompt_hash）覆盖：ORM 默认值与显式读写，
保证模型定义与迁移结构对齐。
"""

from datetime import timedelta

import pytest
from sqlalchemy.exc import IntegrityError

from src.persistence.db import create_session_factory, with_transaction
from src.persistence.models import (
    ModelBase,
    ProviderConfig,
    ProviderTemporaryFile,
    RemoteTask,
    UserAccount,
    beijing_now,
)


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
    """engine 必须开启 foreign_keys=ON：伪造 user_id 的任务插入被外键约束拒绝。"""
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
    """同一 Provider 至多一个激活配置（is_active 部分唯一索引）。"""
    factory = create_session_factory(migrated_engine)
    common_kwargs = {
        "provider_id": "bailian",
        "adapter_version": "md-1",
        "capability_version": "cap-1",
        "model_id": "qwen-max",
        "is_active": True,
    }
    with factory() as session, with_transaction(session):
        session.add(ProviderConfig(**common_kwargs))
    with pytest.raises(IntegrityError):
        with factory() as session, with_transaction(session):
            session.add(ProviderConfig(**common_kwargs))
    # 未激活的历史配置行允许多条共存
    with factory() as session, with_transaction(session):
        session.add(ProviderConfig(**{**common_kwargs, "is_active": False}))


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
