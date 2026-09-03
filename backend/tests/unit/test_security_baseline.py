"""安全基线单元测试（步骤 8）：Secret 边界与交付物忽略规则。

覆盖：
- SECRET_KEY 只从环境读取（进程环境或注入的 env 映射）：空环境下必须是空字符串、
  不存在任何硬编码默认密钥，无关环境变量（如 SECRET_KEY 变体名）不得注入；
- TestConfig 显式注入固定测试密钥，外部环境值不渗入（与 DATABASE_PATH 同策略）；
- backend/.env.example 只含空占位：密钥类变量一律空值，杜绝真实 Secret 进入仓库；
- 交付物清点：git check-ignore 对 backend/data 与 backend/.env 均命中。
"""

import shutil
import subprocess

import pytest

from src import config
from src.config import BACKEND_ROOT

# 仓库根目录（backend/ 的上一级）：git check-ignore 的路径基准；路径含空格由 subprocess 列表参数规避
REPO_ROOT = BACKEND_ROOT.parent


class TestSecretKeyOnlyFromEnvironment:
    def test_empty_env_yields_empty_secret_with_no_hardcoded_default(self):
        # 空 environment 下 SECRET_KEY 必须为空字符串：配置层不存在内置默认密钥，
        # "未配置"只能呈现为空值，配合 create_app 的 fail-fast 显式暴露而非静默兜底
        assert config.BaseConfig(env={}).SECRET_KEY == ""

    def test_unrelated_env_names_do_not_inject_secret(self):
        # 只有冻结的环境变量名 EASYFILL_SECRET_KEY 是合法来源；
        # 常见的变体名/其他密钥类变量不得被误读为 SECRET_KEY
        polluted = {
            "SECRET_KEY": "wrong-name",
            "JWT_SECRET": "wrong-name-2",
            "EASYFILL_API_KEY": "provider-key-not-yet",
        }

        assert config.BaseConfig(env=polluted).SECRET_KEY == ""

    def test_secret_key_binds_os_environ_by_default(self, monkeypatch):
        # 未显式注入 env 时必须绑定进程环境：生产只认环境变量（.env 由外部装载）
        monkeypatch.setenv("EASYFILL_SECRET_KEY", "from-process-env")

        assert config.BaseConfig().SECRET_KEY == "from-process-env"

    def test_test_config_injects_fixed_test_secret_overriding_env(self):
        # TestConfig 的密钥固定注入（TEST_SECRET_KEY）：测试不依赖外部 .env，
        # 也不让宿主机环境值渗入测试行为
        from_env = config.TestConfig(env={"EASYFILL_SECRET_KEY": "host-machine-secret"})

        assert from_env.SECRET_KEY == config.TEST_SECRET_KEY
        assert config.TestConfig(env={}).SECRET_KEY == config.TEST_SECRET_KEY


def _parse_env_example() -> dict[str, str]:
    """解析 backend/.env.example 的赋值行（忽略注释与空行）；文件缺失直接让用例失败。"""
    env_example = BACKEND_ROOT / ".env.example"
    assert env_example.is_file(), "backend/.env.example 必须存在（唯一入库的环境样例）"
    values: dict[str, str] = {}
    for raw_line in env_example.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        values[key.strip()] = value.strip()
    return values


class TestEnvExampleOnlyEmptyPlaceholders:
    def test_secret_key_entry_exists_with_empty_placeholder(self):
        values = _parse_env_example()

        # 密钥样例必须存在且为空占位：填写任何真实值都视为泄漏风险
        assert values.get(config.BaseConfig.SECRET_KEY_ENV) == ""

    def test_secret_like_entries_are_all_empty(self):
        values = _parse_env_example()

        # 密钥/凭据类变量（名称含 SECRET/KEY/TOKEN）一律空占位
        for key, value in values.items():
            if any(token in key.upper() for token in ("SECRET", "KEY", "TOKEN")):
                assert value == "", f".env.example 中 {key} 必须为空占位，实际为 {value!r}"

    def test_no_realistic_secret_value_prefixed(self):
        values = _parse_env_example()

        # 兜底扫描：任何变量值都不得形似真实凭据（常见 Provider/API 密钥前缀）
        for key, value in values.items():
            assert not value.startswith(("sk-", "ghp_", "AKIA")), (
                f".env.example 中 {key} 疑似包含真实凭据前缀"
            )


class TestGitIgnoreDeliverables:
    @pytest.mark.skipif(shutil.which("git") is None, reason="环境中无 git，无法验证忽略规则")
    def test_data_dir_and_env_file_are_ignored(self):
        # 步骤 8 交付物清点：运行时数据目录与本地环境文件必须被 git 忽略
        # （backend/.gitignore 的 data/ 与 .env 规则，check-ignore 语义级验证）。
        # data 以尾斜杠按"目录"语义验证：目录型规则（data/）对不存在的裸路径
        # 不匹配（波次 5 检查点曾因开发机上 data/ 目录被清而误报），尾斜杠
        # 使判定不依赖运行时目录是否恰好存在。
        completed = subprocess.run(
            ["git", "check-ignore", "backend/data/", "backend/.env"],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            check=False,
        )

        assert completed.returncode == 0, f"git check-ignore 执行失败: {completed.stderr}"
        ignored = {line.strip() for line in completed.stdout.splitlines() if line.strip()}
        # 两个路径必须全部命中忽略规则（check-ignore 只输出被忽略的路径）
        assert ignored == {"backend/data/", "backend/.env"}
