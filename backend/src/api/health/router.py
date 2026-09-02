"""health 模块路由层：GET /api/health 健康检查端点。

分层约束：router 只做路由与载荷校验并调用本模块 service，不直接触碰数据库；
数据库路径取应用配置（TestConfig 强制临时库、开发默认 backend/data/easyfill-server.db），
由 service 经 persistence 层会话探测。端点无鉴权（启动自检与探活用途，
鉴权头自阶段 4 才对业务接口生效），契约与示例见 docs/api/health.md。
"""

from flask import Blueprint, current_app, g, jsonify

from src.api.health.schema import HealthData
from src.api.health.service import check_health
from src.schemas.responses import build_success_envelope

health_blueprint = Blueprint("health", __name__)


@health_blueprint.get("/api/health")
def get_health():
    """健康检查：执行依赖探针，成功输出统一信封；失败由 service 抛 503 业务异常。"""
    data = check_health(database_path=current_app.config.get("DATABASE_PATH"))
    # 用响应模型复验载荷形状与取值域，保证信封 data 字段稳定可测
    HealthData.model_validate(data)
    return jsonify(build_success_envelope(data, g.request_id)), 200
