"""config 分层单元测试：环境读取、默认值回退、TestConfig 强制临时库与 SECRET_KEY 可检测。"""

import tempfile
from pathlib import Path

import pytest

from src import config
from src.config import BACKEND_ROOT, DEFAULT_DATABASE_PATH


class TestDatabasePath:
    def test_missing_env_uses_default_under_backend_data(self):
        configuration = config.BaseConfig(env={})

        assert configuration.DATABASE_PATH == DEFAULT_DATABASE_PATH
        # 默认路径锚定在 backend/data/ 下，不受启动目录影响
        assert Path(configuration.DATABASE_PATH).parent == BACKEND_ROOT / "data"
        assert configuration.DATABASE_PATH.endswith("easyfill-server.db")

    def test_blank_env_falls_back_to_default(self):
        configuration = config.DevConfig(env={"EASYFILL_DATABASE_PATH": "   "})

        assert configuration.DATABASE_PATH == DEFAULT_DATABASE_PATH

    def test_env_override_wins(self):
        configuration = config.DevConfig(env={"EASYFILL_DATABASE_PATH": "/tmp/custom-easyfill.db"})

        assert configuration.DATABASE_PATH == "/tmp/custom-easyfill.db"

    def test_defaults_bind_os_environ(self, monkeypatch):
        # 未显式注入 env 时必须读取进程环境（生产只认环境变量）
        monkeypatch.setenv("EASYFILL_DATABASE_PATH", "/tmp/from-os-environ.db")
        configuration = config.DevConfig()

        assert configuration.DATABASE_PATH == "/tmp/from-os-environ.db"


class TestLogLevel:
    def test_missing_env_defaults_to_info(self):
        assert config.DevConfig(env={}).LOG_LEVEL == "INFO"

    def test_env_override_is_normalized(self):
        configuration = config.DevConfig(env={"EASYFILL_LOG_LEVEL": " warning "})

        assert configuration.LOG_LEVEL == "WARNING"

    def test_invalid_value_falls_back_to_info(self):
        assert config.DevConfig(env={"EASYFILL_LOG_LEVEL": "BOGUS"}).LOG_LEVEL == "INFO"


class TestSecretKey:
    def test_read_from_env(self):
        configuration = config.BaseConfig(env={"EASYFILL_SECRET_KEY": "unit-test-secret"})

        assert configuration.SECRET_KEY == "unit-test-secret"
        assert configuration.is_secret_key_configured() is True
        # 已配置时校验通过，不抛错
        configuration.validate_secret_key()

    def test_dev_allows_empty_secret_key(self):
        configuration = config.DevConfig(env={})

        assert configuration.is_secret_key_configured() is False
        # 开发配置允许空 SECRET_KEY：本阶段（JWT 未启用）本地可正常启动
        configuration.validate_secret_key()

    def test_test_config_injects_explicit_test_secret_key(self):
        # 步骤 8 fail-fast 联动调整：TestConfig 显式注入测试密钥（覆盖环境值），
        # 保证测试环境不依赖外部 .env 也绝不以空密钥静默通过启动校验
        configuration = config.TestConfig(env={})

        assert configuration.SECRET_KEY == config.TEST_SECRET_KEY
        assert configuration.is_secret_key_configured() is True
        configuration.validate_secret_key()

    def test_test_config_ignores_env_secret(self):
        configuration = config.TestConfig(env={"EASYFILL_SECRET_KEY": "from-env"})

        # 测试配置的密钥固定注入：外部环境值不渗入测试行为（与 DATABASE_PATH 同策略）
        assert configuration.SECRET_KEY == config.TEST_SECRET_KEY

    def test_base_config_detects_empty_secret_key(self):
        configuration = config.BaseConfig(env={})

        with pytest.raises(RuntimeError, match="EASYFILL_SECRET_KEY"):
            configuration.validate_secret_key()

    def test_test_config_passes_when_secret_configured(self):
        configuration = config.TestConfig(env={"EASYFILL_SECRET_KEY": "any-value"})

        configuration.validate_secret_key()


class TestTestConfigForcedTempDatabase:
    def test_ignores_env_database_path(self):
        configuration = config.TestConfig(env={"EASYFILL_DATABASE_PATH": "/definitely/not/used.db"})

        # 强制临时库：即使环境指定路径也不触碰真实数据库
        assert configuration.DATABASE_PATH != "/definitely/not/used.db"
        assert configuration.DATABASE_PATH.startswith(tempfile.gettempdir())
        assert "easyfill-test-" in configuration.DATABASE_PATH
        assert configuration.DATABASE_PATH.endswith(".db")

    def test_each_instance_gets_unique_temp_path(self):
        assert config.TestConfig().DATABASE_PATH != config.TestConfig().DATABASE_PATH

    def test_testing_flag_matrix(self):
        assert config.TestConfig(env={}).TESTING is True
        assert config.DevConfig(env={}).TESTING is False
        assert config.DevConfig(env={}).DEBUG is True
        assert config.BaseConfig(env={}).DEBUG is False
