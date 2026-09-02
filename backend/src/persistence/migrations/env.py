"""Alembic 迁移环境。

- 数据库路径解析优先级：`-x db=<路径>` > 环境变量 EASYFILL_DATABASE_PATH
  > 默认 backend/data/easyfill-server.db（复用 persistence.db 的统一逻辑）；
- target_metadata 挂接 src.persistence.models 的模型元数据，
  保证 autogenerate 与模型一致；
- SQLite 的 ALTER 能力受限，统一开启 render_as_batch，
  后续表结构变更自动以 batch_alter_table 模式生成。
"""

import sys
from logging.config import fileConfig
from pathlib import Path

from alembic import context

# backend 根目录：src/persistence/migrations/env.py 向上三级；
# 注入 sys.path 保证在任意 cwd 下都能导入 src 包
BACKEND_ROOT = Path(__file__).resolve().parents[3]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from src.persistence.db import create_database_engine, resolve_database_path  # noqa: E402
from src.persistence.models import ModelBase  # noqa: E402

config = context.config

# 套用 alembic.ini 的日志配置；不吞掉调用方（如 pytest）已注册的 logger
if config.config_file_name is not None:
    fileConfig(config.config_file_name, disable_existing_loggers=False)

# 模型元数据：autogenerate 与迁移比对的唯一事实来源
target_metadata = ModelBase.metadata


def _resolved_database_path() -> Path:
    """解析本次迁移的目标数据库路径：-x db= > 环境变量 > 默认值。"""
    x_args = context.get_x_argument(as_dictionary=True)
    explicit = x_args.get("db") or None
    return resolve_database_path(explicit=explicit)


def run_migrations_offline() -> None:
    """离线模式：只按解析出的 URL Emit SQL 脚本，不实际连接数据库。"""
    context.configure(
        url=f"sqlite:///{_resolved_database_path()}",
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
        render_as_batch=True,
    )
    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    """在线模式：经 persistence.db 的 engine 工厂连接并执行迁移。

    迁移连接显式关闭外键（enable_foreign_keys=False）：SQLite batch 模式
    对被引用表做 DROP/重建时，外键开启会触发子表违例（Alembic 官方约定）；
    迁移结束后由业务 engine（FK=ON）的正常读写承担完整性校验。
    """
    engine = create_database_engine(_resolved_database_path(), enable_foreign_keys=False)
    try:
        with engine.connect() as connection:
            context.configure(
                connection=connection,
                target_metadata=target_metadata,
                render_as_batch=True,
            )
            with context.begin_transaction():
                context.run_migrations()
    finally:
        engine.dispose()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
