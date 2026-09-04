"""GET /api/provider/status 路由契约测试。

覆盖两档输出（阶段 5 步骤 7 真实化后的增量契约）：
- 未配置（默认空库）：统一信封形状、data 为 spec §4.12 ProviderDescriptor
  最小子集（providerId=unconfigured、health/authStatus=unknown）、字段集合
  恰为最小子集（既有断言逐字保留）、request_id 透出、响应不含凭据类字样；
- 已激活（种子激活配置行）：返回真实 Descriptor 脱敏子集——超集字段
  adapterVersion/capabilityVersion/modelId/checkedAt/capabilities 增量输出，
  capabilities 不含 authModes（脱敏），响应正文仍不含凭据类字样。
"""

import pytest
from flask import Flask
from flask.testing import FlaskClient
from sqlalchemy.orm import sessionmaker

from src.api.provider.service import reset_provider_registry_cache
from src.persistence.db import create_database_engine, create_session_factory
from src.persistence.models import ModelBase
from src.persistence.repositories import ProviderConfigRepository
from src.schemas.responses import ApiResponse

# spec §4.12 最小子集字段（阶段 3 步骤 7 冻结）：多一个少一个都视为契约漂移
_DESCRIPTOR_MINIMAL_FIELDS = {"providerId", "displayName", "health", "authStatus"}

# 已激活档的超集字段（阶段 5 步骤 7 增量冻结）：最小四字段 + 版本/模型/能力
_DESCRIPTOR_ACTIVE_FIELDS = _DESCRIPTOR_MINIMAL_FIELDS | {
    "adapterVersion",
    "capabilityVersion",
    "modelId",
    "checkedAt",
    "capabilities",
}

# 凭据类字段字样黑名单：占位响应正文不得出现
_FORBIDDEN_CREDENTIAL_WORDS = ("api_key", "apikey", "secret", "token")


@pytest.fixture(autouse=True)
def _reset_provider_registry_cache():
    """每用例后清空 Registry 进程级会话工厂缓存并释放连接。

    与全局 conftest 的 health 探针缓存清理同语义（conftest 不在本步骤触碰
    范围，故在模块内自清）：避免临时库文件被缓存连接锁住、缓存只增不减。
    """
    yield
    reset_provider_registry_cache()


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


@pytest.fixture()
def active_client(app: Flask) -> FlaskClient:
    """在应用测试库中种下 mock 的激活配置行，返回绑定该应用的客户端。

    阶段 5 步骤 7 增量：用真实仓储在 app.config["DATABASE_URL"] 指向的
    当用例 MySQL schema 建表并激活 mock（create_all 与迁移链同构）；用例
    结束释放种子 engine 并清空 Registry 进程级缓存，避免残留连接锁住库。
    """
    engine = create_database_engine(app.config["DATABASE_URL"])
    ModelBase.metadata.create_all(engine)
    factory: sessionmaker = create_session_factory(engine)
    configs = ProviderConfigRepository(factory)
    row = configs.save(
        provider_id="mock",
        adapter_version="1.0.0",
        capability_version="direct-context-v1",
        model_id="easyfill-direct-mock-v1",
        capability_snapshot_json={"max_context": 32000, "max_output": 8192},
    )
    assert configs.set_active(row.id, health_status="healthy", auth_status="valid") is True
    reset_provider_registry_cache()
    yield app.test_client()
    engine.dispose()
    reset_provider_registry_cache()


class TestProviderStatusRouteWithActiveConfig:
    """已激活档：/api/provider/status 返回真实 Descriptor 脱敏子集（增量断言）。"""

    def test_active_status_returns_real_descriptor_superset(self, active_client: FlaskClient):
        response = active_client.get("/api/provider/status")

        assert response.status_code == 200
        body = response.get_json()
        assert body["error"] is None
        data = body["data"]
        # 超集字段恰为最小四字段 + 五个增量字段（增量契约冻结）
        assert set(data) == _DESCRIPTOR_ACTIVE_FIELDS
        assert data["providerId"] == "mock"
        assert data["health"] == "healthy"
        assert data["authStatus"] == "valid"
        assert data["adapterVersion"] == "1.0.0"
        assert data["capabilityVersion"] == "direct-context-v1"
        assert data["modelId"] == "easyfill-direct-mock-v1"
        assert isinstance(data["checkedAt"], str) and data["checkedAt"]

    def test_active_capabilities_subset_matches_mock_profile(self, active_client: FlaskClient):
        data = active_client.get("/api/provider/status").get_json()["data"]
        capabilities = data["capabilities"]
        # 能力口径与 Mock Provider 声明一致（32000/8192）
        assert capabilities["maxContext"] == 32000
        assert capabilities["maxOutput"] == 8192
        assert capabilities["structuredOutput"] is True
        assert capabilities["supportsCancellation"] is True
        assert "text/plain" in capabilities["supportedMimeTypes"]

    def test_active_capabilities_exclude_auth_modes(self, active_client: FlaskClient):
        # 脱敏决策：authModes 属服务端鉴权模式声明，不下发 Renderer
        capabilities = active_client.get("/api/provider/status").get_json()["data"]["capabilities"]
        assert "authModes" not in capabilities

    def test_active_status_repeatable(self, active_client: FlaskClient):
        first = active_client.get("/api/provider/status").get_json()["data"]
        second = active_client.get("/api/provider/status").get_json()["data"]
        # checkedAt 来自同一激活行：两次读取载荷一致
        assert first == second

    def test_active_response_contains_no_credential_markers(self, active_client: FlaskClient):
        response = active_client.get("/api/provider/status")

        lowered = response.get_data(as_text=True).lower()
        assert all(word not in lowered for word in _FORBIDDEN_CREDENTIAL_WORDS)
