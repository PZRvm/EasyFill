"""tasks 模块：任务、来源文件与生成链路的 API 聚合包。

阶段 5 步骤 4 已交付 router（六端点，全部挂 require_auth）与
service/task_service（状态机/文件暂存/生成执行器协议）；schema 子包含
task_io/generation/budget。应用工厂与本包的固定导入口径：
``from src.api.tasks import tasks_blueprint``。
"""

from src.api.tasks.router import tasks_blueprint

__all__ = ["tasks_blueprint"]
