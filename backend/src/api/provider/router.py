"""provider 模块路由层：GET /api/provider/status。

分层约束：router 只做路由与 DTO 校验并调用本模块 service；载荷为 spec §4.12
ProviderDescriptor 的脱敏子集——无激活配置时保持阶段 3 冻结的最小四字段
骨架（unconfigured/unknown），有激活配置时增量输出版本/模型/能力子集，
经 ProviderStatusData 校验后走统一信封输出。
"""

from flask import Blueprint, current_app, g, jsonify

from src.api.provider.schema import ProviderStatusData
from src.api.provider.service import get_provider_status
from src.schemas.responses import build_success_envelope

provider_blueprint = Blueprint("provider", __name__)


@provider_blueprint.get("/api/provider/status")
def get_provider_status_route():
    """Provider 状态：读 Registry 真实状态（经模块 service），统一信封输出。

    数据库 DSN 以应用配置为唯一事实来源（TestConfig 强制测试 DSN 等语义）；
    激活配置行的 provider_id 决定载荷走骨架还是真实子集，见 service。
    """
    data = get_provider_status(current_app.config.get("DATABASE_URL"))
    # 用脱敏子集模型校验载荷形状（含取值域），保证信封 data 字段稳定可测
    ProviderStatusData.model_validate(data)
    return jsonify(build_success_envelope(data, g.request_id)), 200
