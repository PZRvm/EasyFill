"""百炼 API Key 鉴权材料：仅内存持有 + secret_ref 引用，绝不落日志。

安全规则（骨架 §9 / 阶段 5 数据原则）：
- Key 原值只来自服务端安全配置（``EASYFILL_BAILIAN_API_KEY`` 环境变量 / .env），
  本对象只在内存持有；``provider_config.secret_ref`` 只存引用名，不存值；
- repr/str 一律脱敏（只暴露 configured 布尔与引用名），防止意外进入日志、
  异常栈或测试断言文本；
- ``authorization_header`` 是唯一取出凭据值的出口，仅供 HTTP 客户端组装请求头。
"""

from src.config import BaseConfig

# 百炼 Key 的服务端引用名：provider_config.secret_ref 与审计只允许出现该引用名
BAILIAN_API_KEY_REF = BaseConfig.BAILIAN_API_KEY_ENV


class ApiKeyMaterial:
    """API Key 内存持有对象（百炼 api_key 鉴权模式的唯一凭据载体）。"""

    __slots__ = ("_api_key", "_secret_ref")

    def __init__(self, api_key: str, secret_ref: str = BAILIAN_API_KEY_REF) -> None:
        """持有 Key 原值与引用名；空串视为未配置。"""
        self._api_key = (api_key or "").strip()
        self._secret_ref = secret_ref

    @classmethod
    def from_config(cls, config: BaseConfig) -> "ApiKeyMaterial":
        """从分层配置构造：Key 原值仅从 config.BAILIAN_API_KEY 读取。"""
        return cls(getattr(config, "BAILIAN_API_KEY", ""))

    @property
    def configured(self) -> bool:
        """Key 是否已配置（空串 = 未配置，Registry 据此判定 config_valid）。"""
        return bool(self._api_key)

    @property
    def secret_ref(self) -> str:
        """服务端引用名（环境变量名）；不是 Key 值，可安全出现在配置表与审计中。"""
        return self._secret_ref

    def authorization_header(self) -> dict[str, str]:
        """组装 OpenAI 兼容端点的 Authorization 请求头（唯一取值出口）。"""
        return {"Authorization": f"Bearer {self._api_key}"}

    def __repr__(self) -> str:  # 安全规则：repr 脱敏，Key 原值永不出现
        return f"ApiKeyMaterial(configured={self.configured}, ref={self._secret_ref})"

    def __str__(self) -> str:  # 与 repr 同口径：日志/异常文本零泄露
        return repr(self)
