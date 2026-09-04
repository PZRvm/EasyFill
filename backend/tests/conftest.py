"""pytest 全局夹具：src 包导入路径修正 + 统一 app/client 夹具 + MySQL 测试库生命周期。

backend/ 目录下以 `.venv/bin/pytest` 直接运行时，控制台脚本的 sys.path 不含 backend/，
此处显式把 backend 根目录加入 sys.path，保证 `src` 作为唯一顶层包可被导入。

测试库口径（2026-09-04 MySQL 迁移批次冻结）：
- 服务器级 DSN 由环境变量 EASYFILL_TEST_MYSQL_URL 提供（只含主机/端口/账号，
  不选库，形如 mysql+pymysql://<用户>:<密码>@127.0.0.1:3306/?charset=utf8mb4）；
- 未设置时收集期直接 fail 并打印配置指引（不 skip、不静默）；
- 每用例经 mysql_schema fixture 独立 CREATE SCHEMA easyfill_test_<uuid8>，
  用例结束 finally DROP，杜绝 easyfill_test_* 泄漏；
- 真实凭据只存在于进程环境，绝不写入任何入库文件（本文件只读环境变量）。
"""

import os
import subprocess
import sys
import uuid
from collections.abc import Callable, Iterator
from pathlib import Path

from dotenv import load_dotenv

BACKEND_ROOT = Path(__file__).resolve().parent.parent
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

import pytest  # noqa: E402
from flask import Flask  # noqa: E402
from flask.testing import FlaskClient  # noqa: E402
from sqlalchemy import text  # noqa: E402
from sqlalchemy.engine import Engine, make_url  # noqa: E402

from src.api.health.service import reset_probe_cache  # noqa: E402
from src.api.provider.service import reset_provider_registry_cache  # noqa: E402
from src.app import create_app  # noqa: E402
from src.config import TestConfig  # noqa: E402
from src.persistence.db import create_database_engine  # noqa: E402

# 服务器级测试 MySQL DSN 的环境变量名（冻结，勿改名）
TEST_MYSQL_URL_ENV = "EASYFILL_TEST_MYSQL_URL"


def pytest_configure(config: pytest.Config) -> None:
    """收集期解析 EASYFILL_TEST_MYSQL_URL：缺失时先从 backend/.env 兜底，仍缺才 fail。

    读取优先级（与 Flask 应用装载 .env 的口径一致）：已导出的 shell 环境变量 >
    backend/.env（gitignore，本地开发凭据的合法存放处）> 失败并打印配置指引。

    诚实性原则：全部后端测试跑 MySQL（与开发/生产同引擎同路径），不保留
    SQLite 测试捷径，因此两处均缺失时不允许静默降级或 skip。
    """
    # shell 未导出时装载 backend/.env（不覆盖已导出值），让裸 `pytest` 开箱即用
    if not os.environ.get(TEST_MYSQL_URL_ENV, "").strip():
        dotenv_path = BACKEND_ROOT / ".env"
        if dotenv_path.exists():
            load_dotenv(dotenv_path, override=False)

    dsn = os.environ.get(TEST_MYSQL_URL_ENV, "").strip()
    if not dsn:
        raise pytest.UsageError(
            f"环境变量 {TEST_MYSQL_URL_ENV} 未配置：后端测试需连接本机 MySQL。\n"
            "两种配置方式（服务器级 DSN，不选库）：\n"
            "  1) 写入 backend/.env（gitignore，推荐本地开发）：\n"
            f"     {TEST_MYSQL_URL_ENV}=mysql+pymysql://<用户>:<密码>@127.0.0.1:3306/?charset=utf8mb4\n"
            "  2) 运行前临时导出：\n"
            f"     export {TEST_MYSQL_URL_ENV}='mysql+pymysql://<用户>:<密码>"
            "@127.0.0.1:3306/?charset=utf8mb4'\n"
            "真实凭据只放 shell 环境或 backend/.env，不得写入任何入库文件；"
            "测试库由 fixture 按用例自动建删（easyfill_test_<uuid8>）。"
        )


@pytest.fixture(scope="session")
def mysql_server_engine() -> Iterator[Engine]:
    """服务器级 MySQL 引擎（不选库，仅供 CREATE/DROP SCHEMA），会话级复用连接池。

    与业务引擎同出口（src.persistence.db.create_database_engine）：pool_pre_ping
    + pool_recycle 治理策略一致；会话结束统一 dispose 归还连接。
    """
    engine = create_database_engine(os.environ[TEST_MYSQL_URL_ENV])
    yield engine
    engine.dispose()


