"""安全基线契约测试（步骤 8）：create_app 启动期 fail-fast 与请求日志边界。

覆盖：
- fail-fast：BaseConfig（生产语义）未配置 SECRET_KEY 时 create_app 直接抛
  RuntimeError，而非空值静默运行；DevConfig 允许空密钥启动；TestConfig
  显式注入测试密钥、无需外部 .env 即可启动；
- DSN fail-fast（MySQL 迁移批次新增契约）：合法启动必须同时提供形状合法的
  EASYFILL_DATABASE_URL——"有密钥但缺 DSN"与"Dev 宽松密钥但缺 DSN"同样拒绝
  启动，正向用例经 mysql_schema 注入真实可连 DSN 验证；
- 日志白名单：访问日志只记录方法/路径/状态码/耗时（request_id 由日志 Filter
  注入记录），查询串中的敏感字段与响应正文绝不落入任何日志输出；
- DB 断连场景的服务端日志侧断言（补步骤 5 的响应侧用例）：探针失败以
  WARNING 留痕（含异常类型名），但 DSN 主机与驱动错误原文不出现在日志中。
"""

import logging
import re

import pytest
from flask import Flask

from src import config as src_config
from src.api.health.service import reset_probe_cache
from src.app import create_app

# 断连注入 DSN（与 test_health.py 同口径）：本机 1 号端口无监听，连接立即被拒
UNREACHABLE_DATABASE_URL = "mysql+pymysql://unreachable@127.0.0.1:1/?charset=utf8mb4"


@pytest.fixture(autouse=True)
def _isolate_probe_cache():
    """每用例结束清空 health 探针的进程级会话工厂缓存，避免跨用例残留连接。"""
    yield
    reset_probe_cache()


class TestCreateAppSecretFailFast:
    def test_base_config_without_secret_key_refuses_to_start(self):
        # 生产语义 fail-fast：未配置 SECRET_KEY 时启动即明确报错，且错误信息
        # 指引到冻结的环境变量名与 .env.example，不允许空值静默运行
        # （SECRET_KEY 校验先于 DATABASE_URL，缺 DSN 不影响本断言）
        with pytest.raises(RuntimeError, match="EASYFILL_SECRET_KEY"):
            create_app(src_config.BaseConfig(env={}))

    def test_base_config_with_secret_key_starts(self, mysql_schema: str):
        # 合法启动 = 密钥 + 形状合法的 MySQL DSN（mysql_schema 为真实可连的
        # 当用例 schema，正向验证 2026-09-04 裁决后的双 fail-fast 契约）
        application = create_app(
            src_config.BaseConfig(
                env={
                    "EASYFILL_SECRET_KEY": "unit-prod-like-secret",
                    "EASYFILL_DATABASE_URL": mysql_schema,
                }
            )
        )

        assert isinstance(application, Flask)

    def test_base_config_with_secret_key_but_no_dsn_refuses_to_start(self):
        # DSN fail-fast 契约（MySQL 迁移批次）：密钥齐备但缺 DSN 同样拒绝启动
        with pytest.raises(RuntimeError, match="EASYFILL_DATABASE_URL"):
            create_app(src_config.BaseConfig(env={"EASYFILL_SECRET_KEY": "k" * 32}))

    def test_dev_config_without_secret_key_starts(self, mysql_schema: str):
        # 开发配置允许空密钥：本地无鉴权调试不被 fail-fast 阻断（JWT 阶段 4 启用）；
        # DSN 仍必须提供（Dev 无本地文件库回退），经 mysql_schema 注入
        application = create_app(src_config.DevConfig(env={"EASYFILL_DATABASE_URL": mysql_schema}))

        assert isinstance(application, Flask)

    def test_test_config_starts_without_external_secret(self):
        # 测试配置显式注入测试密钥与占位 DSN：不依赖宿主机环境也能通过启动校验
        application = create_app(src_config.TestConfig())

        assert isinstance(application, Flask)


class TestRequestLogWhitelist:
    def test_access_log_records_only_whitelisted_fields(self, app: Flask, caplog):
        # 临时探针路由：响应正文带唯一标记，用于断言正文不进日志
        @app.get("/api/__log_probe")
        def _log_probe():
            return {"echo": "RESPONSE-BODY-MARKER-7c2f"}

        with caplog.at_level(logging.INFO):
            response = app.test_client().get(
                "/api/__log_probe?token=SECRET-TOKEN-DO-NOT-LOG&api_key=sk-live-abc123"
            )

        assert response.status_code == 200
        # 应用访问日志记录必须存在（app.py after_request 的 info 日志）；
        # 以 app.logger.name 动态匹配，避免硬编码 Flask 内部日志器命名
        access_records = [
            record
            for record in caplog.records
            if record.name == app.logger.name and "->" in record.getMessage()
        ]
        assert access_records, "访问日志未捕获：请求日志中间件可能未生效"
        message = access_records[-1].getMessage()
        # 白名单形状（全匹配）：只含 方法 路径 -> 状态码 (耗时ms)。
        # fullmatch 保证查询串不会拼接进路径字段（request.path 不含 query string）
        assert re.fullmatch(r"GET /api/__log_probe -> 200 \(\d+\.\d+ms\)", message), message
        # request_id 由 RequestIdLogFilter 注入到日志记录（请求级日志上下文）
        request_id = getattr(access_records[-1], "request_id", None)
        assert isinstance(request_id, str) and request_id.startswith("req_")

    def test_query_string_secrets_and_body_never_reach_any_log(self, app: Flask, caplog):
        @app.get("/api/__log_probe")
        def _log_probe():
            return {"echo": "RESPONSE-BODY-MARKER-7c2f"}

        with caplog.at_level(logging.INFO):
            response = app.test_client().get(
                "/api/__log_probe?token=SECRET-TOKEN-DO-NOT-LOG&api_key=sk-live-abc123"
            )

        assert response.status_code == 200
        captured = caplog.text
        # 敏感字段值不进任何日志：查询串中的凭据值与其字段名、响应正文标记
        assert "SECRET-TOKEN-DO-NOT-LOG" not in captured
        assert "sk-live-abc123" not in captured
        assert "token=" not in captured
        assert "api_key" not in captured
        assert "RESPONSE-BODY-MARKER-7c2f" not in captured


class TestHealthFailureServerLog:
    def test_db_unreachable_failure_is_logged_without_sensitive_details(self, caplog):
        config = src_config.TestConfig()
        config.DATABASE_URL = UNREACHABLE_DATABASE_URL
        application = create_app(config)
        application.config["PROPAGATE_EXCEPTIONS"] = False
        # 断连注入方式与 tests/contract/test_health.py 一致：DSN 指向本机 1 号
        # 端口（无监听，连接立即被拒），等价"DB 不可达"（响应侧断言已在彼处覆盖）
        client = application.test_client()

        with caplog.at_level(logging.INFO):
            response = client.get("/api/health")

        assert response.status_code == 503
        captured = caplog.text
        # 服务端日志侧断言：探针失败必须留痕，且只记录异常类型名供排查定位
        assert "健康检查数据库探针失败" in captured
        assert "OperationalError" in captured
        # 脱敏断言：注入的 DSN 主机/端口、驱动错误原文与堆栈字样不进任何日志输出
        assert "127.0.0.1" not in captured
        assert "unreachable" not in captured.lower()
        assert "Traceback" not in captured
