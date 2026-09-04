"""auth service 单元测试：密码哈希、JWT 签发/校验、会话撤销、频控与请求模型。

不依赖 Flask 应用上下文：service 的请求态（密钥/TTL/IP）全部显式注入；
数据库用每用例独立的 MySQL schema（mysql_schema fixture，直接
metadata.create_all 建表，迁移一致性由 tests/integration 锁定，这里只测服务行为）。

安全断言约定：Token 与密码明文不出现在任何断言输出文案中（断言只比对
前缀/结构/哈希属性，不回显值）。
"""

from collections.abc import Iterator
from datetime import datetime

import jwt as pyjwt
import pytest
from pydantic import ValidationError
from sqlalchemy.orm import Session, sessionmaker
from werkzeug.security import check_password_hash

from src.api.auth import service as auth_service
from src.api.auth.schema import LoginData, RegisterData
from src.errors import EasyFillError
from src.persistence.db import create_database_engine, create_session_factory, with_transaction
from src.persistence.models import AuthSession, ModelBase, UserAccount

# 单元测试专用签名密钥（任意长度：derive_signing_key 统一派生 32 字节摘要，
# 这里刻意用短密钥同时覆盖"短配置密钥不触发 PyJWT 告警"的派生路径）
UNIT_SECRET_KEY = "unit-secret"

# 频控参数（与 service 常量同源断言，改配置时测试随之暴露）
RATE_WINDOW_SECONDS = 60.0
RATE_MAX_ATTEMPTS = 10


@pytest.fixture(autouse=True)
def _reset_process_state():
    """每用例后清空进程级频控窗口与会话工厂缓存，杜绝跨用例计数/连接残留。"""
    yield
    auth_service.reset_rate_limiter()
    auth_service.reset_auth_session_cache()


@pytest.fixture
def session_factory(mysql_schema: str) -> Iterator[sessionmaker[Session]]:
    """每用例独立 MySQL schema（create_all 建全部 MVP 表），用例结束释放连接池。

    库由顶层 mysql_schema fixture 建删；此处先 dispose 再由 fixture DROP SCHEMA。
    """
    engine = create_database_engine(mysql_schema)
    ModelBase.metadata.create_all(engine)
    factory = create_session_factory(engine)
    yield factory
    engine.dispose()


def _register(factory: sessionmaker[Session], login_name: str = "alice") -> dict:
    """注册一个测试账户并返回 TokenData 载荷（登录名不重复时唯一）。"""
    return auth_service.register_account(
        factory,
        login_name=login_name,
        password="super-secret-1",
        secret_key=UNIT_SECRET_KEY,
        ttl_minutes=30,
        client_ip="127.0.0.1",
    )


def _login(factory: sessionmaker[Session], login_name: str, password: str) -> dict:
    return auth_service.login_account(
        factory,
        login_name=login_name,
        password=password,
        secret_key=UNIT_SECRET_KEY,
        ttl_minutes=30,
        client_ip="127.0.0.1",
    )


def _decode_token(token: str) -> dict:
    """用与 service 同源的派生密钥解出 claims（仅供断言，不外传）。"""
    return pyjwt.decode(
        token, auth_service.derive_signing_key(UNIT_SECRET_KEY), algorithms=["HS256"]
    )


def _session_row(factory: sessionmaker[Session], token_id: str) -> AuthSession | None:
    with factory() as session:
        return session.get(AuthSession, token_id)


class TestPasswordHashing:
    def test_hash_uses_pbkdf2_sha256_with_random_salt(self):
        first = auth_service.hash_password("super-secret-1")
        second = auth_service.hash_password("super-secret-1")

        # 算法串冻结 pbkdf2:sha256；同密码两次哈希不同（随机盐生效）
        assert first.startswith("pbkdf2:sha256:")
        assert first != second
        assert "super-secret-1" not in first

    def test_check_password_hash_roundtrip(self):
        hashed = auth_service.hash_password("super-secret-1")
        assert check_password_hash(hashed, "super-secret-1") is True
        assert check_password_hash(hashed, "wrong-password") is False


