# 阶段 4：目标 Excel 理解与 LangGraph Agent

## 1. 阶段目标

让用户上传一张目标 `.xlsx`，生成 Form Schema，并通过后端智能体得到带证据和状态的字段决策。

## 2. 功能范围

- 目标 Excel 的 Sheet、Cell、Merge、标签、待填位置、已有值和两级表头识别。
- Form Schema：字段、位置、类型、必填、长度和格式。
- Flask 注册、登录、退出、JWT 和所有权检查。
- LangGraph 分析、字段理解、检索、证据匹配、评估和条件路由。
- 百炼 Provider、Mock Provider 和结构化输出校验。
- Provider Registry、能力声明、激活检查、任务版本记录和 School Provider 接口占位。
- Confirmed、Inferred、Missing 和 Conflict。
- 只发送当前任务相关 Fact/DocumentUnit。

## 3. 开发顺序

1. 完成本地 Form Schema 生成。
2. 实现 Flask 鉴权和任务 API。
3. 建立 Provider 抽象与 Mock。
4. 建立 LangGraph State 和节点。
5. 接入百炼并校验结构化输出。
6. 联调任务进度和风险字段页面。

## 4. 明确不做

- 多张目标表、目标 DOCX、任意复杂 Excel 百分之百识别。
- 高级证据适用性推理和自动最小资料补全规划。

## 5. 验收

- 非 `.xlsx` 或第二张目标表被拒绝。
- 每个候选值都有 Evidence。
- 冲突返回全部候选，缺失进入中断，推断必须审核。
- 用户处理后可恢复原 LangGraph State。
- 未登录、越权、过期 Token 和非法模型输出均被拦截。
- Mock 与百炼可通过服务端配置切换，失败激活可回滚，业务节点不包含厂商专有调用。
