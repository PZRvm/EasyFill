"""provider 模块业务编排占位。

阶段 4 将在此接入 Provider Registry（当前/上一个可用配置、激活流程与探针编排）；
本阶段如实返回整体"未配置"骨架，不读取任何环境凭据、不访问 provider_config 表、
不发起任何网络请求（占位模块"空"的如实呈现原则，见阶段 3 计划 §2.3）。
"""

# 占位固定值：与 spec §4.12 取值域对齐，契约测试直接断言这些值
UNCONFIGURED_PROVIDER_ID = "unconfigured"
UNKNOWN_HEALTH = "unknown"
UNKNOWN_AUTH_STATUS = "unknown"
UNCONFIGURED_DISPLAY_NAME = "未配置"


def get_provider_status_placeholder() -> dict[str, str]:
    """返回 ProviderDescriptor 最小子集的"未配置"载荷。"""
    return {
        "providerId": UNCONFIGURED_PROVIDER_ID,
        "displayName": UNCONFIGURED_DISPLAY_NAME,
        "health": UNKNOWN_HEALTH,
        "authStatus": UNKNOWN_AUTH_STATUS,
    }
