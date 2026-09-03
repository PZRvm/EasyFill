"""生成工作流节点模块：骨架 §5 生成分支五节点的工厂集合。

每个模块导出 ``build_<node>_node(ctx)`` 工厂，返回 LangGraph 节点函数
（``(GenerationState) -> dict`` 增量）。节点工厂以 ``WorkflowRunContext``
为唯一依赖入口（会话/注册表/暂存/执行上下文），使图可以在每次 run 时按
闭包组装（见 graph.py）且节点可独立单测。

节点契约：
- 失败一律抛 ``EasyFillError``（冻结错误码），由 runner 统一转检查点与
  服务层 failed 流转；
- 返回增量只写本节点产出字段；``current_node`` 由 graph.py 的守卫包装器
  统一写入，节点自身不重复登记。
"""