class TestRegisterAccount:
    def test_register_issues_token_and_persists_account_and_session(self, session_factory):
        payload = _register(session_factory)

        # 载荷形状：恰好 token + expires_at 两键；expires_at 为可解析 ISO 字符串
        assert set(payload) == {"token", "expires_at"}
        expires_at = datetime.fromisoformat(payload["expires_at"])
        assert expires_at > datetime.now()

        # JWT claims 恰好四键，exp 由 TTL 推导
        claims = _decode_token(payload["token"])
        assert set(claims) == {"sub", "token_id", "iat", "exp"}
        assert claims["exp"] - claims["iat"] == 30 * 60

        # 账户落库：active 状态 + 哈希密码（不存明文）
        with session_factory() as session:
            account = session.query(UserAccount).filter_by(login_name="alice").one()
            assert account.status == "active"
            assert account.password_hash.startswith("pbkdf2:sha256:")
            assert "super-secret-1" not in account.password_hash
            assert str(account.id) == claims["sub"]

        # 会话落库：token_id 即主键，未撤销
        row = _session_row(session_factory, claims["token_id"])
        assert row is not None
        assert row.revoked_at is None
        assert row.user_id == claims["sub"]

    def test_duplicate_register_rejected_without_second_row(self, session_factory):
        _register(session_factory, "alice")

        with pytest.raises(EasyFillError) as caught:
            _register(session_factory, "alice")

        assert caught.value.code == "INVALID_REQUEST"
        assert caught.value.status_code == 400
        assert caught.value.message == auth_service.LOGIN_NAME_TAKEN_MESSAGE
        # 重复注册不产生第二个账户/会话之外的副作用：账户仍只有一行
        with session_factory() as session:
            assert session.query(UserAccount).count() == 1


class TestLoginAccount:
    def test_login_success_returns_fresh_session(self, session_factory):
        _register(session_factory, "alice")

        payload = _login(session_factory, "alice", "super-secret-1")

        claims = _decode_token(payload["token"])
        assert claims["sub"]
        # 登录签发的是新会话（新 token_id），与注册会话相互独立
        row = _session_row(session_factory, claims["token_id"])
        assert row is not None and row.revoked_at is None

    def test_wrong_password_uniform_failure(self, session_factory):
        _register(session_factory, "alice")

        with pytest.raises(EasyFillError) as caught:
            _login(session_factory, "alice", "totally-wrong-9")

        assert caught.value.code == "AUTH_REQUIRED"
        assert caught.value.status_code == 401
        assert caught.value.message == auth_service.LOGIN_FAILED_MESSAGE

    def test_unknown_user_same_failure_as_wrong_password(self, session_factory):
        # 不存在性不泄露：未知用户与错误密码的 code/message/status 完全一致
        with pytest.raises(EasyFillError) as unknown:
            _login(session_factory, "ghost-user", "totally-wrong-9")
        _register(session_factory, "alice")
        with pytest.raises(EasyFillError) as wrong:
            _login(session_factory, "alice", "totally-wrong-9")

        assert (unknown.value.code, unknown.value.message, unknown.value.status_code) == (
            wrong.value.code,
            wrong.value.message,
            wrong.value.status_code,
        )
        # 统一文案不含登录名（无论存在与否）
        assert "alice" not in unknown.value.message
        assert "ghost-user" not in unknown.value.message


