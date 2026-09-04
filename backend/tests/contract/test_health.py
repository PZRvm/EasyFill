"""GET /api/health 契约测试。

覆盖：
- 成功响应 JSON 形状：信封三键、data = {status: "ok", checks: {database: "ok"}}、
  字段集合精确冻结（多键少键均视为契约漂移）、跨请求可重复；
- DB 断连注入：DATABASE_URL 指向本机必然拒绝连接的端口（1 号端口无监听）
  时返回 503 + HEALTH_CHECK_FAILED 信封，retryable=true，message 不含
  DSN 主机与异常原文（原 SQLite 时代以"路径指向目录"注入，MySQL 版同语义）；
- HEALTH_CHECK_FAILED 错误码常量存在（spec §4.13 清单补登以评审勾选，不做文档断言）。

全局 conftest 提供 mysql_schema / app 夹具，本模块就地覆写 health 专用夹具。
"""

import pytest
from flask import Flask
from flask.testing import FlaskClient

from src import config as src_config  # 经模块别名引用，避免 Test 开头类名被 pytest 误收集
from src.api.health.service import reset_probe_cache
from src.app import create_app
from src.errors import CODE_HEALTH_CHECK_FAILED
from src.schemas.responses import ApiResponse

# 断连注入 DSN（MySQL 版）：指向本机 1 号端口——无任何服务监听，TCP 连接
# 立即被拒，等价"DB 不可达"；用户名为占位、无密码，不含任何真实凭据
UNREACHABLE_DATABASE_URL = "mysql+pymysql://unreachable@127.0.0.1:1/?charset=utf8mb4"


@pytest.fixture(autouse=True)
def _isolate_probe_cache():
    """每用例结束清空 health 探针的进程级会话工厂缓存，避免跨用例残留连接。"""
    yield
    reset_probe_cache()


@pytest.fixture()
def health_app(mysql_test_config) -> Flask:
    """health 专用应用：TestConfig（当用例 MySQL schema）+ 关闭异常传播，断言走信封而非抛错。"""
    application = create_app(mysql_test_config)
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
    def test_db_unreachable_returns_503_health_check_failed_envelope(self):
        config = src_config.TestConfig()
        config.DATABASE_URL = UNREACHABLE_DATABASE_URL
        application = create_app(config)
        application.config["PROPAGATE_EXCEPTIONS"] = False
        # 断连注入：DSN 指向本机 1 号端口（无监听），首次执行 SELECT 1 必然
        # OperationalError（连接被拒），等价"DB 不可达"。
        # （不能指向"不存在的 schema"：CREATE SCHEMA 权限内连接仍可建立，
        # 探测反而会成功，与真实断连语义不符。）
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

    def test_failure_message_is_sanitized(self):
        config = src_config.TestConfig()
        config.DATABASE_URL = UNREACHABLE_DATABASE_URL
        application = create_app(config)
        application.config["PROPAGATE_EXCEPTIONS"] = False
        client = application.test_client()

        message = client.get("/api/health").get_json()["error"]["message"]

        # 脱敏断言：不含注入的 DSN 主机与端口、路径分隔符、驱动名与异常原文常见字样
        assert "127.0.0.1" not in message
        assert "unreachable" not in message.lower()
        assert "/" not in message
        assert "pymysql" not in message.lower()
        assert "unable to connect" not in message.lower()

    def test_failure_still_carries_request_id(self):
        config = src_config.TestConfig()
        config.DATABASE_URL = UNREACHABLE_DATABASE_URL
        application = create_app(config)
        application.config["PROPAGATE_EXCEPTIONS"] = False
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
    """engine/会话工厂创建阶段失败必须归一为 503 而非逃逸成 500。

    审查修复轮 M1 回归：`_session_factory_for` 曾位于探针 try 块之外，
    创建失败会直接冒泡到 app.py 兜底变成 500 INTERNAL_ERROR。

    MySQL 版注入方式：DATABASE_URL 置空——`_session_factory_for` 对空 DSN
    显式抛 RuntimeError（诚实性原则：无本地文件库回退），该抛错位于探针
    try 块内，验证"工厂创建失败 → 503"的归一路径仍成立（原 SQLite 版以
    只读父目录注入 PermissionError，MySQL 引擎创建不触文件系统，无等价面）。
    """

    def test_factory_creation_failure_returns_503_health_check_failed(self, client):
        # 原 SQLite 版方法名 test_unwritable_parent_dir_*（只读父目录注入
        # PermissionError）；MySQL 版注入点换为空 DSN，方法名随之改为语义一致
        client.application.config["DATABASE_URL"] = ""
        response = client.get("/api/health")

        assert response.status_code == 503
        body = response.get_json()
        assert body["error"]["code"] == "HEALTH_CHECK_FAILED"
        assert body["error"]["retryable"] is True
