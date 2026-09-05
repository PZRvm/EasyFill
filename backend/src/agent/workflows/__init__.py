"""agent.workflows 包聚合出口：Direct-Context 生成与填表分析工作流。

对外入口（router 经应用配置注入消费；测试经同缝替换 Provider 集合）：
- ``LangGraphGenerationRunner`` / ``build_langgraph_generation_runner``：
  GenerationRunner 协议的 LangGraph 实现（生成分支，阶段 5 步骤 8）；
- ``LangGraphAnalysisRunner`` / ``build_langgraph_analysis_runner``：
  AnalysisRunner 协议的 LangGraph 实现（填表分支，阶段 6 步骤 5/8——
  verify → adapt → analyze_direct_context → validate 四节点）。
"""

from src.agent.workflows.graph import (
    LangGraphAnalysisRunner,
    LangGraphGenerationRunner,
    build_langgraph_analysis_runner,
    build_langgraph_generation_runner,
)

__all__ = [
    "LangGraphAnalysisRunner",
    "LangGraphGenerationRunner",
    "build_langgraph_analysis_runner",
    "build_langgraph_generation_runner",
]
