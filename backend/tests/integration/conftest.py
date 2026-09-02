"""集成测试夹具：每用例独立临时 SQLite + Alembic CLI 包装。

迁移用例通过 `python -m alembic` 子进程执行，与验收命令
`alembic -x db=<路径>` 走完全相同的路径解析链（-x 覆盖在 env.py 生效），
避免"测试一套、验收一套"的偏差。
"""

import sqlite3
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
from src.persistence.models import MVP_TABLE_NAMES  # noqa: E402


@pytest.fixture
def db_path(tmp_path: Path) -> Path:
    """每用例独立的临时数据库文件路径（初始不存在，由迁移创建）。"""
    return tmp_path / "easyfill-it.db"


@pytest.fixture
def alembic_cli() -> Callable[..., subprocess.CompletedProcess]:
    """返回执行 alembic CLI 的包装：`db` 参数转成 `-x db=<路径>`，失败时断言报错。"""

    def _run(*args: str, db: Path) -> subprocess.CompletedProcess:
        completed = subprocess.run(
            [sys.executable, "-m", "alembic", "-x", f"db={db}", *args],
            cwd=BACKEND_ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        # 迁移命令失败时直接让用例失败，并带上子进程输出便于定位
        assert completed.returncode == 0, (
            f"alembic {' '.join(args)} 失败:\n"
            f"stdout: {completed.stdout}\nstderr: {completed.stderr}"
        )
        return completed

    return _run


@pytest.fixture
def sqlite_table_names() -> Callable[[Path], set[str]]:
    """返回读取库内全部表名的函数（直连 sqlite3，不经 ORM 层）。"""

    def _tables(database: Path) -> set[str]:
        connection = sqlite3.connect(database)
        try:
            rows = connection.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            ).fetchall()
            return {row[0] for row in rows}
        finally:
            connection.close()

    return _tables


@pytest.fixture
def expected_tables() -> set[str]:
    """迁移到 head 后应存在的表：7 张业务表 + alembic 版本表。"""
    return {*MVP_TABLE_NAMES, "alembic_version"}


@pytest.fixture
def migrated_engine(
    db_path: Path, alembic_cli: Callable[..., subprocess.CompletedProcess]
) -> Iterator[Engine]:
    """先升级到 head 再创建的 engine（外键已开启），用例结束释放连接池。"""
    alembic_cli("upgrade", "head", db=db_path)
    engine = create_database_engine(db_path)
    yield engine
    engine.dispose()
