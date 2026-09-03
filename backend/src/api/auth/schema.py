"""auth 模块请求/响应模型（阶段 5 步骤 3 冻结）。

契约（与 tests/contract/test_auth_routes.py 快照一致）：
- RegisterData / LoginData：请求体只允许 login_name + password 两键
  （extra="forbid"，多键一律 400 拒绝）；
- TokenData：register / login 成功载荷 data = {"token", "expires_at"}，
  token 为 JWT 本体（服务端只在 auth_session 存 token_id 标识，不存本体），
  expires_at 为北京墙钟 ISO 字符串（与 auth_session.expires_at 同源）。

字符集与长度校验在此处收口（router 不再做二次正则）：
- login_name：3—80 字符，仅限字母/数字与 . _ - @（兼容邮箱形登录名），
  大小写敏感（与 user_account.login_name 唯一约束口径一致）；
- password：8—128 字符，允许任意可见字符（含空格），拒绝控制字符，
  防止把不可见字符写入凭据导致的对账困难。
"""

import re

from pydantic import BaseModel, ConfigDict, Field, field_validator

# 登录名字符集：字母/数字 + . _ - @（邮箱形登录名）；空白与其余符号一律拒绝
LOGIN_NAME_PATTERN = re.compile(r"^[A-Za-z0-9._@-]{3,80}$")

# 登录名/密码不合法时的固定对外文案：不回显提交值，不拼接 pydantic 校验细节
# （pydantic 错误信息包含输入原值，凭据绝不能出现在错误响应里）
INVALID_CREDENTIALS_FORMAT_MESSAGE = "请求参数无效：登录名或密码格式不符合要求"


def _reject_control_characters(value: str, field_label: str) -> str:
    """拒绝含控制字符（\\x00-\\x1f、\\x7f）的取值；纯可见字符才允许进入凭据链路。"""
    if any(char < " " or char == "\x7f" for char in value):
        raise ValueError(f"{field_label}包含非法控制字符")
    return value


class RegisterData(BaseModel):
    """POST /api/auth/register 请求体模型。"""

    model_config = ConfigDict(extra="forbid")

    login_name: str = Field(description="登录名（或邮箱形登录名），全局唯一，大小写敏感")
    password: str = Field(description="明文密码，仅存在于请求处理栈内存，绝不开日志/落库")

    @field_validator("login_name")
    @classmethod
    def validate_login_name(cls, value: str) -> str:
        """登录名长度与字符集校验：与 user_account.login_name 列宽（80）对齐。"""
        if not LOGIN_NAME_PATTERN.fullmatch(value):
            raise ValueError("登录名须为 3-80 位字母/数字与 . _ - @ 组合")
        return value

    @field_validator("password")
    @classmethod
    def validate_password(cls, value: str) -> str:
        """密码长度与字符集校验：8—128 位，拒绝控制字符，不做复杂度策略（MVP 口径）。"""
        if not 8 <= len(value) <= 128:
            raise ValueError("密码长度须为 8-128 位")
        return _reject_control_characters(value, "密码")


class LoginData(RegisterData):
    """POST /api/auth/login 请求体模型：字段与校验规则与注册完全一致。"""


class TokenData(BaseModel):
    """register / login 成功载荷模型：data = {token, expires_at}。"""

    model_config = ConfigDict(extra="forbid")

    token: str = Field(description="JWT 访问令牌（HS256，claims 含 sub/token_id/iat/exp）")
    expires_at: str = Field(description="令牌过期时间（北京墙钟 ISO 字符串，无时区后缀）")
