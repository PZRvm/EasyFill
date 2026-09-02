"""迁移集成测试：空库升级、幂等、回滚重建、表集合一致性与预留表不建。"""

from src.persistence.models import MVP_TABLE_NAMES, ModelBase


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
