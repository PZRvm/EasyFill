"""分层配置模块：BaseConfig / DevConfig / TestConfig。

职责与安全规则：
- 只从环境变量读取服务端配置，禁止硬编码任何凭据；
- 环境变量名已冻结（与 backend/.env.example 一致）：
  * EASYFILL_SECRET_KEY     JWT 签发密钥（阶段 4 启用，本阶段仅承载读取位）；
  * EASYFILL_DATABASE_PATH  SQLite 数据库文件路径，留空时默认 backend/data/easyfill-server.db；
  * EASYFILL_LOG_LEVEL      日志级别（DEBUG/INFO/WARNING/ERROR/CRITICAL）。
- SECRET_KEY 未配置时的策略：DevConfig 允许为空（本地无鉴权调试），TestConfig 显式
  注入固定测试密钥，生产语义（BaseConfig）必须可检测——经 is_secret_key_configured()
  与 validate_secret_key() 暴露检测能力；启动期 fail-fast 已在 create_app 接入
  （阶段 3 步骤 8 安全基线）：非开发配置未配置 SECRET_KEY 时应用工厂直接抛 RuntimeError。
"""

import os
import tempfile
from collections.abc import Mapping
from pathlib import Path
from uuid import uuid4

from dotenv import load_dotenv

# backend/ 根目录（本文件位于 backend/src/），用于锚定默认数据库文件位置，避免受启动目录影响
BACKEND_ROOT = Path(__file__).resolve().parent.parent

# 默认 SQLite 数据文件；data/ 目录已被 gitignore，文件不存在时由数据库层负责创建
DEFAULT_DATABASE_PATH = str(BACKEND_ROOT / "data" / "easyfill-server.db")


def _load_dotenv_if_present() -> None:
    """装载 backend/.env（存在时）到进程环境；不覆盖已显式导出的变量。

    显式调用 python-dotenv 而不依赖 Flask CLI 的装载行为：保证 flask CLI、
    测试与 WSGI 任何入口的配置来源一致（.env 与环境变量可同时使用，
    显式导出优先）。
    """
    dotenv_path = BACKEND_ROOT / ".env"
    if dotenv_path.exists():
        load_dotenv(dotenv_path, override=False)


# 合法日志级别白名单：未配置或非法时统一回退 INFO，避免启动期因配置笔误直接崩溃
_VALID_LOG_LEVELS = frozenset({"DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"})

# TestConfig 显式注入的固定测试密钥：仅用于让测试环境通过启动期 fail-fast 校验，
# 不是任何真实凭据，也不得用于开发/生产（步骤 8 安全基线接入）
TEST_SECRET_KEY = "easyfill-test-only-secret-key"


class BaseConfig:
    """基础配置（生产语义）：空 SECRET_KEY 不被允许，必须可检测。"""

    ENV_NAME = "base"
    DEBUG = False
    TESTING = False
    # 未配置 SECRET_KEY 时是否允许继续运行：仅开发环境放宽为 True
    ALLOW_EMPTY_SECRET_KEY = False

    # 冻结的环境变量名（.env.example 与单元测试共同引用，改名即破坏契约）
    SECRET_KEY_ENV = "EASYFILL_SECRET_KEY"
    DATABASE_PATH_ENV = "EASYFILL_DATABASE_PATH"
    LOG_LEVEL_ENV = "EASYFILL_LOG_LEVEL"
    # 阶段 5（波次 1 契约冻结）新增读取位：百炼 API Key（仅服务端，空=未配置，
    # Registry 以 Mock Provider 兜底）与 JWT 有效期（分钟，默认 1440=24h）
    BAILIAN_API_KEY_ENV = "EASYFILL_BAILIAN_API_KEY"
    JWT_TTL_MINUTES_ENV = "EASYFILL_JWT_TTL_MINUTES"
    DEFAULT_JWT_TTL_MINUTES = 1440

    def __init__(self, env: Mapping[str, str] | None = None) -> None:
        # env 形参是测试注入缝：默认绑定 os.environ（生产只认进程环境 + backend/.env）
        if env is None:
            _load_dotenv_if_present()
            source = os.environ
        else:
            source = env
        self.SECRET_KEY = source.get(self.SECRET_KEY_ENV, "").strip()
        self.DATABASE_PATH = self._read_database_path(source)
        self.LOG_LEVEL = self._read_log_level(source)
        # 百炼 Key 原值只存在于内存与 .env，禁止进入日志/响应/数据库明文列
        self.BAILIAN_API_KEY = source.get(self.BAILIAN_API_KEY_ENV, "").strip()
        self.JWT_TTL_MINUTES = self._read_jwt_ttl_minutes(source)

    def _read_jwt_ttl_minutes(self, source: Mapping[str, str]) -> int:
        """读取 JWT 有效期（分钟）：非法或未设置回退默认值，钳制到 [5, 43200]。"""
        raw = source.get(self.JWT_TTL_MINUTES_ENV, "").strip()
        try:
            value = int(raw) if raw else self.DEFAULT_JWT_TTL_MINUTES
        except ValueError:
            value = self.DEFAULT_JWT_TTL_MINUTES
        return max(5, min(43_200, value))

    def _read_database_path(self, source: Mapping[str, str]) -> str:
        """读取数据库路径：环境留空或未设置时回退默认位置；相对路径按启动目录解析。"""
        value = source.get(self.DATABASE_PATH_ENV, "").strip()
        return value or DEFAULT_DATABASE_PATH

    def _read_log_level(self, source: Mapping[str, str]) -> str:
        """读取日志级别：忽略大小写，非法值回退 INFO。"""
        value = source.get(self.LOG_LEVEL_ENV, "").strip().upper()
        return value if value in _VALID_LOG_LEVELS else "INFO"

    def is_secret_key_configured(self) -> bool:
        """SECRET_KEY 是否已配置：阶段 4 JWT 启用前的统一检测入口。"""
        return bool(self.SECRET_KEY)

    def validate_secret_key(self) -> None:
        """校验 SECRET_KEY：非开发配置未配置时显式抛错，保证“可检测、可 fail-fast”。"""
        if not self.SECRET_KEY and not self.ALLOW_EMPTY_SECRET_KEY:
            raise RuntimeError(
                f"环境变量 {self.SECRET_KEY_ENV} 未配置：配置 {self.ENV_NAME} 不允许空 SECRET_KEY，"
                "请复制 backend/.env.example 为 .env 并填写"
            )


class DevConfig(BaseConfig):
    """开发配置：本地无鉴权调试允许空 SECRET_KEY（JWT 阶段 4 启用）。"""

    ENV_NAME = "dev"
    DEBUG = True
    ALLOW_EMPTY_SECRET_KEY = True


class TestConfig(BaseConfig):
    """测试配置：强制使用系统临时目录下的独立 SQLite 文件，绝不读写 backend/data/。"""

    ENV_NAME = "test"
    TESTING = True

    def __init__(self, env: Mapping[str, str] | None = None) -> None:
        super().__init__(env)
        # 刻意忽略环境提供的路径：即使误设 EASYFILL_DATABASE_PATH 也不触碰真实库；
        # 每个实例独立文件名，避免测试之间相互污染
        self.DATABASE_PATH = str(Path(tempfile.gettempdir()) / f"easyfill-test-{uuid4().hex}.db")
        # fail-fast 安全基线（步骤 8）：测试配置显式注入固定测试密钥并覆盖环境值，
        # 保证测试既不依赖外部 .env、也绝不以空密钥静默通过启动校验
        self.SECRET_KEY = TEST_SECRET_KEY