@pytest.fixture()
def mysql_schema(mysql_server_engine: Engine) -> Iterator[str]:
    """每用例独立 MySQL schema：建库 → yield 该库 DSN → finally DROP。

    - schema 名带 uuid8 后缀：并行/多会话运行互不冲突；
    - DDL 连接走 AUTOCOMMIT：MySQL DDL 隐式提交，避免 SQLAlchemy 事务
      状态悬挂导致的连接回收异常；
    - finally 无条件 DROP：用例失败也必须回收，防止 easyfill_test_* 泄漏；
      因此依赖本 fixture 的引擎/会话 fixture 必须先完成 dispose（pytest 逆序
      收尾天然保证：后 setup 的先 teardown）。
    """
    schema = f"easyfill_test_{uuid.uuid4().hex[:8]}"
    with mysql_server_engine.connect().execution_options(
        isolation_level="AUTOCOMMIT"
    ) as connection:
        connection.execute(
            text(f"CREATE SCHEMA `{schema}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci")
        )
    try:
        # 由服务器级 DSN 派生选中该库的完整 DSN（保留账号/charset 等查询参数）。
        # 注意：SQLAlchemy 的 str(url) 默认把密码打码为 ***，必须显式
        # hide_password=False 才能得到可连接的真实 DSN（只进内存与子进程参数，
        # 不写日志、不入库）
        per_test_url = make_url(os.environ[TEST_MYSQL_URL_ENV]).set(database=schema)
        yield per_test_url.render_as_string(hide_password=False)
    finally:
        with mysql_server_engine.connect().execution_options(
            isolation_level="AUTOCOMMIT"
        ) as connection:
            connection.execute(text(f"DROP SCHEMA `{schema}`"))


@pytest.fixture()
def mysql_alembic() -> Callable[..., subprocess.CompletedProcess]:
    """以 `-x db=<DSN>` 执行真实 alembic CLI 子进程，失败时断言报错并附输出。

    与验收命令 `alembic -x db=<DSN>` 走完全相同的 env.py 解析链，
    避免"测试一套、验收一套"的偏差。
    """

    def _run(*args: str, dsn: str) -> subprocess.CompletedProcess:
        completed = subprocess.run(
            [sys.executable, "-m", "alembic", "-x", f"db={dsn}", *args],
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


@pytest.fixture(autouse=True)
def _isolate_probe_engine_cache():
    """每用例后清空 health 探针与 Provider Registry 的进程级引擎缓存并释放连接。

    两处缓存均按 DSN 键控、只增不减：每用例的独立 schema DSN 各不相同，
    不清理会让连接池跨用例累积（逼近 MySQL max_connections）且缓存指向
    已被 DROP 的 schema，因此统一 dispose 并清空。即使个别连接在
    mysql_schema 的 DROP SCHEMA 之后才释放也无害——MySQL 允许带着
    残留连接 DROP SCHEMA，失效连接在 dispose 时被直接关闭。
    """
    yield
    reset_probe_cache()
    reset_provider_registry_cache()


@pytest.fixture()
def mysql_test_config(mysql_schema: str) -> TestConfig:
    """TestConfig 实例，DATABASE_URL 覆写为当用例独立 MySQL schema 的 DSN。

    TestConfig 构造期刻意忽略环境的 DSN（固定占位形状），测试基建在构造后
    显式覆写——app.config["DATABASE_URL"] 与 create_app 注入的 LangGraph
    runner 因此同源指向当用例 schema；各测试模块自建 app 夹具时复用本夹具，
    避免"配置形状"在多个文件各写一份。
    """
    config = TestConfig()
    config.DATABASE_URL = mysql_schema
    return config


@pytest.fixture()
def app(mysql_test_config: TestConfig) -> Flask:
    """契约测试用应用：TestConfig 指向当用例独立 MySQL schema；关闭异常传播以断言统一 500 信封。

    Flask 在 TESTING 模式默认向测试层抛出未捕获异常（PROPAGATE_EXCEPTIONS），
    本步骤的契约要求 500 也走信封，因此在夹具内显式关闭传播。
    """
    application = create_app(mysql_test_config)
    application.config["PROPAGATE_EXCEPTIONS"] = False
    return application


@pytest.fixture()
def client(app: Flask) -> FlaskClient:
    """绑定 app 的测试客户端。"""
    return app.test_client()
