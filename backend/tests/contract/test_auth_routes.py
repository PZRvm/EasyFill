"""auth 路由契约测试（阶段 5 步骤 3 冻结的 7 场景）。

覆盖：
1. 注册登录成功：统一信封三键、data 恰为 {token, expires_at} 且 error=null；
2. 重复注册：400 + INVALID_REQUEST；
3. 错误密码：401 + AUTH_REQUIRED + 统一文案，且与未知用户的响应完全一致
   （不泄露用户存在性）；
4. 过期 Token：401 + TOKEN_EXPIRED；
5. 撤销后 Token：登出成功后同一 Token 再用 → 401 + TOKEN_EXPIRED；
6. 无鉴权头：401 + AUTH_REQUIRED（含非 Bearer scheme）；
7. 频控触发：同登录名+IP 第 11 次登录尝试 → 429 + REQUEST_FAILED（retryable）。

契约断言使用 Flask test client（TestConfig 强制临时库 + 固定测试密钥），
信封形状经共享 ApiResponse 模型复验；表结构直接 create_all（迁移一致性由
tests/integration 锁定）。全局 conftest 只读，本模块自建夹具。
"""

import time

import jwt as pyjwt
import pytest
from flask import Flask, Response
from flask.testing import FlaskClient

from src import config as src_config
from src.api.auth import service as auth_service
from src.app import create_app
from src.config import TEST_SECRET_KEY
from src.persistence.db import create_database_engine
from src.persistence.models import ModelBase
from src.schemas.responses import ApiResponse

# 契约冻结的默认测试凭据（仅测试夹具，不是任何真实账户）
LOGIN_NAME = "alice"
PASSWORD = "super-secret-1"


@pytest.fixture(autouse=True)
def _reset_process_state():
    """每用例后清空进程级频控窗口与会话工厂缓存（含 engine 释放）。"""
    yield
    auth_service.reset_rate_limiter()
    auth_service.reset_auth_session_cache()


@pytest.fixture
def auth_app() -> Flask:
    """auth 专用应用：TestConfig（临时 SQLite + 固定测试密钥）+ 关闭异常传播。"""
    application = create_app(src_config.TestConfig())
    application.config["PROPAGATE_EXCEPTIONS"] = False
    # 契约测试不经 Alembic 子进程：直接 create_all 建表后立即释放连接，
    # 请求路径由 service 的会话工厂缓存另行打开连接
    engine = create_database_engine(application.config["DATABASE_PATH"])
    ModelBase.metadata.create_all(engine)
    engine.dispose()
    return application


@pytest.fixture
def client(auth_app: Flask) -> FlaskClient:
    """绑定 auth_app 的测试客户端（遮蔽全局同名夹具，路径完全可控）。"""
    return auth_app.test_client()


def _register(client: FlaskClient, login_name: str = LOGIN_NAME) -> Response:
    return client.post("/api/auth/register", json={"login_name": login_name, "password": PASSWORD})


def _login(client: FlaskClient, login_name: str, password: str) -> Response:
    return client.post("/api/auth/login", json={"login_name": login_name, "password": password})


def _logout(client: FlaskClient, token: str | None) -> Response:
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    return client.post("/api/auth/logout", headers=headers)


def _registered_token(client: FlaskClient) -> str:
    """注册默认账户并返回其访问令牌（多数场景的前置步骤）。"""
    body = _register(client).get_json()
    return body["data"]["token"]