class TestResolveAccessToken:
    def test_resolve_roundtrip_returns_identity(self, session_factory):
        payload = _register(session_factory, "alice")
        claims = _decode_token(payload["token"])

        user_id, token_id = auth_service.resolve_access_token(
            session_factory, payload["token"], secret_key=UNIT_SECRET_KEY
        )

        assert user_id == claims["sub"]
        assert token_id == claims["token_id"]

    def test_tampered_token_maps_to_auth_required(self, session_factory):
        payload = _register(session_factory, "alice")
        # 用不同密钥签出同形 claims，模拟伪造签名；并把签名段整体替换——
        # 改写单字符可能因 base64url 末位字符的低位不参与解码而偶然等价
        forged = pyjwt.encode(
            {"sub": "u", "token_id": "f" * 32, "iat": 1, "exp": 2**33},
            auth_service.derive_signing_key("attacker-key"),
            algorithm="HS256",
        )
        header, body, _signature = payload["token"].split(".")
        corrupted = f"{header}.{body}.definitely-not-the-original-signature"

        for token in (forged, "not-a-jwt", corrupted):
            with pytest.raises(EasyFillError) as caught:
                auth_service.resolve_access_token(
                    session_factory, token, secret_key=UNIT_SECRET_KEY
                )
            assert caught.value.code == "AUTH_REQUIRED"
            assert caught.value.status_code == 401

    def test_expired_token_maps_to_token_expired(self, session_factory):
        # 负 TTL 直接签出已过期令牌（iat/exp 均在过去），无需真实等待
        payload = auth_service.register_account(
            session_factory,
            login_name="alice",
            password="super-secret-1",
            secret_key=UNIT_SECRET_KEY,
            ttl_minutes=-5,
            client_ip="127.0.0.1",
        )

        with pytest.raises(EasyFillError) as caught:
            auth_service.resolve_access_token(
                session_factory, payload["token"], secret_key=UNIT_SECRET_KEY
            )

        assert caught.value.code == "TOKEN_EXPIRED"
        assert caught.value.status_code == 401
        assert caught.value.message == auth_service.TOKEN_EXPIRED_MESSAGE

    def test_revoked_session_maps_to_token_expired(self, session_factory):
        payload = _register(session_factory, "alice")
        token_id = _decode_token(payload["token"])["token_id"]

        auth_service.logout_session(session_factory, token_id)

        with pytest.raises(EasyFillError) as caught:
            auth_service.resolve_access_token(
                session_factory, payload["token"], secret_key=UNIT_SECRET_KEY
            )
        assert caught.value.code == "TOKEN_EXPIRED"

    def test_missing_session_record_maps_to_token_expired(self, session_factory):
        payload = _register(session_factory, "alice")
        token_id = _decode_token(payload["token"])["token_id"]

        # 直接删除会话行：合法签名但库内无会话 → TOKEN_EXPIRED（不是 AUTH_REQUIRED）
        with session_factory() as session:
            with with_transaction(session):
                session.delete(session.get(AuthSession, token_id))

        with pytest.raises(EasyFillError) as caught:
            auth_service.resolve_access_token(
                session_factory, payload["token"], secret_key=UNIT_SECRET_KEY
            )
        assert caught.value.code == "TOKEN_EXPIRED"

    def test_db_expired_session_maps_to_token_expired(self, session_factory):
        payload = _register(session_factory, "alice")
        token_id = _decode_token(payload["token"])["token_id"]

        # JWT 仍有效，但库内 expires_at 被回拨到过去：库内状态优先 → TOKEN_EXPIRED
        with session_factory() as session:
            with with_transaction(session):
                row = session.get(AuthSession, token_id)
                row.expires_at = row.expires_at.replace(year=row.expires_at.year - 1)

        with pytest.raises(EasyFillError) as caught:
            auth_service.resolve_access_token(
                session_factory, payload["token"], secret_key=UNIT_SECRET_KEY
            )
        assert caught.value.code == "TOKEN_EXPIRED"


class TestLogoutSession:
    def test_logout_marks_revoked_and_is_idempotent(self, session_factory):
        payload = _register(session_factory, "alice")
        token_id = _decode_token(payload["token"])["token_id"]

        assert auth_service.logout_session(session_factory, token_id) == {"revoked": True}
        row = _session_row(session_factory, token_id)
        assert row is not None and row.revoked_at is not None

        # 重复撤销：返回不变、revoked_at 不被改写（仓储幂等语义）
        revoked_at_first = row.revoked_at
        assert auth_service.logout_session(session_factory, token_id) == {"revoked": True}
        assert _session_row(session_factory, token_id).revoked_at == revoked_at_first


