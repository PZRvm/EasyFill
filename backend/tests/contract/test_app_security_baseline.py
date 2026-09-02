"""安全基线契约测试（步骤 8）：create_app 启动期 fail-fast 与请求日志边界。

覆盖：
- fail-fast：BaseConfig（生产语义）未配置 SECRET_KEY 时 create_app 直接抛
  RuntimeError，而非空值静默运行；DevConfig 允许空密钥启动；TestConfig
  显式注入测试密钥、无需外部 .env 即可启动；
- 日志白名单：访问日志只记录方法/路径/状态码/耗时（request_id 由日志 Filter
  注入记录），查询串中的敏感字段与响应正文绝不落入任何日志输出；
- DB 断连场景的服务端日志侧断言（补步骤 5 的响应侧用例）：探针失败以
  WARNING 留痕（含异常类型名），但库文件路径与驱动错误原文不出现在日志中。
"""

import logging
import re

import pytest
from flask import Flask

from src import config as src_config
from src.api.health.service import reset_probe_cache
from src.app import create_app


@pytest.fixture(autouse=True)
def _isolate_probe_cache():
    """每用例结束清空 health 探针的进程级会话工厂缓存，避免跨用例残留连接。"""
    yield
    reset_probe_cache()


class TestCreateAppSecretFailFast:
    def test_base_config_without_secret_key_refuses_to_start(self):
        # 生产语义 fail-fast：未配置 SECRET_KEY 时启动即明确报错，且错误信息
        # 指引到冻结的环境变量名与 .env.example，不允许空值静默运行
        with pytest.raises(RuntimeError, match="EASYFILL_SECRET_KEY"):
            create_app(src_config.BaseConfig(env={}))

    def test_base_config_with_secret_key_starts(self):
        application = create_app(
            src_config.BaseConfig(env={"EASYFILL_SECRET_KEY": "unit-prod-like-secret"})
        )

        assert isinstance(application, Flask)

    def test_dev_config_without_secret_key_starts(self):
        # 开发配置允许空密钥：本地无鉴权调试不被 fail-fast 阻断（JWT 阶段 4 启用）
        application = create_app(src_config.DevConfig(env={}))

        assert isinstance(application, Flask)

    def test_test_config_starts_without_external_secret(self):
        # 测试配置显式注入测试密钥：不依赖宿主机环境也能通过启动校验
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
    def test_db_unreachable_failure_is_logged_without_sensitive_details(self, tmp_path, caplog):
        application = create_app(src_config.TestConfig())
        application.config["PROPAGATE_EXCEPTIONS"] = False
        # 断连注入方式与 tests/contract/test_health.py 一致：路径指向已存在目录，
        # SQLite 无法把目录当库文件打开，等价"DB 不可达"（响应侧断言已在彼处覆盖）
        application.config["DATABASE_PATH"] = str(tmp_path)

        with caplog.at_level(logging.INFO):
            response = application.test_client().get("/api/health")

        assert response.status_code == 503
        captured = caplog.text
        # 服务端日志侧断言：探针失败必须留痕，且只记录异常类型名供排查定位
        assert "健康检查数据库探针失败" in captured
        assert "OperationalError" in captured
        # 脱敏断言：注入的库文件路径、驱动错误原文与堆栈字样不进任何日志输出
        assert str(tmp_path) not in captured
        assert "unable to open database" not in captured.lower()
        assert "Traceback" not in captured
