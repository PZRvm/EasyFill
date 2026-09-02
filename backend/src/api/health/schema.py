"""health 模块响应模型：健康检查成功载荷（阶段 3 步骤 5 冻结）。

契约（与 docs/api/health.md、tests/contract/test_health.py 快照一致）：
- 成功：data = {"status": "ok", "checks": {"database": "ok"}}；
- 失败：HTTP 503 + 统一错误信封（HEALTH_CHECK_FAILED），data 为 null——
  失败形状不走本模型，由 errors.py / app.py 错误处理器承载。
checks 当前只有 database 一项；阶段 4 起 Provider 探针等新检查项在此扩展
字段，字段冻结前一律不输出（extra="forbid" 防止意外透出多余键）。
"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class HealthChecks(BaseModel):
    """各依赖项的健康子检查结果；当前仅数据库一项。"""

    model_config = ConfigDict(extra="forbid")

    database: Literal["ok"] = Field(
        description="数据库连通探针结果；任一检查失败时整体走 503 错误信封，不出现部分失败载荷"
    )


class HealthData(BaseModel):
    """GET /api/health 成功载荷模型。"""

    model_config = ConfigDict(extra="forbid")

    status: Literal["ok"] = Field(
        description="整体健康状态；任一检查失败即整体 503，不降级输出部分结果"
    )
    checks: HealthChecks = Field(description="各依赖项检查结果的键值集合")
