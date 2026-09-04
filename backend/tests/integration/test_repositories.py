"""仓储层集成测试：7 表最小读写面与事务边界。

覆盖步骤 4 验收点：
- 各表仓储方法在独立 MySQL schema（mysql_schema + 真实迁移链）上的读写行为
  与约束拒绝路径；
- 仓储异常触发回滚：共享事务内半写不落库（异常后相关表内零行）；
- 并发唯一约束冲突：同一登录名并发创建只允许一个赢家；
- provider_activation_audit 只追加：仓储不存在 update/delete 方法；
- 提交纪律：仓储源码不允许出现直接提交调用。
"""

from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, sessionmaker

from src.persistence import repositories
from src.persistence.db import create_session_factory, with_transaction
from src.persistence.models import (
    AuthSession,
    ProviderActivationAudit,
    ProviderConfig,
    ProviderTemporaryFile,
    RemoteTask,
    UserAccount,
    beijing_now,
)
from src.persistence.repositories import (
    AuthSessionRepository,
    ProviderActivationAuditRepository,
    ProviderConfigRepository,
    ProviderTemporaryFileRepository,
    RemoteTaskRepository,
    UserAccountRepository,
    WorkflowCheckpointRepository,
)

# 不存在的 UUID，用于断言外键拒绝与记录缺失路径
MISSING_UUID = "00000000-0000-0000-0000-000000000000"


@pytest.fixture
def session_factory(migrated_engine) -> sessionmaker[Session]:
    """基于已迁移 MySQL schema（integration/conftest：mysql_schema + alembic head）的会话工厂。"""
    return create_session_factory(migrated_engine)


@pytest.fixture
def repos(session_factory: sessionmaker[Session]) -> SimpleNamespace:
    """按表职责聚合 7 个仓储，模拟阶段 4 服务层的组装视角。"""
    return SimpleNamespace(
        users=UserAccountRepository(session_factory),
        auth_sessions=AuthSessionRepository(session_factory),
        tasks=RemoteTaskRepository(session_factory),
        checkpoints=WorkflowCheckpointRepository(session_factory),
        temporary_files=ProviderTemporaryFileRepository(session_factory),
        provider_configs=ProviderConfigRepository(session_factory),
        activation_audit=ProviderActivationAuditRepository(session_factory),
    )


def _create_user(repos: SimpleNamespace, login_name: str = "alice") -> UserAccount:
    """创建测试用户（密码用占位哈希，真实算法阶段 4 定稿）。"""
    return repos.users.create(login_name=login_name, password_hash="hashed-secret")


def _create_task(
    repos: SimpleNamespace, user_id: str, client_task_id: str = "client-1"
) -> RemoteTask:
    """创建测试远程任务（Mock Provider 绑定四元组）。"""
    return repos.tasks.create(
        user_id=user_id,
        client_task_id=client_task_id,
        provider_id="mock",
        model_id="mock-mini",
        adapter_version="md-1",
        capability_version="cap-1",
        file_set_hash="a" * 64,
    )


# ---------- user_account：创建 / 按登录名查 ----------


def test_user_account_create_and_find_by_login_name(repos):
    """创建后可按登录名查回；未注册登录名返回 None。"""
    created = _create_user(repos, "alice")
    found = repos.users.find_by_login_name("alice")
    assert found is not None
    assert found.id == created.id
    assert found.password_hash == "hashed-secret"
    assert repos.users.find_by_login_name("nobody") is None


def test_user_account_duplicate_login_rejected(repos):
    """登录名唯一：重复创建由唯一约束拒绝。"""
    _create_user(repos, "alice")
    with pytest.raises(IntegrityError):
        repos.users.create(login_name="alice", password_hash="another-hash")


# ---------- auth_session：签发 / 撤销记录 ----------


def test_auth_session_issue_and_revoke(repos, session_factory):
    """签发落库、撤销补写 revoked_at（幂等）、未知 token 返回 False。"""
    user = _create_user(repos)
    expires_at = beijing_now() + timedelta(hours=1)
    record = repos.auth_sessions.issue(token_id="jti-1", user_id=user.id, expires_at=expires_at)
    assert record.session_version == 1

    assert repos.auth_sessions.revoke("jti-1") is True
    assert repos.auth_sessions.revoke("jti-1") is True
    assert repos.auth_sessions.revoke("missing-jti") is False

    # 撤销时间确实落库且只写一次
    with session_factory() as session:
        persisted = session.get(AuthSession, "jti-1")
    assert persisted is not None
    assert persisted.revoked_at is not None

    # 外键守卫：为不存在的用户签发会话被拒绝
    with pytest.raises(IntegrityError):
        repos.auth_sessions.issue(
            token_id="jti-orphan", user_id=MISSING_UUID, expires_at=expires_at
        )


