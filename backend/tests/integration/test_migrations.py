"""迁移集成测试：空库升级、幂等、回滚重建、表集合一致性、预留表不建。

MySQL 版（2026-09-04 引擎切换）：每用例经 mysql_schema fixture 独立建库，
alembic CLI 以 `-x db=<DSN>` 对该库执行真实迁移链；列/索引/外键断言走
information_schema（替代 SQLite 时代的 PRAGMA table_info）。

0002（remote_task 增 task_type/prompt_hash）覆盖：结构落地与默认值、
v1 既有行回填、downgrade -1 往返无损（含索引/外键保留）与列级模型一致性。
"""

from collections.abc import Iterator
from typing import Any

import pytest
from sqlalchemy import text
from sqlalchemy.engine import Engine

from src.persistence.db import create_database_engine
from src.persistence.models import MVP_TABLE_NAMES, ModelBase

# v1 结构下 remote_task 的全部列（0002 新增两列之外的基准集合）
V1_REMOTE_TASK_COLUMNS = {
    "id",
    "user_id",
    "client_task_id",
    "status",
    "analysis_version",
    "provider_id",
    "model_id",
    "adapter_version",
    "capability_version",
    "file_set_hash",
    "error_code",
    "created_at",
    "updated_at",
}

# 迁移到 head 后应存在的表：7 张业务表 + alembic 版本表
EXPECTED_TABLES = {*MVP_TABLE_NAMES, "alembic_version"}


@pytest.fixture()
def db_engine(mysql_schema: str) -> Iterator[Engine]:
    """指向每用例库的 engine：information_schema 断言与种子数据共用。

    用例结束立即 dispose，保证 mysql_schema 的 DROP SCHEMA 不被残留连接阻塞。
    """
    engine = create_database_engine(mysql_schema)
    yield engine
    engine.dispose()


def _table_names(engine: Engine) -> set[str]:
    """读取当前库（DATABASE()）内全部表名，直连不走 ORM。"""
    with engine.connect() as connection:
        rows = connection.execute(
            text("SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE()")
        )
        return {row[0] for row in rows}


def _table_columns(engine: Engine, table: str) -> dict[str, dict[str, Any]]:
    """读取列名 → 元信息（column_type / is_nullable / column_default）。"""
    with engine.connect() as connection:
        rows = connection.execute(
            text(
                "SELECT column_name, column_type, is_nullable, column_default"
                " FROM information_schema.columns"
                " WHERE table_schema = DATABASE() AND table_name = :table"
            ),
            {"table": table},
        )
        return {row[0]: {"type": row[1], "nullable": row[2], "default": row[3]} for row in rows}


def _index_names(engine: Engine, table: str) -> set[str]:
    """读取表上全部索引名（batch/原生 ALTER 后的索引保留断言用）。"""
    with engine.connect() as connection:
        rows = connection.execute(
            text(
                "SELECT DISTINCT index_name FROM information_schema.statistics"
                " WHERE table_schema = DATABASE() AND table_name = :table"
            ),
            {"table": table},
        )
        return {row[0] for row in rows}


def _fk_referenced_tables(engine: Engine, table: str) -> set[str]:
    """读取表上外键引用的父表集合。"""
    with engine.connect() as connection:
        rows = connection.execute(
            text(
                "SELECT DISTINCT referenced_table_name"
                " FROM information_schema.key_column_usage"
                " WHERE table_schema = DATABASE() AND table_name = :table"
                " AND referenced_table_name IS NOT NULL"
            ),
            {"table": table},
        )
        return {row[0] for row in rows}


def _seed_remote_task(engine: Engine, *, task_type: str | None = None) -> None:
    """绕开 ORM 直接写入一行合法 remote_task（含前置 user_account），模拟既有数据。

    task_type 为 None 时不写该列：在 0001 结构（列不存在）与 head（触发库默认值）
    两种形态下都可复用；user 同步插入，保证外键关系完整。
    """
    columns = [
        "id",
        "user_id",
        "client_task_id",
        "status",
        "analysis_version",
        "provider_id",
        "model_id",
        "adapter_version",
        "capability_version",
        "file_set_hash",
        "created_at",
        "updated_at",
    ]
    values: list[str] = [
        "task-seed",
        "user-seed",
        "client-seed",
        "created",
        "1",
        "mock",
        "mock-mini",
        "md-1",
        "cap-1",
        "f" * 64,
        "2026-09-02 10:00:00",
        "2026-09-02 10:00:00",
    ]
    if task_type is not None:
        # head 结构下显式写入任务类型（回填验证用 'generate' 制造差异）
        columns.insert(5, "task_type")
        values.insert(5, task_type)
    placeholders = ", ".join(f":{column}" for column in columns)
    with engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO user_account (id, login_name, password_hash, status,"
                " created_at, updated_at) VALUES"
                " ('user-seed', 'seed@example.com', 'hashed-secret', 'active',"
                " '2026-09-02 10:00:00', '2026-09-02 10:00:00')"
            )
        )
        connection.execute(
            text(f"INSERT INTO remote_task ({', '.join(columns)}) VALUES ({placeholders})"),
            dict(zip(columns, values, strict=True)),
        )


