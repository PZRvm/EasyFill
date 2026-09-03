"""auth 模块包出口：蓝图与鉴权守卫供应用工厂及后续业务模块复用。

阶段 4 任务模块的固定导入口径：
``from src.api.auth import require_auth``（装饰器注入 g.user_id / g.token_id）、
``from src.api.auth import auth_blueprint``（应用工厂注册）。
"""

from src.api.auth.router import auth_blueprint, require_auth

__all__ = ["auth_blueprint", "require_auth"]
