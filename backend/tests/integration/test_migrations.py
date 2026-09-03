"""迁移集成测试：空库升级、幂等、回滚重建、表集合一致性、预留表不建。

0002（remote_task 增 task_type/prompt_hash）覆盖：结构落地与默认值、
v1 既有行回填、downgrade -1 往返无损（含索引/外键保留）与列级模型一致性。
"""

import sqlite3
from pathlib import Path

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


def _table_columns(database: Path, table: str) -> dict[str, sqlite3.Row]:
    """读取 PRAGMA table_info：列名 → 元信息（类型 / 非空 / 默认值）。"""

    connection = sqlite3.connect(database)
    connection.row_factory = sqlite3.Row
    try:
        rows = connection.execute(f"PRAGMA table_info({table})").fetchall()
        return {row["name"]: row for row in rows}
    finally:
        connection.close()


def _seed_remote_task(database: Path, *, task_type: str | None = None) -> None:
    """绕开 ORM 直接写入一行合法 remote_task（含前置 user_account），模拟既有数据。

    task_type 为 None 时不写该列：在 0001 结构（列不存在）与 head（触发库默认值）
    两种形态下都可复用；user 同步插入，保证外键关系完整。
    """

    connection = sqlite3.connect(database)
    try:
        connection.execute(
            "INSERT INTO user_account (id, login_name, password_hash, status,"
            " created_at, updated_at) VALUES ('user-seed', 'seed@example.com',"
            " 'hashed-secret', 'active', '2026-09-02 10:00:00', '2026-09-02 10:00:00')"
        )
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
        placeholders = ", ".join("?" for _ in values)
        connection.execute(
            f"INSERT INTO remote_task ({', '.join(columns)}) VALUES ({placeholders})",
            values,
        )
        connection.commit()
    finally:
        connection.close()


def _fetch_seeded_remote_task(database: Path) -> sqlite3.Row:
    """读取种子任务行（按固定 id 定位），供回填与往返断言使用。"""

    connection = sqlite3.connect(database)
    connection.row_factory = sqlite3.Row
    try:
        return connection.execute("SELECT * FROM remote_task WHERE id = 'task-seed'").fetchone()
    finally:
        connection.close()


def test_upgrade_head_on_empty_db(alembic_cli, db_path, sqlite_table_names, expected_tables):
    """空库 upgrade head 后应出现全部 7 张业务表 + alembic_version。"""
    alembic_cli("upgrade", "head", db=db_path)
    assert sqlite_table_names(db_path) == expected_tables


def test_upgrade_head_is_idempotent(alembic_cli, db_path, sqlite_table_names, expected_tables):
    """重复 upgrade head 不报错且表集合不变（幂等）。"""
    alembic_cli("upgrade", "head", db=db_path)
    alembic_cli("upgrade", "head", db=db_path)
    assert sqlite_table_names(db_path) == expected_tables


def test_downgrade_base_then_upgrade_again(
    alembic_cli, db_path, sqlite_table_names, expected_tables
):
    """downgrade base 后业务表全部删除，且可再次 upgrade 重建。"""
    alembic_cli("upgrade", "head", db=db_path)
    alembic_cli("downgrade", "base", db=db_path)
    remaining = sqlite_table_names(db_path)
    for table in MVP_TABLE_NAMES:
        assert table not in remaining, f"downgrade base 后 {table} 仍存在"
    alembic_cli("upgrade", "head", db=db_path)
    assert sqlite_table_names(db_path) == expected_tables


def test_provider_user_grant_not_created(alembic_cli, db_path, sqlite_table_names):
    """provider_user_grant 属校级 API 阶段预留：模型与迁移都不得建表。"""
    alembic_cli("upgrade", "head", db=db_path)
    assert "provider_user_grant" not in sqlite_table_names(db_path)
    assert "provider_user_grant" not in ModelBase.metadata.tables


def test_migration_tables_match_model_metadata(alembic_cli, db_path, sqlite_table_names):
    """迁移产出的业务表集合 = 模型元数据表集合（防文档/实现漂移）。"""
    alembic_cli("upgrade", "head", db=db_path)
    assert sqlite_table_names(db_path) - {"alembic_version"} == set(ModelBase.metadata.tables)


