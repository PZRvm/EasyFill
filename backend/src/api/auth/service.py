"""auth 模块业务编排：注册、登录、登出、JWT 签发/校验、会话撤销与频控。

分层与安全约定（backend-structure §9 / spec SEC-005）：
- 本模块不 import Flask：密钥、TTL、来源 IP 等请求态全部由 router 注入，
  保证可脱离应用上下文做单元测试；
- 密码使用 Werkzeug pbkdf2:sha256 + 随机盐，明文只存在于请求处理栈内存，
  绝不进入日志、响应或数据库（user_account 只存 password_hash）；
- JWT 固定 HS256，claims 只含 sub（用户 id）/token_id/iat/exp；签发密钥经
  derive_signing_key() 从 config.SECRET_KEY 派生（SHA-256 摘要恒为 32 字节，
  避免 PyJWT 对 <32 字节 HMAC 密钥的 InsecureKeyLengthWarning，且测试/开发/
  生产任何配置长度下行为一致）；
- auth_session 只经既有仓储写入（issue/revoke）；按 token_id 读取会话记录
  在本模块以最小只读查询补充——仓储未提供该读面且本波次禁改 repositories.py；
- 登录失败对外统一文案（不暴露用户是否存在），并以固定假哈希对不存在的
  用户执行一次同代价校验，拉平响应耗时；
- 注册/登录频控为进程内滑动窗口（每 登录名+IP 60 秒 10 次），超限复用传输层
  CODE_REQUEST_FAILED（HTTP 429、retryable=true）。
"""

import hashlib
import threading
import time
import uuid
from collections import deque
from datetime import timedelta
from typing import Any

import jwt as pyjwt
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, sessionmaker
from werkzeug.security import check_password_hash, generate_password_hash

from src.api.auth.schema import TokenData
from src.errors import (
    CODE_AUTH_REQUIRED,
    CODE_INVALID_REQUEST,
    CODE_REQUEST_FAILED,
    CODE_TOKEN_EXPIRED,
    EasyFillError,
)
from src.persistence.db import create_database_engine, create_session_factory
from src.persistence.models import AuthSession, beijing_now
from src.persistence.repositories import AuthSessionRepository, UserAccountRepository

# ---- 对外固定文案（脱敏：不含登录名、密码、Token 与内部路径） ------------------
LOGIN_FAILED_MESSAGE = "登录名或密码不正确"
LOGIN_NAME_TAKEN_MESSAGE = "登录名已被注册"
AUTH_REQUIRED_MESSAGE = "未登录或登录凭证无效，请先登录"
TOKEN_EXPIRED_MESSAGE = "登录状态已过期，请重新登录"
RATE_LIMITED_MESSAGE = "请求过于频繁，请稍后重试"

# 密码哈希算法（Werkzeug 方法串：pbkdf2-sha256 + 随机盐，阶段 5 定稿口径）
_PASSWORD_HASH_METHOD = "pbkdf2:sha256"

# 固定假哈希：登录名不存在时用它执行一次校验，拉平"用户不存在/密码错误"两条
# 路径的响应耗时，削弱按耗时探测用户存在性的侧信道（值本身无任何凭据含义）
_DUMMY_PASSWORD_HASH = generate_password_hash(
    "easyfill-dummy-verify-target", method=_PASSWORD_HASH_METHOD
)

# JWT 签名算法（冻结：HS256 对称密钥，密钥只存在服务端）
_JWT_ALGORITHM = "HS256"


def derive_signing_key(secret_key: str) -> bytes:
    """从配置密钥派生 32 字节 HMAC 签名密钥（SHA-256 摘要）。

    恒定 32 字节的两点收益：规避 PyJWT 对短 HMAC 密钥的告警（RFC 7518 §3.2
    建议 ≥32 字节），并保证配置密钥长度变化不影响签发/校验行为。
    """
    return hashlib.sha256(secret_key.encode("utf-8")).digest()


def hash_password(password: str) -> str:
    """生成带随机盐的密码哈希（只入 user_account.password_hash，明文不外流）。"""
    return generate_password_hash(password, method=_PASSWORD_HASH_METHOD)


# ---- 会话工厂缓存（与 api/health/service.py 同构：按 DSN 缓存 engine） --------
_session_factory_cache: dict[str, sessionmaker[Session]] = {}
_cache_lock = threading.Lock()