class TestScenarioRegisterAndLoginSuccess:
    """场景 1：注册与登录成功。"""

    def test_register_returns_token_envelope(self, client: FlaskClient):
        response = _register(client)

        assert response.status_code == 200
        assert response.content_type.startswith("application/json")
        body = response.get_json()
        # 信封恰好三键；成功时 error 为 null
        assert set(body) == {"data", "error", "request_id"}
        assert body["error"] is None
        assert body["data"] is not None
        # data 恰好 token + expires_at 两键（字段集合冻结，多键少键均算漂移）
        assert set(body["data"]) == {"token", "expires_at"}
        assert body["data"]["token"].count(".") == 2  # JWT 三段结构
        assert body["request_id"].startswith("req_")
        assert response.headers["X-Request-ID"] == body["request_id"]

    def test_register_token_claims_are_frozen_shape(self, client: FlaskClient):
        body = _register(client).get_json()

        # 用与 service 同源的派生密钥解开 claims，断言恰好四键
        claims = pyjwt.decode(
            body["data"]["token"],
            auth_service.derive_signing_key(TEST_SECRET_KEY),
            algorithms=["HS256"],
        )
        assert set(claims) == {"sub", "token_id", "iat", "exp"}

    def test_login_returns_token_with_null_error(self, client: FlaskClient):
        _register(client)

        response = _login(client, LOGIN_NAME, PASSWORD)

        # 验收口径：登录成功信封 data 含 token 且 error=null
        assert response.status_code == 200
        body = response.get_json()
        assert body["error"] is None
        assert set(body["data"]) == {"token", "expires_at"}
        assert body["data"]["token"]

    def test_envelopes_validate_against_shared_model(self, client: FlaskClient):
        _register(client)

        register_body = _register(client, "bob").get_json()  # 新登录名，避免重复注册 400
        login_body = _login(client, "bob", PASSWORD).get_json()

        for body in (register_body, login_body):
            envelope = ApiResponse.model_validate(body)
            assert envelope.error is None
            assert envelope.data["token"]


class TestScenarioDuplicateRegister:
    """场景 2：重复注册。"""

    def test_second_register_returns_400_invalid_request(self, client: FlaskClient):
        assert _register(client).status_code == 200

        response = _register(client)

        assert response.status_code == 400
        body = response.get_json()
        assert set(body) == {"data", "error", "request_id"}
        assert body["data"] is None
        assert body["error"]["code"] == "INVALID_REQUEST"
        assert body["error"]["retryable"] is False
        assert body["error"]["message"] == auth_service.LOGIN_NAME_TAKEN_MESSAGE
        assert body["request_id"].startswith("req_")


class TestScenarioWrongPasswordUniform:
    """场景 3：错误密码统一文案，且不泄露用户存在性。"""

    def test_wrong_password_returns_401_uniform_message(self, client: FlaskClient):
        _register(client)

        response = _login(client, LOGIN_NAME, "totally-wrong-9")

        assert response.status_code == 401
        body = response.get_json()
        assert body["data"] is None
        assert body["error"]["code"] == "AUTH_REQUIRED"
        assert body["error"]["message"] == auth_service.LOGIN_FAILED_MESSAGE

    def test_unknown_user_matches_wrong_password_response(self, client: FlaskClient):
        _register(client)

        unknown = _login(client, "ghost-user", "totally-wrong-9").get_json()
        wrong = _login(client, LOGIN_NAME, "totally-wrong-9").get_json()

        # 存在性不泄露：两条响应的 error 载荷完全一致（码/文案/可重试）
        assert unknown["error"] == wrong["error"]
        assert unknown["error"]["code"] == "AUTH_REQUIRED"
        # 统一文案不含登录名
        assert LOGIN_NAME not in unknown["error"]["message"]
        assert "ghost-user" not in unknown["error"]["message"]


class TestScenarioExpiredToken:
    """场景 4：过期 Token。"""

    def test_expired_token_rejected_with_token_expired(self, client: FlaskClient):
        # 用与应用一致的密钥派生签出已过期令牌（exp 在过去），无需真实等待
        now = int(time.time())
        expired_token = pyjwt.encode(
            {"sub": "u1", "token_id": "e" * 32, "iat": now - 7200, "exp": now - 3600},
            auth_service.derive_signing_key(TEST_SECRET_KEY),
            algorithm="HS256",
        )

        response = _logout(client, expired_token)

        assert response.status_code == 401
        body = response.get_json()
        assert body["data"] is None
        assert body["error"]["code"] == "TOKEN_EXPIRED"
        assert body["error"]["message"] == auth_service.TOKEN_EXPIRED_MESSAGE