class TestRateLimiter:
    def test_allows_up_to_limit_then_raises_429(self):
        for _ in range(RATE_MAX_ATTEMPTS):
            auth_service.check_rate_limit("login:127.0.0.1:alice")

        with pytest.raises(EasyFillError) as caught:
            auth_service.check_rate_limit("login:127.0.0.1:alice")

        assert caught.value.code == "REQUEST_FAILED"
        assert caught.value.status_code == 429
        assert caught.value.retryable is True
        assert caught.value.message == auth_service.RATE_LIMITED_MESSAGE

    def test_different_key_is_independent(self):
        for _ in range(RATE_MAX_ATTEMPTS):
            auth_service.check_rate_limit("login:127.0.0.1:alice")

        # 同 IP 不同登录名、同登录名不同 IP 均不受牵连
        auth_service.check_rate_limit("login:127.0.0.1:bob")
        auth_service.check_rate_limit("login:10.0.0.1:alice")

    def test_sliding_window_recovers_after_window_passes(self):
        base = 1_000.0
        for _ in range(RATE_MAX_ATTEMPTS + 5):  # 含被拒绝的尝试，全部计入窗口
            try:
                auth_service.check_rate_limit("login:127.0.0.1:alice", now=base)
            except EasyFillError:
                pass

        # 窗口整体滑出后额度重置：新一轮 10 次放行，第 11 次再次拒绝
        recovered_at = base + RATE_WINDOW_SECONDS + 0.1
        for _ in range(RATE_MAX_ATTEMPTS):
            auth_service.check_rate_limit("login:127.0.0.1:alice", now=recovered_at)

        with pytest.raises(EasyFillError) as caught:
            auth_service.check_rate_limit("login:127.0.0.1:alice", now=recovered_at)
        assert caught.value.status_code == 429

    def test_register_and_login_scopes_are_separate(self, session_factory):
        # 注册与登录频控分桶：10 次注册尝试后，同登录名登录不受影响
        for _ in range(RATE_MAX_ATTEMPTS):
            try:
                auth_service.register_account(
                    session_factory,
                    login_name="alice",
                    password="super-secret-1",
                    secret_key=UNIT_SECRET_KEY,
                    ttl_minutes=30,
                    client_ip="127.0.0.1",
                )
            except EasyFillError:
                pass

        payload = _login(session_factory, "alice", "super-secret-1")
        assert payload["token"]


class TestRequestSchemas:
    """登录名/密码长度与字符集校验收口在 schema 层（extra="forbid"）。"""

    @pytest.mark.parametrize(
        ("login_name", "password"),
        [
            ("alice", "super-secret-1"),  # 常规合法
            ("a._@-z09", "super-secret-1"),  # 全部允许符号
            ("u" * 80, "super-secret-1"),  # 登录名上界
            ("bob", "p" * 128),  # 密码上界
            ("bob", "pass word 9"),  # 密码允许空格
        ],
    )
    def test_valid_payloads_accepted(self, login_name, password):
        data = RegisterData.model_validate({"login_name": login_name, "password": password})
        assert data.login_name == login_name

    @pytest.mark.parametrize(
        ("login_name", "password"),
        [
            ("ab", "super-secret-1"),  # 登录名过短
            ("u" * 81, "super-secret-1"),  # 登录名过长
            ("bad name", "super-secret-1"),  # 登录名含空格
            ("bad/name", "super-secret-1"),  # 登录名非法符号
            ("张三", "super-secret-1"),  # 登录名非 ASCII 字符集
            ("bob", "short1"),  # 密码过短（7 位）
            ("bob", "p" * 129),  # 密码过长
            ("bob", "bad\x00pass9"),  # 密码含控制字符
        ],
    )
    def test_invalid_payloads_rejected(self, login_name, password):
        with pytest.raises(ValidationError):
            RegisterData.model_validate({"login_name": login_name, "password": password})

    def test_extra_fields_rejected(self):
        with pytest.raises(ValidationError):
            LoginData.model_validate(
                {"login_name": "alice", "password": "super-secret-1", "token": "x"}
            )


class TestDeriveSigningKey:
    def test_derived_key_is_32_bytes_regardless_of_secret_length(self):
        # 任意配置密钥长度（含 TestConfig 的 29 字节）都派生 32 字节 HMAC 密钥，
        # 规避 PyJWT InsecureKeyLengthWarning 且行为与配置长度解耦
        for secret in ("", "s", "easyfill-test-only-secret-key", "x" * 128):
            assert len(auth_service.derive_signing_key(secret)) == 32
