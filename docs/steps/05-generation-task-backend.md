# 阶段 5：Flask 鉴权、文件适配与生成任务【3.10 重排：生成链路前移，填表分析后移至阶段 6】

## 1. 阶段目标

从用户鉴权开始，先打通难度较低的生成任务真实闭环：来源文件 + 必填任务提示词 → Markdown 产物；同时交付填表任务将复用的全部公共底座（鉴权、逐文件 MarkItDown 适配、Provider 管线）【3.10 重排：生成先于填表交付；两级容量已移除 2026-09】。

## 2. 功能范围

- Flask 注册、登录、退出、JWT、撤销和任务所有权（第一优先级）。
- 任务创建、文件上传、状态查询、取消和恢复 API（含按 `task_type` 的分叉入口，填表任务此阶段可创建但分析仍走客户端 Mock，真实分析链路落阶段 6）。
- 服务端逐文件 MarkItDown 适配（PDF/DOCX/XLSX/TXT/图片）与整批原子语义【3.3 变更】。
- 两级 Context Budget：客户端元数据粗估 + 服务端适配后精确计算【3.3 变更】。
- Provider Registry、Mock/百炼 Provider 和 School Provider 接口占位；能力声明与临时文件生命周期。
- 生成工作流：文件校验 → 适配 → 生成（容量复核节点已移除，2026-09）；单次生成、非空与长度校验（GEN-006）；状态机子集（GEN-007）；产物版本只增不改（GEN-004）；提问/文件集合变化即新版本（GEN-003）。
- `prompt_hash` 与 `file_set_hash` 构成输入指纹对做重试幂等校验。
- 前端真实化接线：任务类型二选一、PromptField、Markdown 结果页（预览/复制/`.md` 导出/版本历史）、重新执行编辑态。
- 用 Golden Files 固化五类来源完整读取（适配层验收；来源定位随字段决策落阶段 6）。

## 3. 开发顺序

1. 实现 Flask 鉴权：注册、登录、JWT、撤销和任务所有权。
2. 实现任务创建、文件上传与状态 API，接入阶段 3+4 已交付的数据库结构（服务端 `remote_task.task_type` / `prompt_hash`、客户端 `analysis_version.prompt` 均已就绪，本阶段零结构变更）；任务提示词（生成必填/填表选填）经 `analysis_version.prompt` 随版本进入任务指令【3.6/3.8 修订，3.9 对齐】。
3. 实现服务端 MarkItDown 逐文件适配服务与文件级失败语义。
4. 实现两级 Context Budget：客户端粗估 + 服务端精算。
5. 建立 Provider 抽象：Registry、Mock、百炼接入、School 占位。
6. 建立生成 LangGraph State 和节点（文件校验 → 适配 → 生成，容量节点已移除）与状态机子集。
7. 前端生成链路真实化接线（创建页任务类型与 PromptField、Markdown 结果页、重新执行）。
8. 接入百炼并联调生成闭环。

## 4. 明确不做

- Retrieve Knowledge、Fact 抽取、FTS、Vector 或 RAG 节点。
- 超限后的摘要、证据包或部分文件重试。
- 流式输出、多轮对话与生成历史的知识化复用。
- Form Schema、字段决策、候选与来源引用五表（生成任务不触碰；填表链路落阶段 6【3.10 重排】）。

## 5. 验收

- 未授权、越权和过期 Token 测试通过。
- 五类来源 Golden Files 的全部预期内容均进入 MarkItDown 适配后的 Provider 输入表示；客户端代码库无来源内容解析路径【3.3 变更】。
- 任一文件适配失败时不调用模型（生成与填表同语义，模型调用前阻断；容量超限分支已移除）。
- 创建 → 生成 → 预览 → 导出全闭环可用（真实 Provider）；重新提问产生新版本且旧版本保留。
- `prompt_hash` 与 `file_set_hash` 指纹对幂等：相同指纹重试命中同一 Analysis Version，不重复产生产物版本（消费 v2 已交付列，零结构变更）【3.9 对齐】。
- 生成任务行不出现在 form_schema/field_decision 等五表（负向断言）。
- 生成任务 `task_type` 恒为 `generate` 落库，必填提示词缺失时创建被拒（消费 v2 已交付结构，零变更）【3.9 对齐】。
- 阶段 4 已交付前端（任务类型二选一、PromptField、MarkdownPreview、复制与 `.md` 导出、重新执行编辑态）切换真实 API 后组件与 IPC 契约不变，generation-flow 3 项 E2E 按真实链路改造后全绿【3.9 对齐】。
- Mock 与百炼切换不修改客户端 DTO，失败激活可回滚。
- 数据库零结构变更回归：客户端 001/002 与服务端 Alembic 0001/0002 的全量重放、往返与表集合锁定测试保持通过，本阶段不新增任何迁移【3.9 对齐】。
- 后端接口测试按 [backend-structure §12](../architecture/backend-structure.md)：接口定义与测试经 apifox-cli 同步 Apifox 项目 EasyFill（project ID 8789115）形成场景测试，各波次手动验收文档落盘 `notes/accept/`【2026-09-03 测试约定】。
