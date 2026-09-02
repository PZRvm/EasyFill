# 阶段 5：Flask 鉴权、文件适配与直接上下文分析【3.6 重排（原阶段 4）】

## 1. 阶段目标

从用户鉴权开始，打通"任务提交 → 逐文件 MarkItDown 适配 → 容量复核 → Provider 直接分析 → 字段决策"的后端主链路，并补齐客户端侧 Form Schema 与容量粗估，得到结构化、可追溯、可审核的字段决策。

【3.4 变更】本阶段吸收原直接上下文准备内容（适配、Form Schema、Context Budget）；用户鉴权为本阶段第一优先级。

## 2. 功能范围

- Flask 注册、登录、退出、JWT、撤销和任务所有权。
- 任务创建、文件上传、状态查询、取消和恢复 API。
- 服务端逐文件 MarkItDown 适配（PDF/DOCX/XLSX/TXT/图片）与整批原子语义【3.3 变更】。
- 客户端目标 Excel 完整读取、Form Schema、不可识别区域与写入白名单。
- 两级 Context Budget：客户端元数据粗估 + 服务端适配后精确计算【3.3 变更】。
- Provider Registry、Mock/百炼 Provider 和 School Provider 接口占位。
- 上下文、输出、文件类型/数量/大小、图片和临时文件能力声明。
- Provider 临时文件准备、取消、删除和清理重试。
- LangGraph 文件校验 → 适配 → 容量复核 → 直接分析 → 输出校验 → 人工暂停。
- Confirmed、Inferred、Missing、Conflict 和 Source Reference。
- 用 Golden Files 固化五类来源完整读取与来源定位（原阶段 3 验收内容【3.4 变更】）。

## 3. 开发顺序

1. 实现 Flask 鉴权：注册、登录、JWT、撤销和任务所有权。
2. 实现任务创建、文件上传与状态 API，接入阶段 3 数据库；任务提示词（生成必填/填表选填）经 `analysis_version.prompt` 随版本进入任务指令【3.6/3.8 修订】。
3. 客户端任务编辑与重新执行接入真实分析链路（新版本完整重跑，旧版本保留）【3.6 追加】。
3. 实现服务端 MarkItDown 逐文件适配服务与文件级失败语义。
4. 实现客户端目标 Excel 读取、Form Schema 与白名单校验。
5. 实现两级 Context Budget：客户端粗估 + 服务端精算。
6. 建立 Provider 抽象与 Mock。
7. 建立直接上下文 LangGraph State 和节点（文件校验 → 适配 → 容量复核 → 分析）。
8. 实现结构化输出和字段决策校验。
9. 接入百炼并联调进度和风险字段页面。

## 4. 明确不做

- Retrieve Knowledge、Fact 抽取、FTS、Vector 或 RAG 节点。
- 超限后的摘要、证据包或部分文件重试。
- 多目标表和无审核自动提交。

## 5. 验收

- 未授权、越权和过期 Token 测试通过。
- 五类来源 Golden Files 的全部预期内容均进入 MarkItDown 适配后的 Provider 输入表示；客户端代码库无来源内容解析路径【3.3 变更】。
- 任一文件适配失败或容量超限时不调用模型。
- 主分析输入包含目标表、Form Schema 和全部来源文件。
- 重试保持相同 Analysis Version 和文件 Hash 集合。
- 每个 Confirmed 值有 Source Reference。
- 冲突返回全部候选，缺失和推断进入人工处理。
- 非法字段、状态或白名单外位置被拦截。
- Mock 与百炼切换不修改客户端 DTO，失败激活可回滚。
