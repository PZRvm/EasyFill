# 阶段 4：直接上下文分析与 Provider

## 1. 阶段目标

通过 Flask 和 Provider 将目标表、Form Schema 与全部来源文件整批提交到同一模型上下文，得到结构化、可追溯、可审核的字段决策。

## 2. 功能范围

- Flask 注册、登录、退出、JWT 和任务所有权。
- 任务创建、容量复核、分析、状态、取消和恢复 API。
- Provider Registry、Mock/百炼 Provider 和 School Provider 接口占位。
- 上下文、输出、文件类型/数量/大小、图片和临时文件能力声明。
- Provider 临时文件准备、取消、删除和清理重试。
- DirectAnalysisInput 和整批原子提交。
- LangGraph 文件校验、容量复核、直接分析、输出校验和人工暂停。
- Confirmed、Inferred、Missing、Conflict 和 Source Reference。

## 3. 开发顺序

1. 实现 Flask 鉴权和任务 API。
2. 建立 Provider 抽象与 Mock。
3. 实现能力、容量和临时文件生命周期。
4. 建立直接上下文 LangGraph State 和节点。
5. 实现结构化输出和字段决策校验。
6. 接入百炼并联调进度和风险字段页面。

## 4. 明确不做

- Retrieve Knowledge、Fact 抽取、FTS、Vector 或 RAG 节点。
- 超限后的摘要、证据包或部分文件重试。
- 多目标表和无审核自动提交。

## 5. 验收

- 任一文件失败或容量超限时不调用模型。
- 主分析输入包含目标表、Form Schema 和全部来源文件。
- 重试保持相同 Analysis Version 和文件 Hash 集合。
- 每个 Confirmed 值有 Source Reference。
- 冲突返回全部候选，缺失和推断进入人工处理。
- 非法字段、状态或白名单外位置被拦截。
- Mock 与百炼切换不修改客户端 DTO，失败激活可回滚。