def session_factory_for(database_url: str | None) -> sessionmaker[Session]:
    """取指定数据库 DSN 的会话工厂；缓存未命中时经 persistence 工厂创建。

    database_url 为空时显式抛错（诚实性原则：无本地文件库回退）；正常请求
    路径下由 router 传入 app.config["DATABASE_URL"]，保证应用配置是唯一
    事实来源。engine 创建统一委托 persistence/db.py（连接池探活/回收）。
    """
    if not database_url:
        raise RuntimeError(
            "数据库 DSN 未配置：请复制 backend/.env.example 为 .env 并设置 "
            "EASYFILL_DATABASE_URL（mysql+pymysql://...），服务端无本地文件库回退"
        )
    key = database_url
    with _cache_lock:
        factory = _session_factory_cache.get(key)
        if factory is None:
            factory = create_session_factory(create_database_engine(key))
            _session_factory_cache[key] = factory
    return factory


def reset_auth_session_cache() -> None:
    """清空进程级会话工厂缓存并释放底层连接：仅供测试隔离使用。"""
    with _cache_lock:
        for factory in _session_factory_cache.values():
            engine = factory.kw.get("bind")
            if engine is not None:
                engine.dispose()
        _session_factory_cache.clear()


# ---- 注册/登录频控：进程内滑动窗口（每 登录名+IP，窗口 60 秒上限 10 次） --------
_RATE_WINDOW_SECONDS = 60.0
_RATE_MAX_ATTEMPTS = 10
# 键空间上限：登录名来自请求体（不可信输入），防止按键数无界增长；超限时先
# 清理过期桶再插入
_RATE_MAX_TRACKED_KEYS = 4096

_rate_buckets: dict[str, deque[float]] = {}
_rate_lock = threading.Lock()


def check_rate_limit(key: str, *, now: float | None = None) -> None:
    """记录一次尝试并在滑动窗口超限时抛 429。

    计数在鉴权校验之前发生：无论后续成功失败，每次尝试都计入窗口
    （被拒绝的请求同样占额度，保证持续暴力尝试始终被压在阈值之上）；
    超限抛 EasyFillError(CODE_REQUEST_FAILED, 429, retryable=True)——复用
    传输层既有常量，不新增业务错误码。
    """
    current = time.monotonic() if now is None else now
    cutoff = current - _RATE_WINDOW_SECONDS
    with _rate_lock:
        bucket = _rate_buckets.get(key)
        if bucket is None:
            if len(_rate_buckets) >= _RATE_MAX_TRACKED_KEYS:
                _prune_expired_buckets(cutoff)
            bucket = deque()
            _rate_buckets[key] = bucket
        bucket.append(current)
        # 滑窗左界左移：丢弃已出窗的旧时间戳
        while bucket and bucket[0] <= cutoff:
            bucket.popleft()
        if len(bucket) > _RATE_MAX_ATTEMPTS:
            # 内存上界：只保留最近 N 个时间戳，拒绝期间高频重试也不会撑大 deque
            while len(bucket) > _RATE_MAX_ATTEMPTS:
                bucket.popleft()
            raise EasyFillError(
                CODE_REQUEST_FAILED,
                RATE_LIMITED_MESSAGE,
                status_code=429,
                retryable=True,
            )


def _prune_expired_buckets(cutoff: float) -> None:
    """清理完全过期的频控桶（须持锁调用），把键空间压回上限以内。"""
    expired_keys = [
        key for key, bucket in _rate_buckets.items() if not bucket or bucket[-1] <= cutoff
    ]
    for key in expired_keys:
        del _rate_buckets[key]


def reset_rate_limiter() -> None:
    """清空进程内频控窗口：仅供测试隔离使用。"""
    with _rate_lock:
        _rate_buckets.clear()


# ---- 业务流程 ----------------------------------------------------------------


def register_account(
    session_factory: sessionmaker[Session],
    *,
    login_name: str,
    password: str,
    secret_key: str,
    ttl_minutes: int,
    client_ip: str,
) -> dict[str, Any]:
    """注册新账户并直接签发首个会话（前端 register -> Session 语义）。

    重复登录名：先经 find_by_login_name 显式预检给出稳定错误，并发竞态下
    由唯一约束兜底（IntegrityError 同样归一），两条路径错误码/文案一致。
    """
    check_rate_limit(f"register:{client_ip}:{login_name}")
    users = UserAccountRepository(session_factory)
    if users.find_by_login_name(login_name) is not None:
        raise EasyFillError(CODE_INVALID_REQUEST, LOGIN_NAME_TAKEN_MESSAGE, status_code=400)
    try:
        account = users.create(login_name=login_name, password_hash=hash_password(password))
    except IntegrityError as error:
        # 并发同注册名：唯一约束拒绝，归一为与预检相同的对外错误
        raise EasyFillError(
            CODE_INVALID_REQUEST, LOGIN_NAME_TAKEN_MESSAGE, status_code=400
        ) from error
    return _issue_session_payload(
        session_factory,
        user_id=account.id,
        secret_key=secret_key,
        ttl_minutes=ttl_minutes,
    )


