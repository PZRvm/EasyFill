"""auth 模块路由层：注册/登录/登出端点与 require_auth 鉴权守卫。

分层约束（backend-structure §4）：router 只做路由、载荷校验与鉴权守卫，
业务编排全部委托本模块 service；数据库 DSN、JWT 密钥与有效期取应用配置
（TestConfig 强制测试 DSN 与固定测试密钥），由 service 经 persistence 层消费。

require_auth 是阶段 5 后续模块（tasks 等）复用的唯一鉴权入口：
- 解析 Authorization: Bearer <token>（缺失/格式非法 → AUTH_REQUIRED 401）；
- JWT 校验与会话状态复核在 service.resolve_access_token 内完成
  （过期/已撤销/会话缺失 → TOKEN_EXPIRED 401，篡改/损坏 → AUTH_REQUIRED 401）；
- 通过后注入 g.user_id / g.token_id，被装饰视图经 Flask g 消费当前身份。
"""

import functools
from collections.abc import Callable
from typing import Any

from flask import Blueprint, current_app, g, jsonify, request
from pydantic import BaseModel, ValidationError

from src.api.auth.schema import (
    INVALID_CREDENTIALS_FORMAT_MESSAGE,
    LoginData,
    RegisterData,
    TokenData,
)
from src.api.auth.service import (
    AUTH_REQUIRED_MESSAGE,
    login_account,
    logout_session,
    register_account,
    resolve_access_token,
    session_factory_for,
)
from src.errors import CODE_AUTH_REQUIRED, CODE_INVALID_REQUEST, EasyFillError
from src.schemas.responses import build_success_envelope

# 挂 /api 前缀：路由注册为 /auth/<action>，最终 URL 与 spec §4.10 冻结口径一致
auth_blueprint = Blueprint("auth", __name__, url_prefix="/api")


def require_auth[View: Callable[..., Any]](view: View) -> View:
    """鉴权守卫装饰器：校验 Bearer Token 并注入 g.user_id / g.token_id。

    对外签名（阶段 4 任务模块复用）：
    ``from src.api.auth import require_auth``，直接装饰 Flask 视图函数；
    鉴权失败以 EasyFillError 抛出，由 app.py 错误处理器转为统一 401 信封。
    """

    @functools.wraps(view)
    def wrapper(*args: Any, **kwargs: Any) -> Any:
        token = _extract_bearer_token()
        user_id, token_id = resolve_access_token(
            session_factory_for(current_app.config.get("DATABASE_URL")),
            token,
            secret_key=str(current_app.config["SECRET_KEY"]),
        )
        # 注入请求级身份上下文：被装饰视图经 g.user_id / g.token_id 消费
        g.user_id = user_id
        g.token_id = token_id
        return view(*args, **kwargs)

    return wrapper


def _extract_bearer_token() -> str:
    """解析 Authorization 头：scheme 大小写不敏感，Token 为空即视为未携带。

    缺头、非 Bearer scheme、空 Token 统一映射 AUTH_REQUIRED 401——与
    "缺失/损坏 Token"的冻结语义一致，不区分细节以防探测。
    """
    header = request.headers.get("Authorization", "")
    scheme, _, token = header.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        raise EasyFillError(CODE_AUTH_REQUIRED, AUTH_REQUIRED_MESSAGE, status_code=401)
    return token.strip()


# 请求体模型泛型（PEP 695）：让解析函数返回值保留调用方给定的具体模型类型
def _parse_json_body[M: BaseModel](model: type[M]) -> M:
    """解析 JSON 请求体并经 pydantic 模型校验（extra="forbid" 拒绝多余键）。

    校验失败使用固定脱敏文案：pydantic 错误信息会回显输入原值，
    凭据（登录名/密码）绝不能出现在错误响应里。
    """
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        raise EasyFillError(
            CODE_INVALID_REQUEST, "请求参数无效：请求体必须是 JSON 对象", status_code=400
        )
    try:
        return model.model_validate(payload)
    except ValidationError as error:
        raise EasyFillError(
            CODE_INVALID_REQUEST, INVALID_CREDENTIALS_FORMAT_MESSAGE, status_code=400
        ) from error


def _client_ip() -> str:
    """取客户端 IP（频控分桶维度之一）；取不到时用固定占位保证键稳定。"""
    return request.remote_addr or "unknown"


@auth_blueprint.post("/auth/register")
def register():
    """注册并签发首个会话：成功输出 TokenData 信封，重复登录名 400。"""
    data = _parse_json_body(RegisterData)
    payload = register_account(
        session_factory_for(current_app.config.get("DATABASE_URL")),
        login_name=data.login_name,
        password=data.password,
        secret_key=str(current_app.config["SECRET_KEY"]),
        ttl_minutes=int(current_app.config["JWT_TTL_MINUTES"]),
        client_ip=_client_ip(),
    )
    # 用响应模型复验载荷形状与取值域，保证信封 data 字段稳定可测
    TokenData.model_validate(payload)
    return jsonify(build_success_envelope(payload, g.request_id)), 200


@auth_blueprint.post("/auth/login")
def login():
    """登录并签发会话：成功输出 TokenData 信封；失败统一文案 401。"""
    data = _parse_json_body(LoginData)
    payload = login_account(
        session_factory_for(current_app.config.get("DATABASE_URL")),
        login_name=data.login_name,
        password=data.password,
        secret_key=str(current_app.config["SECRET_KEY"]),
        ttl_minutes=int(current_app.config["JWT_TTL_MINUTES"]),
        client_ip=_client_ip(),
    )
    TokenData.model_validate(payload)
    return jsonify(build_success_envelope(payload, g.request_id)), 200


@auth_blueprint.post("/auth/logout")
@require_auth
def logout():
    """登出：撤销当前 token_id（幂等），成功输出 {"revoked": true} 信封。"""
    payload = logout_session(
        session_factory_for(current_app.config.get("DATABASE_URL")), g.token_id
    )
    return jsonify(build_success_envelope(payload, g.request_id)), 200