def _fetch_seeded_remote_task(engine: Engine) -> dict[str, Any]:
    """读取种子任务行（按固定 id 定位），供回填与往返断言使用。"""
    with engine.connect() as connection:
        row = connection.execute(
            text("SELECT * FROM remote_task WHERE id = 'task-seed'")
        ).mappings()
        return dict(row.one())


def test_upgrade_head_on_empty_db(mysql_alembic, mysql_schema, db_engine):
    """空库 upgrade head 后应出现全部 7 张业务表 + alembic_version。"""
    mysql_alembic("upgrade", "head", dsn=mysql_schema)
    assert _table_names(db_engine) == EXPECTED_TABLES


def test_upgrade_head_is_idempotent(mysql_alembic, mysql_schema, db_engine):
    """重复 upgrade head 不报错且表集合不变（幂等）。"""
    dsn = mysql_schema
    mysql_alembic("upgrade", "head", dsn=dsn)
    mysql_alembic("upgrade", "head", dsn=dsn)
    assert _table_names(db_engine) == EXPECTED_TABLES


def test_downgrade_base_then_upgrade_again(mysql_alembic, mysql_schema, db_engine):
    """downgrade base 后业务表全部删除，且可再次 upgrade 重建。"""
    dsn = mysql_schema
    mysql_alembic("upgrade", "head", dsn=dsn)
    mysql_alembic("downgrade", "base", dsn=dsn)
    remaining = _table_names(db_engine)
    for table in MVP_TABLE_NAMES:
        assert table not in remaining, f"downgrade base 后 {table} 仍存在"
    mysql_alembic("upgrade", "head", dsn=dsn)
    assert _table_names(db_engine) == EXPECTED_TABLES


def test_provider_user_grant_not_created(mysql_alembic, mysql_schema, db_engine):
    """provider_user_grant 属校级 API 阶段预留：模型与迁移都不得建表。"""
    mysql_alembic("upgrade", "head", dsn=mysql_schema)
    assert "provider_user_grant" not in _table_names(db_engine)
    assert "provider_user_grant" not in ModelBase.metadata.tables


def test_migration_tables_match_model_metadata(mysql_alembic, mysql_schema, db_engine):
    """迁移产出的业务表集合 = 模型元数据表集合（防文档/实现漂移）。"""
    mysql_alembic("upgrade", "head", dsn=mysql_schema)
    assert _table_names(db_engine) - {"alembic_version"} == set(ModelBase.metadata.tables)


def test_migration_columns_match_model_metadata(mysql_alembic, mysql_schema, db_engine):
    """迁移产出的每张业务表列集合 = 模型元数据列集合（0002 后防两列漂移）。

    列级守卫：模型新增 task_type/prompt_hash 而迁移漏改（或反之）时，
    表级集合比对无法发现的漂移在这里被拦截。集合比较不关心顺序——
    MySQL 原生 ALTER 追加列到表尾。
    """
    mysql_alembic("upgrade", "head", dsn=mysql_schema)
    for table in ModelBase.metadata.tables.values():
        db_columns = set(_table_columns(db_engine, table.name))
        model_columns = set(table.columns.keys())
        assert db_columns == model_columns, (
            f"{table.name} 列集合与模型不一致: 仅库有={db_columns - model_columns},"
            f" 仅模型有={model_columns - db_columns}"
        )


