"""`flask provider` CLI 占位命令组：注册表骨架的纯文本展示。

契约（阶段 3 步骤 7 冻结）：
- `flask provider list`：输出空注册表骨架（表头 + "阶段 4 落地 Provider Registry"）；
- `flask provider status`：输出整体"未配置"状态。

占位红线：两条命令均为纯文本输出，不读取任何环境凭据、不访问数据库、
不发起网络请求，也不伪造业务结果；真实 Provider Registry 由阶段 4 落地
（见阶段 3 计划 §2.3"占位模块的空如实呈现"原则）。
"""

import click

# 固定骨架文案：契约测试直接断言这些常量出现在命令输出中，防止占位语义漂移
REGISTRY_PLACEHOLDER_NOTE = "阶段 4 落地 Provider Registry"
REGISTRY_TABLE_HEADER = "PROVIDER_ID  DISPLAY_NAME  HEALTH"
REGISTRY_EMPTY_ROW = "（空）当前没有已注册 Provider"
STATUS_OVERALL_UNCONFIGURED = "整体状态：未配置"
STATUS_UNCONFIGURED_DETAIL = "providerId=unconfigured health=unknown authStatus=unknown"

# click.Group 名固定为 provider，注册进 app.cli 后即 `flask provider <子命令>`
provider_cli = click.Group(
    "provider",
    help="Provider 占位命令组：仅输出注册表骨架（真实实现阶段 4 落地）",
)


@provider_cli.command("list", help="列出已注册 Provider（占位：空注册表骨架）")
def provider_list() -> None:
    """输出空注册表骨架：表头 + 占位说明 + 空行标记。"""
    click.echo(f"Provider Registry（占位）：{REGISTRY_PLACEHOLDER_NOTE}")
    click.echo(REGISTRY_TABLE_HEADER)
    click.echo(REGISTRY_EMPTY_ROW)


@provider_cli.command("status", help="输出 Provider 整体状态（占位：未配置）")
def provider_status() -> None:
    """输出整体"未配置"状态：占位期没有任何已配置 Provider 可供探测。"""
    click.echo(f"Provider Status（占位）：{STATUS_OVERALL_UNCONFIGURED}")
    click.echo(STATUS_UNCONFIGURED_DETAIL)
    click.echo(REGISTRY_PLACEHOLDER_NOTE)