# ---------- remote_task：创建 / 按用户查 ----------


def test_remote_task_create_and_list_by_user(repos):
    """按用户查询只返回该用户任务，且默认状态与 Analysis Version 正确。"""
    alice = _create_user(repos, "alice")
    bob = _create_user(repos, "bob")
    task_one = _create_task(repos, alice.id, client_task_id="c-1")
    task_two = _create_task(repos, alice.id, client_task_id="c-2")
    _create_task(repos, bob.id, client_task_id="c-3")

    tasks = repos.tasks.list_by_user(alice.id)
    assert {task.id for task in tasks} == {task_one.id, task_two.id}
    assert all(task.status == "created" for task in tasks)
    assert all(task.analysis_version == 1 for task in tasks)


def test_remote_task_foreign_key_enforced(repos):
    """仓储层外键守卫：为不存在的用户创建任务被拒绝。"""
    with pytest.raises(IntegrityError):
        repos.tasks.create(
            user_id=MISSING_UUID,
            client_task_id="c-orphan",
            provider_id="mock",
            model_id="mock-mini",
            adapter_version="md-1",
            capability_version="cap-1",
            file_set_hash="a" * 64,
        )


# ---------- workflow_checkpoint：保存 / 按任务版本读 ----------


def test_workflow_checkpoint_save_and_read_by_task_version(repos):
    """按（任务，分析版本）读取且按序号升序；重复序号被唯一约束拒绝。"""
    user = _create_user(repos)
    task = _create_task(repos, user.id)

    repos.checkpoints.save(
        remote_task_id=task.id,
        analysis_version=1,
        version=1,
        workflow_state="await_human_review",
        field_decisions_json={"field_a": "conflict"},
    )
    repos.checkpoints.save(
        remote_task_id=task.id,
        analysis_version=1,
        version=2,
        workflow_state="ready_to_fill",
    )
    # 其他分析版本的检查点不得串读
    repos.checkpoints.save(
        remote_task_id=task.id,
        analysis_version=2,
        version=1,
        workflow_state="created",
    )

    checkpoints = repos.checkpoints.list_by_task_version(task.id, 1)
    assert [checkpoint.version for checkpoint in checkpoints] == [1, 2]
    assert checkpoints[0].field_decisions_json == {"field_a": "conflict"}

    with pytest.raises(IntegrityError):
        repos.checkpoints.save(
            remote_task_id=task.id,
            analysis_version=1,
            version=1,
            workflow_state="await_human_review",
        )


# ---------- provider_temporary_file：登记 / 清理状态流转 ----------


def test_provider_temporary_file_register_and_cleanup_transition(repos, session_factory):
    """登记默认 pending；状态流转可带脱敏错误码；值域外拒绝、缺失返回 False。"""
    user = _create_user(repos)
    task = _create_task(repos, user.id)
    record = repos.temporary_files.register(
        remote_task_id=task.id,
        analysis_version=1,
        provider_id="mock",
        provider_file_id="file-echo",
        content_hash="b" * 64,
        expires_at=beijing_now() + timedelta(hours=24),
    )
    assert record.cleanup_status == "pending"

    assert (
        repos.temporary_files.transition_cleanup_status(record.id, cleanup_status="deleted") is True
    )
    assert (
        repos.temporary_files.transition_cleanup_status(
            record.id, cleanup_status="failed", cleanup_error_code="PROVIDER_TIMEOUT"
        )
        is True
    )
    with session_factory() as session:
        persisted = session.get(ProviderTemporaryFile, record.id)
    assert persisted is not None
    assert persisted.cleanup_status == "failed"
    assert persisted.cleanup_error_code == "PROVIDER_TIMEOUT"

    with pytest.raises(ValueError, match="非法清理状态"):
        repos.temporary_files.transition_cleanup_status(record.id, cleanup_status="vanished")
    assert (
        repos.temporary_files.transition_cleanup_status(MISSING_UUID, cleanup_status="expired")
        is False
    )


