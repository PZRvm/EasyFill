"""SQLite engine/session 工厂与事务助手。

- 服务端数据库固定 SQLite（阶段 3 裁决：单实例比赛部署零运维）；
- 所有连接强制 `PRAGMA foreign_keys=ON`（SQLite 默认不 enforce 外键约束）；
- `with_transaction` 是唯一提交点：仓储/服务层不得自行 commit；
- 数据库路径解析优先级：显式传入（Alembic `-x db=`）> 环境变量
  `EASYFILL_DATABASE_PATH` > 默认 `backend/data/easyfill-server.db`。
"""

import os
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from sqlalchemy import create_engine, event
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker

from src.config import BACKEND_ROOT, DEFAULT_DATABASE_PATH, BaseConfig

# 数据库路径环境变量名（单一来源：src/config.py 冻结的契约名，与 backend/.env.example 一致）
DATABASE_PATH_ENV = BaseConfig.DATABASE_PATH_ENV
# 默认数据文件路径（单一来源：src/config.py；位于 backend/data/，该目录 gitignore 不入库）


def backend_root() -> Path:
    """backend 根目录，与执行时 cwd 无关（常量收敛自 src/config.py）。"""
    return BACKEND_ROOT


def default_database_path() -> Path:
    """默认数据库路径：backend/data/easyfill-server.db。"""
    return Path(DEFAULT_DATABASE_PATH)


def resolve_database_path(explicit: str | Path | None = None) -> Path:
    """按优先级解析数据库文件路径：显式传入 > 环境变量 > 默认值。

    环境变量为空字符串时视为未配置（.env.example 的空占位场景）。
    只解析路径，不创建文件；父目录由 create_database_engine 负责。
    """
    if explicit:
        return Path(explicit)
    from_env = os.environ.get(DATABASE_PATH_ENV, "").strip()
    if from_env:
        return Path(from_env)
    return default_database_path()


def create_database_engine(
    database_path: str | Path,
    *,
    enable_foreign_keys: bool = True,
) -> Engine:
    """按路径创建 SQLite engine：确保父目录存在，默认打开外键约束。

    enable_foreign_keys=False 供 Alembic 迁移连接使用：SQLite batch 模式
    （建新表 → 拷数据 → drop 原表 → 改名）在 FK 开启时对被引用表做 DROP
    会触发子表外键违例，迁移期间必须关闭（Alembic 官方 SQLite cookbook 约定）。
    """
    path = Path(database_path)
    # 首次运行 data/ 目录可能不存在（gitignore），这里负责创建父目录
    path.parent.mkdir(parents=True, exist_ok=True)
    engine = create_engine(f"sqlite:///{path}")

    if enable_foreign_keys:

        @event.listens_for(engine, "connect")
        def _enable_sqlite_foreign_keys(dbapi_connection, _connection_record):
            # SQLite 外键 enforcement 是每连接开关，必须在新连接建立时显式打开，
            # 否则外键约束（如 remote_task -> user_account）形同虚设
            cursor = dbapi_connection.cursor()
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.close()

    return engine


def create_session_factory(engine: Engine) -> sessionmaker[Session]:
    """创建会话工厂。

    expire_on_commit=False：提交后对象属性仍可直接读取，避免会话关闭后
    触发意外懒加载；提交时机统一交给 with_transaction。
    """
    return sessionmaker(bind=engine, expire_on_commit=False)


@contextmanager
def with_transaction(session: Session) -> Iterator[Session]:
    """事务边界助手：正常路径提交，异常路径回滚后原样抛出。

    这是仓储层唯一允许提交的位置；仓储方法不得自行调用
    session.commit()，保证异常时半写不落库。
    """
    try:
        yield session
        session.commit()
    except Exception:
        session.rollback()
        raise
