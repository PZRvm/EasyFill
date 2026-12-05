"""部署激活回归：使用内存替身，不访问数据库、.env 或真实 Provider。"""

import ast
import contextlib
import importlib.util
import io
import subprocess
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

# 直接加载同目录脚本，避免导入 Flask 应用或使用仓库测试的真实 MySQL 夹具。
SCRIPT_PATH = Path(__file__).with_name("activate_provider.py")
spec = importlib.util.spec_from_file_location("docker_activate_provider", SCRIPT_PATH)
assert spec is not None and spec.loader is not None
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def status(**overrides):
    """创建脱敏四元组替身，测试无需任何真实凭据。"""
    values = {
        "provider_id": "bailian",
        "model_id": "test-model",
        "adapter_version": "adapter-1",
        "capability_version": "capability-1",
        "health": "healthy",
        "auth_status": "valid",
    }
    return SimpleNamespace(**(values | overrides))


class ActivationTests(unittest.TestCase):
    """跳过和强制分支必须与 Registry 写入边界一致。"""

    def setUp(self):
        self.registry = Mock()
        self.registry.get_provider.return_value.descriptor.return_value = status()
        self.registry.get_active_status.return_value = status()
        self.registry.activate.return_value = status()
        self.output = io.StringIO()
        self.redirect = contextlib.redirect_stdout(self.output)
        self.redirect.__enter__()
        self.addCleanup(self.redirect.__exit__, None, None, None)

    def test_matching_binding_does_not_activate(self):
        self.assertFalse(module.activate_provider(self.registry))
        self.registry.activate.assert_not_called()
        self.assertIn("历史检查快照", self.output.getvalue())

    def test_force_revalidates_unchanged_binding(self):
        self.assertTrue(module.activate_provider(self.registry, force=True))
        self.registry.activate.assert_called_once_with("bailian", operator="docker-entrypoint")

    def test_each_binding_component_change_requires_activation(self):
        for field in ("provider_id", "model_id", "adapter_version", "capability_version"):
            with self.subTest(field=field):
                self.registry.reset_mock()
                self.registry.get_active_status.return_value = status(**{field: "old-value"})
                self.assertTrue(module.activate_provider(self.registry))
                self.registry.activate.assert_called_once()

    def test_empty_database_requires_activation(self):
        self.registry.get_active_status.return_value = None
        self.assertTrue(module.activate_provider(self.registry))
        self.registry.activate.assert_called_once()

    def test_registry_failure_is_not_swallowed_by_helper(self):
        self.registry.activate.side_effect = module.EasyFillError("TEST_FAILURE", "hidden")
        with self.assertRaises(module.EasyFillError):
            module.activate_provider(self.registry, force=True)

    def test_cli_failure_is_sanitized_and_engine_disposed(self):
        engine = Mock()
        config = Mock(DATABASE_URL="never-print-this-dsn")
        output = io.StringIO()
        with (
            patch.object(module, "BaseConfig", return_value=config),
            patch.object(module, "create_database_engine", return_value=engine),
            patch.object(module, "create_session_factory"),
            patch.object(module, "ProviderRegistry", return_value=self.registry),
            contextlib.redirect_stderr(output),
        ):
            self.registry.activate.side_effect = RuntimeError("never-print-this-key")
            self.assertEqual(module.main(["--force"]), 1)
        engine.dispose.assert_called_once()
        self.assertNotIn("never-print-this", output.getvalue())

    def test_empty_secret_blocks_database_construction(self):
        config = Mock()
        config.validate_secret_key.side_effect = RuntimeError("hidden")
        with (
            patch.object(module, "BaseConfig", return_value=config),
            patch.object(module, "create_database_engine") as build,
            contextlib.redirect_stderr(io.StringIO()),
        ):
            self.assertEqual(module.main([]), 1)
        build.assert_not_called()

    def test_cli_force_is_forwarded(self):
        engine = Mock()
        with (
            patch.object(module, "BaseConfig"),
            patch.object(module, "create_database_engine", return_value=engine),
            patch.object(module, "create_session_factory"),
            patch.object(module, "ProviderRegistry", return_value=self.registry),
            patch.object(module, "activate_provider") as activate,
        ):
            self.assertEqual(module.main(["--force"]), 0)
        activate.assert_called_once_with(self.registry, force=True)
        engine.dispose.assert_called_once()

    def test_script_imports_no_application(self):
        # 运维重激活不能触发 create_app 的任务恢复写入；检查导入边界而非模拟网络。
        tree = ast.parse(SCRIPT_PATH.read_text())
        imports = [node.module for node in ast.walk(tree) if isinstance(node, ast.ImportFrom)]
        self.assertNotIn("src.app", imports)
        result = subprocess.run(
            [
                sys.executable,
                "-c",
                "import runpy, sys; runpy.run_path(sys.argv[1]); "
                "assert 'src.app' not in sys.modules",
                str(SCRIPT_PATH),
            ],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        self.assertEqual(result.returncode, 0, "独立进程导入部署脚本应不加载 Flask 应用")


if __name__ == "__main__":
    unittest.main()
