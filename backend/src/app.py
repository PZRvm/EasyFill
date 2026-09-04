"""Flask 应用工厂：蓝图注册、请求 ID 中间件与统一 JSON 错误兜底。

入口约定：
- CLI/开发：`flask --app src.app run`（加载模块级 app 实例，默认 DevConfig）；
- 测试/其他环境：`create_app(config_object=...)` 注入分层配置实例（如 TestConfig）。

错误兜底：EasyFillError、HTTPException（404/405 等）与未捕获异常统一输出
{ data, error, request_id } 信封；未捕获异常的堆栈只进服务端日志（带 request_id 上下文），
对外文案固定脱敏，不含堆栈、内部路径与异常原文。
"""

import logging
import time

from flask import Flask, g, has_request_context, jsonify, request
from werkzeug.exceptions import HTTPException

from src.agent.workflows import build_langgraph_generation_runner
from src.api.auth import auth_blueprint
from src.api.health.router import health_blueprint
from src.api.provider.router import provider_blueprint
from src.api.tasks import tasks_blueprint
from src.commands.provider import provider_cli
from src.config import BaseConfig, DevConfig
from src.errors import EasyFillError, http_status_error, internal_error
from src.schemas.responses import build_error_envelope, generate_request_id


class RequestIdLogFilter(logging.Filter):
    """把当前请求的 request_id 注入每条日志记录，形成请求级日志上下文。

    无请求上下文（如启动期日志）时以 '-' 占位，保证日志格式稳定可解析。
    """

    def filter(self, record: logging.LogRecord) -> bool:
        record.request_id = getattr(g, "request_id", "-") if has_request_context() else "-"
        return True


def create_app(config_object: BaseConfig | None = None) -> Flask:
    """应用工厂：默认 DevConfig；测试经 config_object 注入 TestConfig（传实例）。"""
    config = config_object if config_object is not None else DevConfig()
    # 安全基线 fail-fast（步骤 8）：非开发配置未配置 SECRET_KEY 时直接拒绝启动，
    # 防止空密钥静默运行——Dev 放行以便本地开发，TestConfig 已显式注入测试密钥
    config.validate_secret_key()
    # MySQL 迁移批次（2026-09-04）：数据库 DSN 缺失或形状非法时拒绝启动，
    # Base/Dev 一致——服务端不再有任何本地文件库回退；DATABASE_URL 经
    # from_object 注入 app.config，作为 router/service 层取 DSN 的唯一事实来源
    config.validate_database_url()
    app = Flask(__name__)
    app.config.from_object(config)
    # 阶段 5 步骤 8：生成执行器注入 LangGraph 工作流实现（router 注入缝不变，
    # 测试仍可经同键覆盖；执行器惰性建连，应用工厂期无任何连接副作用）
    app.config["TASKS_GENERATION_RUNNER"] = build_langgraph_generation_runner(config)
    _configure_logging(app)
    _register_blueprints(app)
    # CLI 注册：provider 占位命令组（flask provider list/status，真实实现阶段 4 落地）
    app.cli.add_command(provider_cli)
    _register_request_lifecycle(app)
    _register_error_handlers(app)
    return app


def _configure_logging(app: Flask) -> None:
    """按 LOG_LEVEL 设置应用日志级别，并确保 handler 带 request_id 上下文。

    注意：app.logger 以模块名命名、跨应用实例共享，重复 create_app 时只补齐缺失项；
    Flask 可能预置默认 handler（无 request_id 渲染），因此对全部 handler 统一覆盖格式。
    """
    level_name = str(app.config.get("LOG_LEVEL", "INFO")).upper()
    app.logger.setLevel(getattr(logging, level_name, logging.INFO))
    if not app.logger.handlers:
        app.logger.addHandler(logging.StreamHandler())
    formatter = logging.Formatter("%(asctime)s %(levelname)s [%(request_id)s] %(name)s %(message)s")
    for handler in app.logger.handlers:
        handler.setFormatter(formatter)
        if not any(isinstance(existing, RequestIdLogFilter) for existing in handler.filters):
            handler.addFilter(RequestIdLogFilter())


def _register_blueprints(app: Flask) -> None:
    """注册 API 蓝图：health 与 provider 均为占位实现（步骤 5/7 落地真实逻辑）。"""
    app.register_blueprint(auth_blueprint)
    app.register_blueprint(health_blueprint)
    app.register_blueprint(provider_blueprint)
    # 阶段 5 步骤 4：任务模块六端点（创建/上传/容量/生成/状态/取消，全挂 require_auth）
    app.register_blueprint(tasks_blueprint)


def _register_request_lifecycle(app: Flask) -> None:
    """请求 ID 中间件：每请求生成唯一 ID，注入响应头、错误信封与日志上下文。"""

    @app.before_request
    def attach_request_context() -> None:
        # 每个请求生成唯一 ID；before_request 先于路由分发执行，404 请求同样携带
        g.request_id = generate_request_id()
        g.request_started_at = time.perf_counter()

    @app.after_request
    def finalize_request(response):
        duration_ms = (
            time.perf_counter() - getattr(g, "request_started_at", time.perf_counter())
        ) * 1000
        # 安全规则：访问日志只记录方法/路径/状态码/耗时，不含查询串、正文与凭据
        app.logger.info(
            "%s %s -> %d (%.1fms)",
            request.method,
            request.path,
            response.status_code,
            duration_ms,
        )
        # 响应头回带 request_id，供客户端与信封互证、便于问题排查
        response.headers["X-Request-ID"] = getattr(g, "request_id", "-")
        return response


def _current_request_id() -> str:
    """读取当前请求 ID；若错误发生在中间件之前则兜底生成并写回 g，保证信封字段始终存在。"""
    request_id = getattr(g, "request_id", None)
    if not request_id:
        request_id = generate_request_id()
        g.request_id = request_id
    return request_id


def _register_error_handlers(app: Flask) -> None:
    """统一 JSON 错误兜底：业务异常、HTTPException 与未捕获异常均输出信封。"""

    @app.errorhandler(EasyFillError)
    def handle_easyfill_error(error: EasyFillError):
        # 业务异常：按抛出方指定的状态码与载荷转换为统一信封
        payload = build_error_envelope(error.to_api_error(), _current_request_id())
        return jsonify(payload), error.status_code

    @app.errorhandler(HTTPException)
    def handle_http_exception(error: HTTPException):
        # 框架层 HTTP 错误（404/405 等）：固定中文文案映射，不透出 Werkzeug 默认描述
        status_code = error.code if isinstance(error.code, int) else 500
        payload = build_error_envelope(http_status_error(status_code), _current_request_id())
        response = jsonify(payload)
        response.status_code = status_code
        # 保留 405 的 Allow 头以满足 HTTP 语义
        valid_methods = getattr(error, "valid_methods", None)
        if status_code == 405 and valid_methods:
            response.headers["Allow"] = ", ".join(valid_methods)
        return response

    @app.errorhandler(Exception)
    def handle_uncaught_exception(error: Exception):
        # 服务端日志记录完整堆栈（request_id 已由日志 Filter 注入）；对外固定脱敏文案
        app.logger.exception("未捕获异常（%s）", type(error).__name__)
        payload = build_error_envelope(internal_error(), _current_request_id())
        return jsonify(payload), 500


# 模块级应用实例：供 `flask --app src.app` CLI 直接加载（默认开发配置）
app = create_app()
