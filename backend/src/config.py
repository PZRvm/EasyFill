"""分层配置模块：BaseConfig / DevConfig / TestConfig。

职责与安全规则：
- 只从环境变量读取服务端配置，禁止硬编码任何凭据；
- 环境变量名已冻结（与 backend/.env.example 一致）：
  * EASYFILL_SECRET_KEY     JWT 签发密钥（阶段 4 启用，本阶段仅承载读取位）；
  * EASYFILL_DATABASE_URL   MySQL 数据源 DSN（mysql+pymysql://...，唯一连接来源，
    Base/Dev 缺失即 fail-fast，不再有默认本地文件库——2026-09-04 引擎切换裁决）；
  * EASYFILL_LOG_LEVEL      日志级别（DEBUG/INFO/WARNING/ERROR/CRITICAL）。
- SECRET_KEY 未配置时的策略：DevConfig 允许为空（本地无鉴权调试），TestConfig 显式
  注入固定测试密钥，生产语义（BaseConfig）必须可检测——经 is_secret_key_configured()
  与 validate_secret_key() 暴露检测能力；启动期 fail-fast 已在 create_app 接入
  （阶段 3 步骤 8 安全基线）：非开发配置未配置 SECRET_KEY 时应用工厂直接抛 RuntimeError。
- DATABASE_URL 与 SECRET_KEY 同一套 fail-fast 风格（可检测、错误信息附 .env 配置指引）；
  区别在于 Base 与 Dev 均不允许缺失——数据库连接没有任何"本地默认回退"。
"""

import os
from collections.abc import Mapping
from pathlib import Path

from dotenv import load_dotenv

# backend/ 根目录（本文件位于 backend/src/），用于锚定 .env 位置，避免受启动目录影响
BACKEND_ROOT = Path(__file__).resolve().parent.parent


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

# 合法 DSN 的驱动前缀：服务端引擎固定 MySQL + PyMySQL（2026-09-04 裁决），
# 其他 scheme（含 sqlite）一律视为配置错误，不做静默兼容
_MYSQL_DSN_PREFIX = "mysql+pymysql://"

# TestConfig 显式注入的固定测试 DSN：指向专用测试库 easyfill_test（utf8mb4）。
# 测试基建波次会把 TestConfig 的 DATABASE_URL 改为每用例独立 schema，此处先给
# 可用的形状保证本波次 fail-fast 校验可过；凭据为本地测试占位，不是真实生产凭据。
TEST_DATABASE_URL = "mysql+pymysql://easyfill:easyfill@127.0.0.1:3306/easyfill_test?charset=utf8mb4"


