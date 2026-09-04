"""Alembic 迁移环境（MySQL，2026-09-04 引擎切换裁决后无 SQLite 特例）。

- 目标 DSN 解析优先级：`-x db=<DSN>` > 环境变量 EASYFILL_DATABASE_URL，
  两处均未提供时启动期 fail-fast（无任何本地文件库回退）；
- target_metadata 挂接 src.persistence.models 的模型元数据，
  保证 autogenerate 与模型一致；
- 连接经 persistence.db 的 engine 工厂建立（pool_pre_ping/pool_recycle 与
  业务侧同口径）；MySQL/InnoDB 原生 enforce 外键且 ALTER 能力完整，
  不再有 SQLite 时代的 PRAGMA foreign_keys 钩子与 render_as_batch 全局开关
  （既有迁移中的 op.batch_alter_table 在 MySQL 方言下自动退化为原生 ALTER）。
"""

import os
import sys
from logging.config import fileConfig
from pathlib import Path

from alembic import context

# backend 根目录：src/persistence/migrations/env.py 向上三级；
# 注入 sys.path 保证在任意 cwd 下都能导入 src 包
BACKEND_ROOT = Path(__file__).resolve().parents[3]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from src.persistence.db import create_database_engine  # noqa: E402
from src.persistence.models import ModelBase  # noqa: E402

config = context.config

# 套用 alembic.ini 的日志配置；不吞掉调用方（如 pytest）已注册的 logger
if config.config_file_name is not None:
    fileConfig(config.config_file_name, disable_existing_loggers=False)

# 模型元数据：autogenerate 与迁移比对的唯一事实来源
target_metadata = ModelBase.metadata

# 与 src/config.py 冻结的环境变量名一致（改名即破坏部署契约）
DATABASE_URL_ENV = "EASYFILL_DATABASE_URL"


def _resolved_database_url() -> str:
    """解析本次迁移的目标 DSN：`-x db=<DSN>` > EASYFILL_DATABASE_URL。

    诚实性原则：两处都未提供时显式抛错并附配置指引，不静默回落任何
    本地文件库；DSN 原值不写入日志（含密码段）。
    """
    x_args = context.get_x_argument(as_dictionary=True)
    explicit = (x_args.get("db") or "").strip()
    if explicit:
        return explicit
    from_env = os.environ.get(DATABASE_URL_ENV, "").strip()
    if from_env:
        return from_env
    raise RuntimeError(
        f"迁移目标 DSN 未提供：请以 `alembic -x db=<DSN>` 指定，"
        f"或设置环境变量 {DATABASE_URL_ENV}（backend/.env，形状见 .env.example）"
    )


def run_migrations_offline() -> None:
    """离线模式：按解析出的 DSN 直读方言并 Emit SQL 脚本，不实际连接数据库。"""
    context.configure(
        url=_resolved_database_url(),
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
    )
    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    """在线模式：经 persistence.db 的 engine 工厂连接并执行迁移。

    MySQL/InnoDB 原生 enforce 外键，迁移连接与业务连接同语义，无方言特例；
    engine 生命周期限于本次迁移，结束后释放连接池。
    """
    engine = create_database_engine(_resolved_database_url())
    try:
        with engine.connect() as connection:
            context.configure(
                connection=connection,
                target_metadata=target_metadata,
            )
            with context.begin_transaction():
                context.run_migrations()
    finally:
        engine.dispose()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
