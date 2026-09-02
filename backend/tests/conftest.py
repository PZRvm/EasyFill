"""pytest 全局夹具：src 包导入路径修正 + 统一 app/client 夹具。

backend/ 目录下以 `.venv/bin/pytest` 直接运行时，控制台脚本的 sys.path 不含 backend/，
此处显式把 backend 根目录加入 sys.path，保证 `src` 作为唯一顶层包可被导入。
"""

import sys
from pathlib import Path

BACKEND_ROOT = Path(__file__).resolve().parent.parent
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

import pytest  # noqa: E402
from flask import Flask  # noqa: E402
from flask.testing import FlaskClient  # noqa: E402

from src.api.health.service import reset_probe_cache  # noqa: E402
from src.app import create_app  # noqa: E402
from src.config import TestConfig  # noqa: E402


@pytest.fixture(autouse=True)
def _isolate_probe_engine_cache():
    """每用例后清空 health 探针的进程级 engine 缓存并释放底层连接。

    每个 app 夹具都会生成新的临时库路径，探针按路径缓存 engine；不清理会
    残留连接（Windows 下锁住临时库文件、阻止临时目录删除）且缓存只增不减。
    """
    yield
    reset_probe_cache()


@pytest.fixture()
def app() -> Flask:
    """契约测试用应用：TestConfig 强制临时 SQLite；关闭异常传播以断言统一 500 信封。

    Flask 在 TESTING 模式默认向测试层抛出未捕获异常（PROPAGATE_EXCEPTIONS），
    本步骤的契约要求 500 也走信封，因此在夹具内显式关闭传播。
    """
    application = create_app(TestConfig())
    application.config["PROPAGATE_EXCEPTIONS"] = False
    return application


@pytest.fixture()
def client(app: Flask) -> FlaskClient:
    """绑定 app 的测试客户端。"""
    return app.test_client()
