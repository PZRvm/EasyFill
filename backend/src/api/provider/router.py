"""provider 模块路由层：GET /api/provider/status 占位端点。

分层约束：router 只做路由与 DTO 校验并调用本模块 service；
返回体为 spec §4.12 ProviderDescriptor 最小子集的"未配置"骨架
（providerId=unconfigured / health=unknown），经统一信封输出；
真实 Provider Registry 与探针编排由阶段 4 落地。
"""

from flask import Blueprint, g, jsonify

from src.api.provider.schema import ProviderStatusData
from src.api.provider.service import get_provider_status_placeholder
from src.schemas.responses import build_success_envelope

provider_blueprint = Blueprint("provider", __name__)


@provider_blueprint.get("/api/provider/status")
def get_provider_status():
    """Provider 状态占位：统一信封 + unconfigured 标记，不读任何真实配置。"""
    data = get_provider_status_placeholder()
    # 用最小子集模型校验载荷形状（含取值域），保证信封 data 字段稳定可测
    ProviderStatusData.model_validate(data)
    return jsonify(build_success_envelope(data, g.request_id)), 200
