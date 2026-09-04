"""集成测试夹具：MySQL 版 Alembic CLI 包装与已迁移 engine。

2026-09-04 引擎切换（步骤 7）：废弃 Path 版临时 SQLite 夹具（db_path /
sqlite_table_names / expected_tables 已删除）。迁移用例通过 `python -m alembic`
子进程执行，`-x db=<DSN>` 覆盖在 env.py 生效，与验收命令
`alembic -x db=<DSN>` 走完全相同的解析链，避免"测试一套、验收一套"的偏差；
目标库由顶层 conftest 的 mysql_schema fixture 按用例建删。
"""

import subprocess
import sys
from collections.abc import Callable, Iterator
from pathlib import Path

import pytest
from sqlalchemy.engine import Engine

# backend 根目录：tests/integration/conftest.py 向上两级；注入 sys.path 以便导入 src 包
BACKEND_ROOT = Path(__file__).resolve().parents[2]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from src.persistence.db import create_database_engine  # noqa: E402


@pytest.fixture
def alembic_cli(mysql_alembic) -> Callable[..., subprocess.CompletedProcess]:
    """返回执行 alembic CLI 的包装：`dsn` 参数转成 `-x db=<DSN>`，失败时断言报错。

    子进程细节（解释器、cwd、失败断言）收敛在顶层 conftest 的 mysql_alembic，
    本包装保留集成测试域的既有名字（db: Path → dsn: str 为引擎切换后的签名）。
    """

    def _run(*args: str, dsn: str) -> subprocess.CompletedProcess:
        return mysql_alembic(*args, dsn=dsn)

    return _run


@pytest.fixture
def migrated_engine(
    mysql_schema: str, alembic_cli: Callable[..., subprocess.CompletedProcess]
) -> Iterator[Engine]:
    """每用例独立 MySQL schema：先真实迁移到 head 再创建 engine，用例结束释放连接池。

    用例结束先 dispose，再由 mysql_schema 的 finally DROP SCHEMA 回收库
    （pytest 逆序收尾天然保证 dispose 先于 DROP）。
    """
    alembic_cli("upgrade", "head", dsn=mysql_schema)
    engine = create_database_engine(mysql_schema)
    yield engine
    engine.dispose()
