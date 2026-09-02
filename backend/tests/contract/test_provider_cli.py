"""`flask provider` CLI 占位命令契约测试。

覆盖：
- `provider list` 输出空注册表骨架（表头 + "阶段 4 落地 Provider Registry"）且退出码 0；
- `provider status` 输出整体"未配置"状态（含 unconfigured/unknown 标记）且退出码 0；
- 两条命令可重复执行且输出稳定（纯骨架输出，不依赖环境与网络）；
- 占位红线：命令输出不包含任何凭据类字段字样。
"""

from flask import Flask

from src.commands.provider import (
    REGISTRY_EMPTY_ROW,
    REGISTRY_PLACEHOLDER_NOTE,
    REGISTRY_TABLE_HEADER,
    STATUS_OVERALL_UNCONFIGURED,
)

# 凭据类字段字样黑名单：占位命令的输出不得出现（占位期无任何真实配置可泄露）
_FORBIDDEN_CREDENTIAL_WORDS = ("api_key", "apikey", "secret", "token")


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
