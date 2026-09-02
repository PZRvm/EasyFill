"""统一响应信封契约测试。

覆盖：成功信封、404、405、未捕获异常 500 的形状断言；request_id 存在且同请求内一致；
错误 message 不含 Traceback / 绝对路径字样（backend-structure.md §11）。
"""

from flask import Flask

from src.errors import INTERNAL_ERROR_MESSAGE, EasyFillError
from src.schemas.responses import ApiResponse


class TestSuccessEnvelope:
    def test_health_uses_success_envelope(self, client):
        response = client.get("/api/health")

        assert response.status_code == 200
        assert response.content_type.startswith("application/json")
        body = response.get_json()
        # 信封字段恰好为 data/error/request_id 三键
        assert set(body) == {"data", "error", "request_id"}
        assert body["error"] is None
        # 步骤 5 起 data 为真实健康检查载荷（DB 探针细粒度断言见 test_health.py）
        assert body["data"] == {"status": "ok", "checks": {"database": "ok"}}
        # 信封整体可通过 Pydantic 模型校验（响应形状契约固化）
        envelope = ApiResponse.model_validate(body)
        assert envelope.error is None
        assert envelope.data["status"] == "ok"

    def test_provider_placeholder_uses_success_envelope(self, client):
        response = client.get("/api/provider/status")

        assert response.status_code == 200
        body = response.get_json()
        assert set(body) == {"data", "error", "request_id"}
        assert body["error"] is None
        # 步骤 7 起 data 为 spec §4.12 ProviderDescriptor 最小子集（unconfigured 占位）
        assert body["data"] == {
            "providerId": "unconfigured",
            "displayName": "未配置",
            "health": "unknown",
            "authStatus": "unknown",
        }


class TestHttpErrorEnvelope:
    def test_unknown_route_returns_404_envelope(self, client):
        response = client.get("/api/not-exist")

        assert response.status_code == 404
        body = response.get_json()
        assert set(body) == {"data", "error", "request_id"}
        assert body["data"] is None
        error = body["error"]
        # error.code 为统一值（验收口径：/api/not-exist 返回信封且 code 固定）
        assert error["code"] == "NOT_FOUND"
        assert error["retryable"] is False
        assert isinstance(error["message"], str) and error["message"]

    def test_wrong_method_returns_405_envelope(self, client):
        response = client.post("/api/health")

        assert response.status_code == 405
        body = response.get_json()
        assert body["data"] is None
        assert body["error"]["code"] == "METHOD_NOT_ALLOWED"
        assert body["error"]["retryable"] is False


class TestUncaughtExceptionEnvelope:
    def test_uncaught_exception_returns_sanitized_500_envelope(self, app: Flask):
        # 注册必然抛错的临时路由模拟业务未捕获异常；异常原文刻意包含堆栈字样、
        # 绝对路径与伪造密钥，用于断言对外响应被完全脱敏
        @app.get("/api/__boom")
        def _boom():
            raise RuntimeError("Traceback: /Users/secret/easyfill-internal.py leaked sk-test-123")

        client = app.test_client()
        response = client.get("/api/__boom")

        assert response.status_code == 500
        body = response.get_json()
        assert set(body) == {"data", "error", "request_id"}
        assert body["data"] is None
        error = body["error"]
        assert error["code"] == "INTERNAL_ERROR"
        assert error["retryable"] is True
        # 文案为固定脱敏值：不含堆栈、绝对路径与异常原文
        assert error["message"] == INTERNAL_ERROR_MESSAGE
        assert "Traceback" not in error["message"]
        assert "/" not in error["message"]
        assert "sk-test-123" not in error["message"]


class TestEasyFillErrorEnvelope:
    def test_business_error_returns_declared_status_and_payload(self, app: Flask):
        # 注册抛出 EasyFillError 的临时路由，验证业务异常按声明状态码转统一信封
        @app.get("/api/__business_error")
        def _business_error():
            raise EasyFillError(
                "CONTEXT_CAPACITY_EXCEEDED",
                "当前材料超出模型一次处理容量，请调整材料后重试",
                status_code=422,
                retryable=False,
            )

        client = app.test_client()
        response = client.get("/api/__business_error")

        assert response.status_code == 422
        body = response.get_json()
        assert body["data"] is None
        error = body["error"]
        assert error["code"] == "CONTEXT_CAPACITY_EXCEEDED"
        assert error["retryable"] is False
        assert error["message"] == "当前材料超出模型一次处理容量，请调整材料后重试"
        assert body["request_id"].startswith("req_")


class TestRequestIdContract:
    def test_request_id_present_and_consistent_within_request(self, client):
        response = client.get("/api/health")

        body = response.get_json()
        assert body["request_id"].startswith("req_")
        # 同一请求内：响应头与信封中的 request_id 一致
        assert response.headers["X-Request-ID"] == body["request_id"]

    def test_request_id_differs_between_requests(self, client):
        first = client.get("/api/health").get_json()["request_id"]
        second = client.get("/api/health").get_json()["request_id"]

        assert first != second

    def test_error_envelope_also_carries_request_id(self, client):
        body = client.get("/api/not-exist").get_json()

        assert body["request_id"].startswith("req_")
