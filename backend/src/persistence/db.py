"""MySQL engine/session 工厂与事务助手。

- 服务端数据库固定 MySQL 8（2026-09-04 引擎切换裁决：SQLite 单写锁无法承受
  并发写，比赛部署改用独立 MySQL 实例），连接经 mysql+pymysql:// DSN 建立，
  DSN 由 src/config.py 的 EASYFILL_DATABASE_URL 提供（缺失即启动期 fail-fast）；
- 连接治理：pool_pre_ping 在每次取连接前轻量探活（自动剔除被 MySQL 服务端
  断开的失效连接），pool_recycle=1800 防止连接超过 wait_timeout 被服务端
  单方面关闭后仍留在池中；
- InnoDB 引擎原生 enforce 外键约束（无需 SQLite 时代的 PRAGMA foreign_keys=ON
  每连接钩子），本模块不再有方言特例；
- `with_transaction` 是唯一提交点：仓储/服务层不得自行 commit。
"""

from collections.abc import Iterator
from contextlib import contextmanager

from sqlalchemy import create_engine
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker

# 连接回收周期（秒）：低于常见 MySQL wait_timeout（默认 28800）即可，
# 1800 在长驻进程与连接池健康之间取平衡
_POOL_RECYCLE_SECONDS = 1800


def create_database_engine(url: str) -> Engine:
    """按 DSN 创建 MySQL engine：连接池开启探活与周期回收。

    url 必须是 mysql+pymysql:// 形状的完整 DSN（含库名与 charset 查询参数）；
    DSN 的解析与 fail-fast 校验在 config 层完成，本函数不做形状二次校验，
    也不得把 url 写入日志或异常信息（DSN 含密码段）。
    """
    return create_engine(url, pool_pre_ping=True, pool_recycle=_POOL_RECYCLE_SECONDS)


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
