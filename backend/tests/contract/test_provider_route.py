"""GET /api/provider/status 占位路由契约测试。

覆盖：统一信封形状、data 为 spec §4.12 ProviderDescriptor 最小子集
（providerId=unconfigured、health/authStatus=unknown）、字段集合恰为最小子集
（其余字段阶段 4 冻结，占位期不输出）、request_id 透出、响应不含凭据类字样。
"""

from flask.testing import FlaskClient

from src.schemas.responses import ApiResponse

# spec §4.12 最小子集字段（阶段 3 步骤 7 冻结）：多一个少一个都视为契约漂移
_DESCRIPTOR_MINIMAL_FIELDS = {"providerId", "displayName", "health", "authStatus"}

# 凭据类字段字样黑名单：占位响应正文不得出现
_FORBIDDEN_CREDENTIAL_WORDS = ("api_key", "apikey", "secret", "token")


class TestProviderStatusRoute:
    def test_returns_success_envelope_with_unconfigured_marker(self, client: FlaskClient):
        response = client.get("/api/provider/status")

        assert response.status_code == 200
        assert response.content_type.startswith("application/json")
        body = response.get_json()
        # 信封字段恰好为 data/error/request_id 三键，成功时 error 为 null
        assert set(body) == {"data", "error", "request_id"}
        assert body["error"] is None
        # 占位标记：providerId 固定 unconfigured，health/authStatus 固定 unknown
        assert body["data"]["providerId"] == "unconfigured"
        assert body["data"]["health"] == "unknown"
        assert body["data"]["authStatus"] == "unknown"

    def test_data_is_descriptor_minimal_subset_exactly(self, client: FlaskClient):
        body = client.get("/api/provider/status").get_json()

        assert set(body["data"]) == _DESCRIPTOR_MINIMAL_FIELDS
        # displayName 为非空字符串，保证前端有稳定展示值
        display_name = body["data"]["displayName"]
        assert isinstance(display_name, str) and display_name

    def test_envelope_validates_against_shared_model(self, client: FlaskClient):
        body = client.get("/api/provider/status").get_json()

        # 信封整体可通过共享 Schema 校验（响应形状契约固化）
        envelope = ApiResponse.model_validate(body)
        assert envelope.error is None
        assert envelope.data["providerId"] == "unconfigured"

    def test_request_id_present_and_consistent(self, client: FlaskClient):
        response = client.get("/api/provider/status")
        body = response.get_json()

        assert body["request_id"].startswith("req_")
        # 同一请求内：响应头与信封中的 request_id 一致
        assert response.headers["X-Request-ID"] == body["request_id"]

    def test_response_is_repeatable_across_requests(self, client: FlaskClient):
        first = client.get("/api/provider/status").get_json()
        second = client.get("/api/provider/status").get_json()

        # 占位载荷跨请求完全一致（纯骨架，无状态）
        assert first["data"] == second["data"]

    def test_response_contains_no_credential_markers(self, client: FlaskClient):
        response = client.get("/api/provider/status")

        lowered = response.get_data(as_text=True).lower()
        assert all(word not in lowered for word in _FORBIDDEN_CREDENTIAL_WORDS)