class BaseConfig:
    """基础配置（生产语义）：空 SECRET_KEY 不被允许，必须可检测。"""

    ENV_NAME = "base"
    DEBUG = False
    TESTING = False
    # 未配置 SECRET_KEY 时是否允许继续运行：仅开发环境放宽为 True
    ALLOW_EMPTY_SECRET_KEY = False

    # 冻结的环境变量名（.env.example 与单元测试共同引用，改名即破坏契约）
    SECRET_KEY_ENV = "EASYFILL_SECRET_KEY"
    DATABASE_URL_ENV = "EASYFILL_DATABASE_URL"
    LOG_LEVEL_ENV = "EASYFILL_LOG_LEVEL"
    # 阶段 5（波次 1 契约冻结）新增读取位：百炼 API Key（仅服务端，空=未配置，
    # Registry 以 Mock Provider 兜底）与 JWT 有效期（分钟，默认 1440=24h）
    BAILIAN_API_KEY_ENV = "EASYFILL_BAILIAN_API_KEY"
    # 百炼模型 ID【2026-09 多模态扩展】：qwen3.6/3.7/3.8 系列为原生多模态
    # （官方视觉文档示例直接以 image_url 传图），换模型只改此环境变量。
    BAILIAN_MODEL_ID_ENV = "EASYFILL_BAILIAN_MODEL_ID"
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
        self.DATABASE_URL = self._read_database_url(source)
        self.LOG_LEVEL = self._read_log_level(source)
        # 百炼 Key 原值只存在于内存与 .env，禁止进入日志/响应/数据库明文列
        self.BAILIAN_API_KEY = source.get(self.BAILIAN_API_KEY_ENV, "").strip()
        # 空串 = 使用适配器内置默认模型（qwen-plus 文本模型）
        self.BAILIAN_MODEL_ID = source.get(self.BAILIAN_MODEL_ID_ENV, "").strip()
        self.JWT_TTL_MINUTES = self._read_jwt_ttl_minutes(source)

    def _read_jwt_ttl_minutes(self, source: Mapping[str, str]) -> int:
        """读取 JWT 有效期（分钟）：非法或未设置回退默认值，钳制到 [5, 43200]。"""
        raw = source.get(self.JWT_TTL_MINUTES_ENV, "").strip()
        try:
            value = int(raw) if raw else self.DEFAULT_JWT_TTL_MINUTES
        except ValueError:
            value = self.DEFAULT_JWT_TTL_MINUTES
        return max(5, min(43_200, value))

    def _read_database_url(self, source: Mapping[str, str]) -> str:
        """读取数据库 DSN：strip 后原样返回（可为空串，由 validate 阶段统一 fail-fast）。

        只做读取不做形状校验：保持与 SECRET_KEY 相同的"读取/校验分离"模式，
        让单元测试可以构造缺失/非法 DSN 的配置对象再断言校验行为。
        """
        return source.get(self.DATABASE_URL_ENV, "").strip()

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

    def is_database_url_configured(self) -> bool:
        """DATABASE_URL 是否已配置且形状合法（mysql+pymysql:// 前缀）。"""
        return self.DATABASE_URL.startswith(_MYSQL_DSN_PREFIX)

    def validate_database_url(self) -> None:
        """校验 DATABASE_URL：缺失或非 MySQL DSN 形状即抛错（Base/Dev 一致，无回退）。

        诚实性原则：DSN 未配置不允许静默回落任何本地文件库；错误信息附 .env
        配置指引，且不回显 DSN 原值（避免把带密码段的值带入日志/异常链）。
        """
        if not self.DATABASE_URL:
            raise RuntimeError(
                f"环境变量 {self.DATABASE_URL_ENV} 未配置：服务端数据库 DSN 是唯一连接来源"
                "（无本地文件库回退），请复制 backend/.env.example 为 .env 并填写"
            )
        if not self.is_database_url_configured():
            raise RuntimeError(
                f"环境变量 {self.DATABASE_URL_ENV} 形状非法：必须以 {_MYSQL_DSN_PREFIX} 开头，"
                "请按 backend/.env.example 的占位形状配置"
            )


class DevConfig(BaseConfig):
    """开发配置：本地无鉴权调试允许空 SECRET_KEY（JWT 阶段 4 启用）。"""

    ENV_NAME = "dev"
    DEBUG = True
    ALLOW_EMPTY_SECRET_KEY = True


class TestConfig(BaseConfig):
    """测试配置：显式注入固定测试密钥与测试 DSN，绝不依赖宿主机环境与真实开发库。"""

    ENV_NAME = "test"
    TESTING = True

    def __init__(self, env: Mapping[str, str] | None = None) -> None:
        super().__init__(env)
        # 刻意忽略环境提供的 DSN：即使误设 EASYFILL_DATABASE_URL 也不触碰真实库；
        # 测试基建波次会把该值改为每用例独立 schema 注入，此处先给固定可用形状
        self.DATABASE_URL = TEST_DATABASE_URL
        # fail-fast 安全基线（步骤 8）：测试配置显式注入固定测试密钥并覆盖环境值，
        # 保证测试既不依赖外部 .env、也绝不以空密钥静默通过启动校验
        self.SECRET_KEY = TEST_SECRET_KEY
        # 测试隔离（MySQL 迁移批次补）：百炼 Key 同样不读环境/.env——开发者在本机
        # .env 填入真实 Key 时，"无 Key 拒绝激活"等用例不得被污染；需要 Key 的
        # 测试一律显式注入（如 ApiKeyMaterial("easyfill-test-only-key")）
        self.BAILIAN_API_KEY = ""
