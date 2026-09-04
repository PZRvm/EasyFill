"""`flask provider` CLI 命令组：Registry 真实状态的纯文本展示。

阶段 5 步骤 7 真实化（保持既有输出骨架兼容——契约测试断言的常量与
"未配置"分支输出逐字保留，超集内容仅在存在真实激活配置时增量输出）：

- `flask provider list`：读取 provider_config 激活行；无激活配置时输出
  阶段 3 冻结的空注册表骨架，有激活配置时输出表头 + 每行
  ``PROVIDER_ID  DISPLAY_NAME  HEALTH``；
- `flask provider status`：读取 Registry 激活状态；未配置时保持既有
  "整体状态：未配置"骨架，激活时输出真实四元组与健康/认证状态。

占位红线延续：输出为纯文本，不含任何凭据类字样（api_key/secret/token）、
不打印 Secret 引用名与配置正文。
"""

import click
from flask import current_app
from flask.cli import with_appcontext

from src.api.provider.service import load_active_status, load_active_summaries

# 固定骨架文案：契约测试直接断言这些常量出现在命令输出中，防止语义漂移
# （未配置分支的输出与阶段 3 占位实现逐字一致）
REGISTRY_PLACEHOLDER_NOTE = "阶段 4 落地 Provider Registry"
REGISTRY_TABLE_HEADER = "PROVIDER_ID  DISPLAY_NAME  HEALTH"
REGISTRY_EMPTY_ROW = "（空）当前没有已注册 Provider"
STATUS_OVERALL_UNCONFIGURED = "整体状态：未配置"
STATUS_UNCONFIGURED_DETAIL = "providerId=unconfigured health=unknown authStatus=unknown"

# click.Group 名固定为 provider，注册进 app.cli 后即 `flask provider <子命令>`
provider_cli = click.Group(
    "provider",
    help="Provider 管理命令组：list/status 读取 Registry 真实状态",
)


def _database_url() -> str | None:
    """从应用配置读取数据库 DSN（TestConfig 强制测试 DSN 等语义的唯一事实来源）。"""
    try:
        return current_app.config.get("DATABASE_URL")
    except RuntimeError:  # 无应用上下文（防御式兜底）：交由 service 层 fail-fast 报错
        return None


# 注意：provider_cli 是经 add_command 注册的普通 click.Group，其子命令不会像
# app.cli.command 那样自动获得应用上下文，必须显式包 with_appcontext——否则
# current_app 不可用，数据库 DSN 缺失会由 service 层显式抛错
@provider_cli.command("list", help="列出当前激活的 Provider 配置")
@with_appcontext
def provider_list() -> None:
    """列出激活配置行；无激活配置时输出既有空注册表骨架（契约兼容）。"""
    click.echo(REGISTRY_TABLE_HEADER)
    summaries = load_active_summaries(_database_url())
    if not summaries:
        click.echo(f"Provider Registry（占位）：{REGISTRY_PLACEHOLDER_NOTE}")
        click.echo(REGISTRY_EMPTY_ROW)
        return
    for summary in summaries:
        # 行内只含标识/展示名/健康状态，不含凭据与配置正文
        click.echo(f"{summary.provider_id}  {summary.display_name}  {summary.health}")


@provider_cli.command("status", help="输出当前激活 Provider 的整体状态")
@with_appcontext
def provider_status() -> None:
    """输出激活 Provider 状态；未配置时保持既有"未配置"骨架（契约兼容）。"""
    active = load_active_status(_database_url())
    if active is None:
        click.echo(f"Provider Status（占位）：{STATUS_OVERALL_UNCONFIGURED}")
        click.echo(STATUS_UNCONFIGURED_DETAIL)
        click.echo(REGISTRY_PLACEHOLDER_NOTE)
        return
    click.echo("Provider Status：当前激活 Provider")
    click.echo(
        f"providerId={active.provider_id} health={active.health} authStatus={active.auth_status}"
    )
    click.echo(
        f"modelId={active.model_id} adapterVersion={active.adapter_version} "
        f"capabilityVersion={active.capability_version}"
    )