class TestScenarioRevokedToken:
    """场景 5：撤销后 Token。"""

    def test_logout_then_reuse_returns_token_expired(self, client: FlaskClient):
        token = _registered_token(client)

        logout = _logout(client, token)
        assert logout.status_code == 200
        assert logout.get_json()["data"] == {"revoked": True}

        # 已撤销的同一 Token 再访问受保护端点：401 + TOKEN_EXPIRED
        reuse = _logout(client, token)
        assert reuse.status_code == 401
        assert reuse.get_json()["error"]["code"] == "TOKEN_EXPIRED"


class TestScenarioMissingAuthHeader:
    """场景 6：无鉴权头。"""

    def test_logout_without_header_returns_401_auth_required(self, client: FlaskClient):
        response = _logout(client, token=None)

        assert response.status_code == 401
        body = response.get_json()
        assert body["data"] is None
        assert body["error"]["code"] == "AUTH_REQUIRED"
        assert body["error"]["retryable"] is False
        assert body["error"]["message"] == auth_service.AUTH_REQUIRED_MESSAGE

    def test_non_bearer_scheme_rejected(self, client: FlaskClient):
        response = client.post("/api/auth/logout", headers={"Authorization": "Token abc.def.ghi"})

        assert response.status_code == 401
        assert response.get_json()["error"]["code"] == "AUTH_REQUIRED"


class TestScenarioRateLimited:
    """场景 7：注册/登录频控触发。"""

    def test_eleventh_login_attempt_returns_429(self, client: FlaskClient):
        _register(client)  # 先造出真实账户（注册桶与登录桶互不影响）

        # 前 10 次（窗口上限）错误密码尝试：每次都是统一的 401
        for _ in range(10):
            response = _login(client, LOGIN_NAME, "totally-wrong-9")
            assert response.status_code == 401

        # 第 11 次被进程内滑动窗口拒绝：429 + REQUEST_FAILED（传输码复用）
        blocked = _login(client, LOGIN_NAME, "totally-wrong-9")
        assert blocked.status_code == 429
        body = blocked.get_json()
        assert set(body) == {"data", "error", "request_id"}
        assert body["data"] is None
        assert body["error"]["code"] == "REQUEST_FAILED"
        assert body["error"]["retryable"] is True
        assert body["error"]["message"] == auth_service.RATE_LIMITED_MESSAGE

    def test_other_login_not_affected_by_different_identity(self, client: FlaskClient):
        _register(client)
        _register(client, "bob")

        for _ in range(10):
            _login(client, LOGIN_NAME, "totally-wrong-9")

        # 不同登录名各自计桶：bob 正常登录不受 alice 的频控牵连
        response = _login(client, "bob", PASSWORD)
        assert response.status_code == 200


class TestRequestValidationContract:
    """请求体校验契约：固定脱敏文案，绝不回显提交的凭据。"""

    def test_invalid_json_body_returns_400(self, client: FlaskClient):
        response = client.post(
            "/api/auth/login", data="not-a-json", content_type="application/json"
        )

        assert response.status_code == 400
        assert response.get_json()["error"]["code"] == "INVALID_REQUEST"

    def test_extra_fields_rejected_with_sanitized_message(self, client: FlaskClient):
        response = client.post(
            "/api/auth/register",
            json={"login_name": "alice", "password": PASSWORD, "extra": "field"},
        )

        assert response.status_code == 400
        body = response.get_json()
        assert body["error"]["code"] == "INVALID_REQUEST"
        # 脱敏：错误文案不回显登录名或密码
        assert "alice" not in body["error"]["message"]
        assert PASSWORD not in body["error"]["message"]

    def test_short_password_rejected_with_sanitized_message(self, client: FlaskClient):
        response = client.post(
            "/api/auth/register", json={"login_name": "alice", "password": "short1"}
        )

        assert response.status_code == 400
        message = response.get_json()["error"]["message"]
        assert "short1" not in message
        assert "alice" not in message

    def test_unknown_path_still_uses_transport_envelope(self, client: FlaskClient):
        # 传输层兜底回归：auth 蓝图挂载不影响既有 404 信封
        response = client.post("/api/auth/nope")

        assert response.status_code == 404
        assert response.get_json()["error"]["code"] == "NOT_FOUND"
