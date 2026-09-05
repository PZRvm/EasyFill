"""工作流节点模块：骨架 §5 两条分支的节点工厂集合。

每个模块导出 ``build_<node>_node(ctx)`` 工厂，返回 LangGraph 节点函数
（``(State) -> dict`` 增量）。节点工厂以运行上下文（``WorkflowRunContext`` /
``AnalysisRunContext``）为唯一依赖入口（会话/注册表/暂存/执行上下文），使图
可以在每次 run 时按闭包组装（见 graph.py）且节点可独立单测。

节点契约：
- 失败一律抛 ``EasyFillError``（冻结错误码），由 runner 统一转检查点与
  服务层 failed 流转；
- 返回增量只写本节点产出字段；``current_node`` 由 graph.py 的守卫包装器
  统一写入，节点自身不重复登记。

分支构成（阶段 6 步骤 5）：
- 生成分支：verify_task_files → adapt_source_files → generate_output →
  validate_model_output（后者为 Markdown 产物校验）；
- 填表分析分支：共用节点 1/2 工厂，第三跳为 analyze_direct_context（唯一
  模型调用：分析语义载荷 + 独立校验器复核），第四跳复用
  NODE_VALIDATE_MODEL_OUTPUT 节点名但换用分析版校验工厂
  （build_validate_analysis_output_node，与 analyze 节点同文件承载——
  validate_model_output.py 在该步骤文件白名单之外）。
"""