def test_provider_config_unique_active_index_shape(mysql_alembic, mysql_schema, db_engine):
    """MySQL 基线口径锁定：is_active 可空无默认 + (provider_id, is_active) 唯一索引。

    2026-09-04 基线重置后的冻结期望（对应 SHOW CREATE TABLE 的
    `UNIQUE KEY uq_provider_config_active (provider_id, is_active)` 与
    `is_active tinyint(1) DEFAULT NULL`）：历史行靠 NULL 放行、激活行至多一条。
    """
    mysql_alembic("upgrade", "head", dsn=mysql_schema)
    is_active = _table_columns(db_engine, "provider_config")["is_active"]
    assert is_active["nullable"] == "YES"
    assert is_active["default"] is None

    with db_engine.connect() as connection:
        rows = connection.execute(
            text(
                "SELECT seq_in_index, column_name, MAX(non_unique) AS non_unique"
                " FROM information_schema.statistics"
                " WHERE table_schema = DATABASE() AND table_name = 'provider_config'"
                " AND index_name = 'uq_provider_config_active'"
                " GROUP BY seq_in_index, column_name ORDER BY seq_in_index"
            )
        ).all()
    # 唯一索引按 (provider_id, is_active) 顺序建，且 non_unique=0
    assert [(row[0], row[1]) for row in rows] == [(1, "provider_id"), (2, "is_active")]
    assert all(row[2] == 0 for row in rows)


def test_remote_task_generation_columns_present_at_head(mysql_alembic, mysql_schema, db_engine):
    """0002 落地后 remote_task 含 task_type（非空、默认 form_fill）与 prompt_hash（可空）。"""
    mysql_alembic("upgrade", "head", dsn=mysql_schema)
    columns = _table_columns(db_engine, "remote_task")
    assert set(columns) == V1_REMOTE_TASK_COLUMNS | {"task_type", "prompt_hash"}

    task_type = columns["task_type"]
    assert task_type["type"] == "varchar(20)"
    assert task_type["nullable"] == "NO"
    # server_default 落库为字面量默认值，是 v1 行回填的保证
    assert task_type["default"] == "form_fill"

    prompt_hash = columns["prompt_hash"]
    assert prompt_hash["type"] == "varchar(64)"
    assert prompt_hash["nullable"] == "YES"
    assert prompt_hash["default"] is None


def test_upgrade_backfills_task_type_for_v1_rows(mysql_alembic, mysql_schema, db_engine):
    """0001 既有任务行升级 0002 后：task_type 回填 'form_fill'，prompt_hash 为 NULL。"""
    dsn = mysql_schema
    mysql_alembic("upgrade", "0001", dsn=dsn)
    assert "task_type" not in _table_columns(db_engine, "remote_task")
    _seed_remote_task(db_engine)

    mysql_alembic("upgrade", "head", dsn=dsn)
    row = _fetch_seeded_remote_task(db_engine)
    assert row["task_type"] == "form_fill"
    assert row["prompt_hash"] is None
    # v1 既有列不因迁移丢失
    assert row["client_task_id"] == "client-seed"
    assert row["file_set_hash"] == "f" * 64


def test_downgrade_one_then_upgrade_head_roundtrip_lossless(mysql_alembic, mysql_schema, db_engine):
    """head → downgrade -1 → head 往返：两列对称增删，v1 数据/索引/外键无损。"""
    dsn = mysql_schema
    mysql_alembic("upgrade", "head", dsn=dsn)
    # head 结构下写入 generate 任务，制造与默认值有差异的行
    _seed_remote_task(db_engine, task_type="generate")

    mysql_alembic("downgrade", "-1", dsn=dsn)
    columns = _table_columns(db_engine, "remote_task")
    assert set(columns) == V1_REMOTE_TASK_COLUMNS
    row = _fetch_seeded_remote_task(db_engine)
    assert row["client_task_id"] == "client-seed"
    assert row["analysis_version"] == 1

    mysql_alembic("upgrade", "head", dsn=dsn)
    columns = _table_columns(db_engine, "remote_task")
    assert set(columns) == V1_REMOTE_TASK_COLUMNS | {"task_type", "prompt_hash"}
    # 降级丢列重建后行仍在：v1 列原样，0002 列回到 server_default 回填值
    row = _fetch_seeded_remote_task(db_engine)
    assert row["task_type"] == "form_fill"
    assert row["prompt_hash"] is None
    assert row["file_set_hash"] == "f" * 64

    # 0002 在 MySQL 下退化为原生 ALTER（不重建表），v1 的索引与外键必须原样保留
    assert {
        "PRIMARY",
        "ix_remote_task_user_id",
        "ix_remote_task_user_client",
    } <= _index_names(db_engine, "remote_task")
    assert _fk_referenced_tables(db_engine, "remote_task") == {"user_account"}