def test_migration_columns_match_model_metadata(alembic_cli, db_path):
    """迁移产出的每张业务表列集合 = 模型元数据列集合（0002 后防两列漂移）。

    列级守卫：模型新增 task_type/prompt_hash 而迁移漏改（或反之）时，
    表级集合比对无法发现的漂移在这里被拦截。集合比较不关心顺序——
    SQLite batch 模式重建表会把新增列追加到表尾。
    """
    alembic_cli("upgrade", "head", db=db_path)
    for table in ModelBase.metadata.tables.values():
        db_columns = set(_table_columns(db_path, table.name))
        model_columns = set(table.columns.keys())
        assert db_columns == model_columns, (
            f"{table.name} 列集合与模型不一致: 仅库有={db_columns - model_columns},"
            f" 仅模型有={model_columns - db_columns}"
        )


def test_remote_task_generation_columns_present_at_head(alembic_cli, db_path):
    """0002 落地后 remote_task 含 task_type（非空、默认 form_fill）与 prompt_hash（可空）。"""
    alembic_cli("upgrade", "head", db=db_path)
    columns = _table_columns(db_path, "remote_task")
    assert set(columns) == V1_REMOTE_TASK_COLUMNS | {"task_type", "prompt_hash"}

    task_type = columns["task_type"]
    assert task_type["type"] == "VARCHAR(20)"
    assert task_type["notnull"] == 1
    # server_default 以带引号字面量落库，是 v1 行回填的保证
    assert task_type["dflt_value"] == "'form_fill'"

    prompt_hash = columns["prompt_hash"]
    assert prompt_hash["type"] == "VARCHAR(64)"
    assert prompt_hash["notnull"] == 0
    assert prompt_hash["dflt_value"] is None


def test_upgrade_backfills_task_type_for_v1_rows(alembic_cli, db_path):
    """0001 既有任务行升级 0002 后：task_type 回填 'form_fill'，prompt_hash 为 NULL。"""
    alembic_cli("upgrade", "0001", db=db_path)
    assert "task_type" not in _table_columns(db_path, "remote_task")
    _seed_remote_task(db_path)

    alembic_cli("upgrade", "head", db=db_path)
    row = _fetch_seeded_remote_task(db_path)
    assert row["task_type"] == "form_fill"
    assert row["prompt_hash"] is None
    # v1 既有列不因迁移丢失
    assert row["client_task_id"] == "client-seed"
    assert row["file_set_hash"] == "f" * 64


def test_downgrade_one_then_upgrade_head_roundtrip_lossless(alembic_cli, db_path):
    """head → downgrade -1 → head 往返：两列对称增删，v1 数据/索引/外键无损。"""
    alembic_cli("upgrade", "head", db=db_path)
    # head 结构下写入 generate 任务，制造与默认值有差异的行
    _seed_remote_task(db_path, task_type="generate")

    alembic_cli("downgrade", "-1", db=db_path)
    columns = _table_columns(db_path, "remote_task")
    assert set(columns) == V1_REMOTE_TASK_COLUMNS
    row = _fetch_seeded_remote_task(db_path)
    assert row["client_task_id"] == "client-seed"
    assert row["analysis_version"] == 1

    alembic_cli("upgrade", "head", db=db_path)
    columns = _table_columns(db_path, "remote_task")
    assert set(columns) == V1_REMOTE_TASK_COLUMNS | {"task_type", "prompt_hash"}
    # 降级丢列重建后行仍在：v1 列原样，0002 列回到 server_default 回填值
    row = _fetch_seeded_remote_task(db_path)
    assert row["task_type"] == "form_fill"
    assert row["prompt_hash"] is None
    assert row["file_set_hash"] == "f" * 64

    # batch 模式重建表后，v1 的索引与外键定义必须原样保留
    connection = sqlite3.connect(db_path)
    try:
        indexes = {
            row[1] for row in connection.execute("PRAGMA index_list(remote_task)").fetchall()
        }
        foreign_keys = {
            row[2] for row in connection.execute("PRAGMA foreign_key_list(remote_task)").fetchall()
        }
    finally:
        connection.close()
    assert {"ix_remote_task_user_id", "ix_remote_task_user_client"} <= indexes
    assert foreign_keys == {"user_account"}
