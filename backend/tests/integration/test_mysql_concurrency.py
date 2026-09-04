"""MySQL 并发插入验收（2026-09-04 迁移批次步骤 9）。

立项目标的直接证明：SQLite 整库单写并发锁下，多线程同时创建任务、写
工作流检查点与审计行会出现 "database is locked"；MySQL（InnoDB 行级锁）
下同样的并发负载应全部成功。测试模拟应用真实形态——每个线程独立引擎与
会话工厂（等价于多个并发请求各自建连接），用 Barrier 对齐起跑以最大化
写冲突窗口，最终以行数精确对账。
"""

from __future__ import annotations

import threading
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker

from src.persistence.db import create_database_engine
from src.persistence.models import ModelBase
from src.persistence.repositories import (
    ProviderActivationAuditRepository,
    RemoteTaskRepository,
    UserAccountRepository,
    WorkflowCheckpointRepository,
)

# 并发形态：8 线程 × 5 轮，分摊到 4 个用户（同用户跨线程也有行级并发）
THREADS = 8
ITERATIONS = 5
USERS = 4
TOTAL = THREADS * ITERATIONS

_FINGERPRINT = "a" * 64  # 64 位 hex 指纹占位（并发对账不依赖内容）


@pytest.fixture
def mysql_engine(mysql_schema: str) -> Engine:
    """每个并发用例独立的 MySQL schema：建全部表，用例毕由 fixture 回收。"""
    engine = create_database_engine(mysql_schema)
    ModelBase.metadata.create_all(engine)
    yield engine
    engine.dispose()


def _seed_users(factory: sessionmaker[Session]) -> list[str]:
    """预置 4 个真实用户行（remote_task 外键需要）。"""
    repo = UserAccountRepository(factory)
    return [
        repo.create(login_name=f"conc_user_{index}", password_hash="hashed").id
        for index in range(USERS)
    ]


def _worker(
    user_id: str,
    thread_index: int,
    barrier: threading.Barrier,
    dsn: str,
    errors: list[str],
) -> None:
    """单线程负载：独立引擎/会话工厂（与 per-request 形态一致），
    每轮创建任务 → 写检查点 → 追加审计，任一异常记录后继续以暴露冲突面。
    """
    engine = create_database_engine(dsn)
    factory = sessionmaker(bind=engine, class_=Session, expire_on_commit=False)
    try:
        barrier.wait(timeout=30)
        for i in range(ITERATIONS):
            label = f"t{thread_index}-i{i}"
            try:
                task = RemoteTaskRepository(factory).create(
                    user_id=user_id,
                    client_task_id=f"conc-{uuid4().hex[:12]}",
                    provider_id="mock",
                    model_id="easyfill-direct-mock-v1",
                    adapter_version="1.0.0",
                    capability_version="direct-context-v1",
                    file_set_hash=_FINGERPRINT,
                    task_type="generate",
                    prompt_hash=_FINGERPRINT,
                )
                WorkflowCheckpointRepository(factory).save(
                    remote_task_id=task.id,
                    analysis_version=task.analysis_version,
                    version=1,
                    workflow_state="completed",
                    request_summary_json={"node": "generate_output", "file_count": 1},
                )
                ProviderActivationAuditRepository(factory).append(
                    provider_id="mock",
                    action="verify",
                    operator=f"conc-{label}",
                    result_code="OK",
                )
            except Exception as exc:  # noqa: BLE001 —— 并发对账需要收集全部异常
                errors.append(f"{label}: {type(exc).__name__}: {exc}")
    finally:
        engine.dispose()


def test_concurrent_inserts_all_succeed_exact_rows(mysql_engine: Engine, mysql_schema: str) -> None:
    """8 线程并发写三表：零异常、零丢失，行数精确对账。

    对照说明：同负载在 SQLite（整库单写锁）下会触发 OperationalError
    "database is locked"——这正是本批次切换 MySQL 的动因。
    """
    factory = sessionmaker(bind=mysql_engine, class_=Session, expire_on_commit=False)
    user_ids = _seed_users(factory)

    barrier = threading.Barrier(THREADS)
    errors: list[str] = []
    with ThreadPoolExecutor(max_workers=THREADS) as pool:
        futures = [
            pool.submit(_worker, user_ids[index % USERS], index, barrier, mysql_schema, errors)
            for index in range(THREADS)
        ]
        for future in futures:
            future.result(timeout=120)

    assert errors == [], f"并发写入出现 {len(errors)} 个异常（前 5 个）：{errors[:5]}"

    # 行数精确对账：任务 / 检查点 / 审计均应为 线程数 × 每线程轮数
    with mysql_engine.connect() as conn:
        task_count = conn.execute(text("SELECT COUNT(*) FROM remote_task")).scalar_one()
        checkpoint_count = conn.execute(
            text("SELECT COUNT(*) FROM workflow_checkpoint")
        ).scalar_one()
        audit_count = conn.execute(
            text("SELECT COUNT(*) FROM provider_activation_audit")
        ).scalar_one()
        per_user = (
            conn.execute(
                text("SELECT COUNT(*) FROM remote_task GROUP BY user_id ORDER BY COUNT(*)")
            )
            .scalars()
            .all()
        )

    assert task_count == TOTAL
    assert checkpoint_count == TOTAL
    assert audit_count == TOTAL
    # 4 个用户每人恰好 THREADS * ITERATIONS / USERS 条（均匀分摊）
    assert sorted(per_user) == [TOTAL // USERS] * USERS