# ---------- provider_config：读激活项 ----------


def test_provider_config_find_active(session_factory, repos):
    """只返回 is_active 行；未激活或未知 Provider 返回 None。

    本阶段 provider_config 只有读面，配置行用原始会话播种。
    is_active 三值语义（2026-09-04 MySQL 基线冻结）：激活=True、失活/历史
    行=None（非激活不写 False——(provider_id, is_active) 唯一索引忽略 NULL，
    同一 Provider 可积累多条 NULL 历史行）。
    """
    with session_factory() as session, with_transaction(session):
        session.add(
            ProviderConfig(
                provider_id="bailian",
                adapter_version="md-1",
                capability_version="cap-1",
                model_id="qwen-max",
                is_active=True,
            )
        )
        session.add(
            ProviderConfig(
                provider_id="bailian",
                adapter_version="md-0",
                capability_version="cap-0",
                model_id="qwen-max",
                is_active=None,
            )
        )
        session.add(
            ProviderConfig(
                provider_id="school",
                adapter_version="md-1",
                capability_version="cap-1",
                model_id="school-v1",
                is_active=None,
            )
        )

    active = repos.provider_configs.find_active("bailian")
    assert active is not None
    assert active.adapter_version == "md-1"
    assert active.is_active is True
    assert repos.provider_configs.find_active("school") is None
    assert repos.provider_configs.find_active("unknown-provider") is None


# ---------- provider_activation_audit：只追加 ----------


def test_provider_activation_audit_append_only(repos, session_factory):
    """审计只追加：无 update/delete 方法、无 updated_at 列、追加不覆盖历史。"""
    entry = repos.activation_audit.append(
        provider_id="bailian",
        action="activate",
        operator="admin",
        old_version="md-0+cap-0",
        new_version="md-1+cap-1",
        result_code="OK",
    )
    assert entry.created_at is not None

    # 仓储面：刻意不提供更新/删除方法（审计不可篡改）
    assert not hasattr(repos.activation_audit, "update")
    assert not hasattr(repos.activation_audit, "delete")
    # 模型面：追加型设计，无 updated_at 列
    assert "updated_at" not in ProviderActivationAudit.__table__.columns

    # 追加语义：第二条记录独立存在，历史不被覆盖
    repos.activation_audit.append(
        provider_id="bailian", action="rollback", operator="admin", result_code="OK"
    )
    with session_factory() as session:
        assert session.query(ProviderActivationAudit).count() == 2

    with pytest.raises(ValueError, match="非法审计动作"):
        repos.activation_audit.append(
            provider_id="bailian", action="explode", operator="admin", result_code="OK"
        )


# ---------- 事务边界 ----------


def test_repository_error_in_shared_transaction_rolls_back(repos, session_factory):
    """共享事务中仓储异常触发回滚：半写不落库，异常后相关表内零行。"""
    with pytest.raises(ValueError, match="非法审计动作"):
        with session_factory() as session, with_transaction(session):
            # 第一步合法写入（同一事务内 flush 成功）
            repos.users.create(login_name="alice", password_hash="hashed-secret", session=session)
            # 第二步仓储校验失败抛错 -> 调用方事务整体回滚
            repos.activation_audit.append(
                provider_id="bailian",
                action="explode",
                operator="admin",
                result_code="OK",
                session=session,
            )

    # 验收断言：异常后相关表内零行（第一步半写必须被回滚）
    with session_factory() as session:
        assert session.query(UserAccount).count() == 0
        assert session.query(ProviderActivationAudit).count() == 0


def test_concurrent_duplicate_login_single_winner(session_factory):
    """并发唯一约束冲突路径：同一登录名并发创建，恰好一个赢家落库。"""
    user_repository = UserAccountRepository(session_factory)

    def _create(_index: int) -> str:
        try:
            user_repository.create(login_name="race-login", password_hash="hashed-secret")
            return "ok"
        except IntegrityError:
            return "conflict"

    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(_create, range(4)))

    assert results.count("ok") == 1
    assert results.count("conflict") == 3
    with session_factory() as session:
        assert session.query(UserAccount).count() == 1


def test_repositories_never_commit_directly():
    """提交纪律：仓储源码不允许出现直接提交调用（rg 验收的测试化）。"""
    source = Path(repositories.__file__).read_text(encoding="utf-8")
    assert "session.commit" not in source
    assert ".commit(" not in source
