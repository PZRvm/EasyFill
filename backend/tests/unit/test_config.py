"""config 分层单元测试：环境读取、DSN fail-fast、TestConfig 固定注入与 SECRET_KEY 可检测。"""

import pytest

from src import config

# 合法 DSN 形状样例（占位凭据，非任何真实值）
_VALID_DSN = "mysql+pymysql://user:pass@127.0.0.1:3306/easyfill?charset=utf8mb4"


class TestDatabaseUrl:
    def test_missing_env_reads_empty_and_validate_fails(self):
        # 缺失 DSN 不再回退默认文件路径：读取为空串，校验阶段显式 fail-fast
        configuration = config.BaseConfig(env={})

        assert configuration.DATABASE_URL == ""
        assert configuration.is_database_url_configured() is False
        with pytest.raises(RuntimeError, match="EASYFILL_DATABASE_URL"):
            configuration.validate_database_url()

    def test_dev_missing_dsn_also_fails_fast(self):
        # Base/Dev 一致：数据库连接没有任何本地默认回退（MySQL 迁移裁决）
        configuration = config.DevConfig(env={})

        with pytest.raises(RuntimeError, match="EASYFILL_DATABASE_URL"):
            configuration.validate_database_url()

    def test_blank_env_is_treated_as_missing(self):
        configuration = config.DevConfig(env={"EASYFILL_DATABASE_URL": "   "})

        assert configuration.DATABASE_URL == ""
        with pytest.raises(RuntimeError, match="EASYFILL_DATABASE_URL"):
            configuration.validate_database_url()

    def test_env_override_wins_and_validate_passes(self):
        configuration = config.DevConfig(env={"EASYFILL_DATABASE_URL": _VALID_DSN})

        assert configuration.DATABASE_URL == _VALID_DSN
        assert configuration.is_database_url_configured() is True
        # 已配置且形状合法时校验通过，不抛错
        configuration.validate_database_url()

    def test_non_mysql_scheme_is_rejected(self):
        # 非 mysql+pymysql:// 前缀（含 SQLite 残留值）一律拒绝，不做静默兼容
        for invalid in ("sqlite:///tmp/easyfill.db", "mysql://user:pass@host/db", "not-a-url"):
            configuration = config.DevConfig(env={"EASYFILL_DATABASE_URL": invalid})

            with pytest.raises(RuntimeError, match="EASYFILL_DATABASE_URL"):
                configuration.validate_database_url()

    def test_error_message_carries_env_guidance(self):
        # 错误信息必须附 .env 配置指引，且不回显 DSN 原值（可能含密码段）
        configuration = config.BaseConfig(env={"EASYFILL_DATABASE_URL": "sqlite:///secret.db"})

        with pytest.raises(RuntimeError, match=r"\.env\.example"):
            configuration.validate_database_url()

    def test_defaults_bind_os_environ(self, monkeypatch):
        # 未显式注入 env 时必须读取进程环境（生产只认环境变量；monkeypatch
        # 显式导出优先于 .env 装载，load_dotenv override=False 不覆盖）
        monkeypatch.setenv("EASYFILL_DATABASE_URL", _VALID_DSN)
        configuration = config.DevConfig()

        assert configuration.DATABASE_URL == _VALID_DSN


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

        # 测试配置的密钥固定注入：外部环境值不渗入测试行为（与 DATABASE_URL 同策略）
        assert configuration.SECRET_KEY == config.TEST_SECRET_KEY

    def test_base_config_detects_empty_secret_key(self):
        configuration = config.BaseConfig(env={})

        with pytest.raises(RuntimeError, match="EASYFILL_SECRET_KEY"):
            configuration.validate_secret_key()

    def test_test_config_passes_when_secret_configured(self):
        configuration = config.TestConfig(env={"EASYFILL_SECRET_KEY": "any-value"})

        configuration.validate_secret_key()


class TestTestConfigForcedTestDsn:
    def test_ignores_env_database_url(self):
        # 固定测试 DSN：即使环境/宿主机误设值也不触碰真实库（与 SECRET_KEY 同策略）
        configuration = config.TestConfig(env={"EASYFILL_DATABASE_URL": "mysql+pymysql://a:b@h/p"})

        assert configuration.DATABASE_URL == config.TEST_DATABASE_URL
        assert "easyfill_test" in configuration.DATABASE_URL

    def test_validate_passes_with_fixed_dsn(self):
        # 注入的固定 DSN 形状合法，启动期 fail-fast 校验必须可过
        config.TestConfig(env={}).validate_database_url()


class TestConfigFlags:
    def test_testing_flag_matrix(self):
        assert config.TestConfig(env={}).TESTING is True
        assert config.DevConfig(env={}).TESTING is False
        assert config.DevConfig(env={}).DEBUG is True
        assert config.BaseConfig(env={}).DEBUG is False
