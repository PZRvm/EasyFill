"""GET /api/health 契约测试。

覆盖：
- 成功响应 JSON 形状：信封三键、data = {status: "ok", checks: {database: "ok"}}、
  字段集合精确冻结（多键少键均视为契约漂移）、跨请求可重复；
- DB 断连注入：数据库路径指向目录（SQLite 无法把目录当库文件打开）时返回
  503 + HEALTH_CHECK_FAILED 信封，retryable=true，message 不含路径与异常原文；
- HEALTH_CHECK_FAILED 错误码常量存在（spec §4.13 清单补登以评审勾选，不做文档断言）。

全局 conftest 只读，本模块就地新建夹具（独立 app + 探针缓存清理）。
"""

from pathlib import Path

import pytest
from flask import Flask
from flask.testing import FlaskClient

from src import config as src_config  # 经模块别名引用，避免 Test 开头类名被 pytest 误收集
from src.api.health.service import reset_probe_cache
from src.app import create_app
from src.errors import CODE_HEALTH_CHECK_FAILED
from src.schemas.responses import ApiResponse


@pytest.fixture(autouse=True)
def _isolate_probe_cache():
    """每用例结束清空 health 探针的进程级会话工厂缓存，避免跨用例残留连接。"""
    yield
    reset_probe_cache()


@pytest.fixture()
def health_app() -> Flask:
    """health 专用应用：TestConfig（临时 SQLite）+ 关闭异常传播，断言走信封而非抛错。"""
    application = create_app(src_config.TestConfig())
    application.config["PROPAGATE_EXCEPTIONS"] = False
    return application


@pytest.fixture()
def client(health_app: Flask) -> FlaskClient:
    """绑定 health_app 的测试客户端（遮蔽全局同名夹具，路径完全可控）。"""
    return health_app.test_client()


class TestHealthSuccess:
    def test_returns_success_envelope_with_contract_data(self, client: FlaskClient):
        response = client.get("/api/health")

        assert response.status_code == 200
        assert response.content_type.startswith("application/json")
        body = response.get_json()
        # 信封字段恰好为 data/error/request_id 三键，成功时 error 为 null
        assert set(body) == {"data", "error", "request_id"}
        assert body["error"] is None
        # 契约载荷（docs/api/health.md 成功示例与此快照一致）
        assert body["data"] == {"status": "ok", "checks": {"database": "ok"}}

    def test_data_field_sets_are_frozen(self, client: FlaskClient):
        body = client.get("/api/health").get_json()

        # 字段集合精确冻结：status/checks 与 checks.database，多一个少一个都算漂移
        assert set(body["data"]) == {"status", "checks"}
        assert set(body["data"]["checks"]) == {"database"}

    def test_envelope_validates_against_shared_model(self, client: FlaskClient):
        body = client.get("/api/health").get_json()

        # 信封整体可通过共享 Schema 校验（响应形状契约固化）
        envelope = ApiResponse.model_validate(body)
        assert envelope.error is None
        assert envelope.data["status"] == "ok"

    def test_health_repeatable_across_requests(self, client: FlaskClient):
        first = client.get("/api/health")
        second = client.get("/api/health")

        # 无鉴权 + 无副作用：连续调用均 200 且载荷一致（连接复用/探针幂等）
        assert first.status_code == second.status_code == 200
        assert first.get_json()["data"] == second.get_json()["data"]

    def test_request_id_present_and_consistent(self, client: FlaskClient):
        response = client.get("/api/health")
        body = response.get_json()

        assert body["request_id"].startswith("req_")
        # 同一请求内：响应头与信封中的 request_id 一致
        assert response.headers["X-Request-ID"] == body["request_id"]


class TestHealthDatabaseUnreachable:
    def test_db_unreachable_returns_503_health_check_failed_envelope(self, tmp_path: Path):
        application = create_app(src_config.TestConfig())
        application.config["PROPAGATE_EXCEPTIONS"] = False
        # 断连注入：把数据库路径指向一个已存在的目录——SQLite 无法把目录当作
        # 库文件打开，首次执行 SELECT 1 必然 OperationalError，等价"DB 不可达"。
        # （不能指向"不存在的文件路径"：persistence 会自动创建父目录与库文件，
        # 那样探测反而会成功，与真实断连语义不符。）
        application.config["DATABASE_PATH"] = str(tmp_path)
        client = application.test_client()

        response = client.get("/api/health")

        assert response.status_code == 503
        body = response.get_json()
        assert set(body) == {"data", "error", "request_id"}
        assert body["data"] is None
        error = body["error"]
        assert error["code"] == "HEALTH_CHECK_FAILED"
        assert error["retryable"] is True
        assert error["message"]  # 固定中文文案非空

    def test_failure_message_is_sanitized(self, tmp_path: Path):
        application = create_app(src_config.TestConfig())
        application.config["PROPAGATE_EXCEPTIONS"] = False
        application.config["DATABASE_PATH"] = str(tmp_path)
        client = application.test_client()

        message = client.get("/api/health").get_json()["error"]["message"]

        # 脱敏断言：不含注入的库路径、路径分隔符、驱动名与异常原文常见字样
        assert str(tmp_path) not in message
        assert "/" not in message
        assert "sqlite" not in message.lower()
        assert "unable to open database" not in message.lower()

    def test_failure_still_carries_request_id(self, tmp_path: Path):
        application = create_app(src_config.TestConfig())
        application.config["PROPAGATE_EXCEPTIONS"] = False
        application.config["DATABASE_PATH"] = str(tmp_path)
        client = application.test_client()

        response = client.get("/api/health")

        body = response.get_json()
        assert body["request_id"].startswith("req_")
        assert response.headers["X-Request-ID"] == body["request_id"]


class TestHealthErrorCodeConstant:
    def test_health_check_failed_code_constant_exists(self):
        # 代码侧断言常量存在且取值冻结（spec §4.13 清单的补登由评审勾选）
        assert CODE_HEALTH_CHECK_FAILED == "HEALTH_CHECK_FAILED"


class TestHealthEngineCreationFailure:
    """engine 创建阶段失败（父目录不可写）必须归一为 503 而非逃逸成 500。

    审查修复轮 M1 回归：`_session_factory_for` 曾位于探针 try 块之外，
    PermissionError 会直接冒泡到 app.py 兜底变成 500 INTERNAL_ERROR。
    """

    def test_unwritable_parent_dir_returns_503_health_check_failed(self, client, tmp_path):
        readonly_dir = tmp_path / "readonly"
        readonly_dir.mkdir()
        readonly_dir.chmod(0o555)  # 只读目录：engine 工厂的父目录创建/打开必然失败
        try:
            client.application.config["DATABASE_PATH"] = str(readonly_dir / "x.db")
            response = client.get("/api/health")
        finally:
            readonly_dir.chmod(0o755)  # 恢复权限，避免临时目录清理失败

        assert response.status_code == 503
        body = response.get_json()
        assert body["error"]["code"] == "HEALTH_CHECK_FAILED"
        assert body["error"]["retryable"] is True