def login_account(
    session_factory: sessionmaker[Session],
    *,
    login_name: str,
    password: str,
    secret_key: str,
    ttl_minutes: int,
    client_ip: str,
) -> dict[str, Any]:
    """校验凭据并签发会话；失败对外统一文案，不暴露用户是否存在。"""
    check_rate_limit(f"login:{client_ip}:{login_name}")
    account = UserAccountRepository(session_factory).find_by_login_name(login_name)
    if account is None:
        # 假哈希同代价校验：拉平"用户不存在"与"密码错误"的耗时差
        check_password_hash(_DUMMY_PASSWORD_HASH, password)
        raise EasyFillError(CODE_AUTH_REQUIRED, LOGIN_FAILED_MESSAGE, status_code=401)
    if not check_password_hash(account.password_hash, password):
        raise EasyFillError(CODE_AUTH_REQUIRED, LOGIN_FAILED_MESSAGE, status_code=401)
    return _issue_session_payload(
        session_factory,
        user_id=account.id,
        secret_key=secret_key,
        ttl_minutes=ttl_minutes,
    )


def logout_session(session_factory: sessionmaker[Session], token_id: str) -> dict[str, Any]:
    """撤销当前会话（幂等）：仓储对已撤销记录重复撤销为无害空操作。"""
    AuthSessionRepository(session_factory).revoke(token_id)
    return {"revoked": True}


def resolve_access_token(
    session_factory: sessionmaker[Session],
    token: str,
    *,
    secret_key: str,
) -> tuple[str, str]:
    """校验访问令牌并返回 (user_id, token_id)，供 require_auth 注入请求上下文。

    失败映射（阶段 5 冻结语义）：
    - JWT 过期 → TOKEN_EXPIRED；
    - 篡改/损坏/缺字段 → AUTH_REQUIRED；
    - 会话记录不存在、已撤销或库内已过期 → TOKEN_EXPIRED
      （签发口径"JWT 有效期 == 会话有效期"，库内状态是撤销事实的唯一来源）。
    """
    signing_key = derive_signing_key(secret_key)
    try:
        claims = pyjwt.decode(
            token,
            signing_key,
            algorithms=[_JWT_ALGORITHM],
            options={"require": ["sub", "token_id", "exp"]},
        )
    except pyjwt.ExpiredSignatureError as error:
        raise EasyFillError(CODE_TOKEN_EXPIRED, TOKEN_EXPIRED_MESSAGE, status_code=401) from error
    except pyjwt.InvalidTokenError as error:
        # ExpiredSignatureError 是 InvalidTokenError 子类，须先捕获前者再兜底
        raise EasyFillError(CODE_AUTH_REQUIRED, AUTH_REQUIRED_MESSAGE, status_code=401) from error

    user_id = str(claims["sub"])
    token_id = str(claims["token_id"])
    record = _find_session_record(session_factory, token_id)
    if record is None or record.revoked_at is not None or record.expires_at <= beijing_now():
        raise EasyFillError(CODE_TOKEN_EXPIRED, TOKEN_EXPIRED_MESSAGE, status_code=401)
    return user_id, token_id


def _issue_session_payload(
    session_factory: sessionmaker[Session],
    *,
    user_id: str,
    secret_key: str,
    ttl_minutes: int,
) -> dict[str, Any]:
    """签发 auth_session 记录 + JWT，并返回 TokenData 形状的载荷。

    token_id 即 auth_session 主键（uuid4 hex，32 字符 < 列宽 64）；
    expires_at 用北京墙钟 naive 与全库时间口径一致，JWT exp 用 epoch 秒，
    两者由同一 ttl 推导，语义等价。
    """
    token_id = uuid.uuid4().hex
    issued_at_epoch = int(time.time())
    expires_at_epoch = issued_at_epoch + ttl_minutes * 60
    expires_at_wall_clock = beijing_now() + timedelta(minutes=ttl_minutes)

    token = pyjwt.encode(
        {
            "sub": user_id,
            "token_id": token_id,
            "iat": issued_at_epoch,
            "exp": expires_at_epoch,
        },
        derive_signing_key(secret_key),
        algorithm=_JWT_ALGORITHM,
    )
    # 复用既有仓储写入会话记录（明文 Token 绝不入库，只存 token_id 标识）
    AuthSessionRepository(session_factory).issue(
        token_id=token_id, user_id=user_id, expires_at=expires_at_wall_clock
    )
    return TokenData(token=token, expires_at=expires_at_wall_clock.isoformat()).model_dump()


def _find_session_record(
    session_factory: sessionmaker[Session], token_id: str
) -> AuthSession | None:
    """按 token_id 只读查询会话记录。

    仓储未提供按 token_id 的读面（本波次禁改 repositories.py），此处以最小
    只读查询补充；仍遵守"engine/session 创建收拢在 persistence 层"的边界。
    """
    with session_factory() as session:
        return session.get(AuthSession, token_id)
