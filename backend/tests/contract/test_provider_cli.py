"""`flask provider` CLI 占位命令契约测试。

覆盖：
- `provider list` 输出空注册表骨架（表头 + "阶段 4 落地 Provider Registry"）且退出码 0；
- `provider status` 输出整体"未配置"状态（含 unconfigured/unknown 标记）且退出码 0；
- 两条命令可重复执行且输出稳定（纯骨架输出，不依赖环境与网络）；
- 占位红线：命令输出不包含任何凭据类字段字样。
"""

import pytest
from flask import Flask

from src.commands.provider import (
    REGISTRY_EMPTY_ROW,
    REGISTRY_PLACEHOLDER_NOTE,
    REGISTRY_TABLE_HEADER,
    STATUS_OVERALL_UNCONFIGURED,
)

# 凭据类字段字样黑名单：占位命令的输出不得出现（占位期无任何真实配置可泄露）
_FORBIDDEN_CREDENTIAL_WORDS = ("api_key", "apikey", "secret", "token")


@pytest.fixture(autouse=True)
def _reset_provider_registry_cache():
    """每用例后清空 Registry 进程级会话工厂缓存并释放连接（模块内自清）。"""
    from src.api.provider.service import reset_provider_registry_cache

    yield
    reset_provider_registry_cache()


class TestProviderListCommand:
    def test_list_outputs_registry_skeleton_and_exits_zero(self, app: Flask):
        result = app.test_cli_runner().invoke(args=["provider", "list"])

        assert result.exit_code == 0
        # 空注册表骨架三要素：占位说明、表头、空行标记
        assert REGISTRY_PLACEHOLDER_NOTE in result.output
        assert REGISTRY_TABLE_HEADER in result.output
        assert REGISTRY_EMPTY_ROW in result.output

    def test_list_is_repeatable_with_stable_output(self, app: Flask):
        runner = app.test_cli_runner()
        first = runner.invoke(args=["provider", "list"])
        second = runner.invoke(args=["provider", "list"])

        assert first.exit_code == 0
        assert second.exit_code == 0
        # 无环境依赖的纯文本输出：重复执行结果必须一致
        assert first.output == second.output

    def test_list_output_contains_no_credential_markers(self, app: Flask):
        result = app.test_cli_runner().invoke(args=["provider", "list"])

        lowered = result.output.lower()
        assert all(word not in lowered for word in _FORBIDDEN_CREDENTIAL_WORDS)


class TestProviderStatusCommand:
    def test_status_outputs_unconfigured_state_and_exits_zero(self, app: Flask):
        result = app.test_cli_runner().invoke(args=["provider", "status"])

        assert result.exit_code == 0
        # 整体"未配置"状态 + 占位取值标记（对齐路由侧 unconfigured/unknown 语义）
        assert STATUS_OVERALL_UNCONFIGURED in result.output
        assert "providerId=unconfigured" in result.output
        assert "health=unknown" in result.output
        assert "authStatus=unknown" in result.output
        assert REGISTRY_PLACEHOLDER_NOTE in result.output

    def test_status_is_repeatable_with_stable_output(self, app: Flask):
        runner = app.test_cli_runner()
        first = runner.invoke(args=["provider", "status"])
        second = runner.invoke(args=["provider", "status"])

        assert first.exit_code == 0
        assert second.exit_code == 0
        assert first.output == second.output

    def test_status_output_contains_no_credential_markers(self, app: Flask):
        result = app.test_cli_runner().invoke(args=["provider", "status"])

        lowered = result.output.lower()
        assert all(word not in lowered for word in _FORBIDDEN_CREDENTIAL_WORDS)


# ---- 阶段 5 步骤 7 增量：激活配置下的真实输出（既有未配置断言逐字保留） --------


@pytest.fixture()
def app_with_active_provider(app: Flask) -> Flask:
    """在应用测试库中种下 mock 的激活配置行（与路由侧增量夹具同一构造方式）。

    用例结束释放种子 engine 并清空 Registry 进程级缓存，避免残留连接锁住库。
    """
    from sqlalchemy.orm import sessionmaker

    from src.api.provider.service import reset_provider_registry_cache
    from src.persistence.db import create_database_engine, create_session_factory
    from src.persistence.models import ModelBase
    from src.persistence.repositories import ProviderConfigRepository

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
    yield app
    engine.dispose()
    reset_provider_registry_cache()


class TestProviderListCommandWithActiveConfig:
    def test_list_outputs_real_active_row(self, app_with_active_provider: Flask):
        result = app_with_active_provider.test_cli_runner().invoke(args=["provider", "list"])

        assert result.exit_code == 0
        assert REGISTRY_TABLE_HEADER in result.output
        # 真实行：mock / 展示名 / 健康（不再输出占位空行标记）
        assert "mock  " in result.output
        assert "易填通直接上下文 Mock Provider" in result.output
        assert "healthy" in result.output
        assert REGISTRY_EMPTY_ROW not in result.output

    def test_list_active_output_contains_no_credential_markers(
        self, app_with_active_provider: Flask
    ):
        result = app_with_active_provider.test_cli_runner().invoke(args=["provider", "list"])

        lowered = result.output.lower()
        assert all(word not in lowered for word in _FORBIDDEN_CREDENTIAL_WORDS)


class TestProviderStatusCommandWithActiveConfig:
    def test_status_outputs_real_active_state(self, app_with_active_provider: Flask):
        result = app_with_active_provider.test_cli_runner().invoke(args=["provider", "status"])

        assert result.exit_code == 0
        # 真实状态行：激活 Provider 四元组 + 健康/认证
        assert "providerId=mock" in result.output
        assert "health=healthy" in result.output
        assert "authStatus=valid" in result.output
        assert "modelId=easyfill-direct-mock-v1" in result.output
        assert "adapterVersion=1.0.0" in result.output
        assert "capabilityVersion=direct-context-v1" in result.output
        # 已配置：不再输出"整体状态：未配置"骨架
        assert STATUS_OVERALL_UNCONFIGURED not in result.output

    def test_status_active_output_contains_no_credential_markers(
        self, app_with_active_provider: Flask
    ):
        result = app_with_active_provider.test_cli_runner().invoke(args=["provider", "status"])

        lowered = result.output.lower()
        assert all(word not in lowered for word in _FORBIDDEN_CREDENTIAL_WORDS)
