"""agent.workflows 包聚合出口：Direct-Context 生成工作流（阶段 5 步骤 8）。

对外只暴露两个入口（router 经 ``app.config["TASKS_GENERATION_RUNNER"]``
注入消费；测试经同缝替换 Provider 集合）：
- ``LangGraphGenerationRunner``：GenerationRunner 协议的 LangGraph 实现；
- ``build_langgraph_generation_runner``：应用工厂的执行器构造入口。
"""

from src.agent.workflows.graph import (
    LangGraphGenerationRunner,
    build_langgraph_generation_runner,
)

__all__ = [
    "LangGraphGenerationRunner",
    "build_langgraph_generation_runner",
]
