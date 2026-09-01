# EasyFill（易填通）MVP 开发阶段计划

> 版本：3.1
>
> 更新日期：2026-09-01
>
> 周期目标：一个月内跑通“一张目标 Excel + 多份来源文档”的直接上下文智能填表闭环

## 1. 固定开发顺序

```text
需求、契约与 Golden Files 冻结
→ 前端页面与 Mock 迁移到任务附件流程
→ 本地资料库前端 Mock 闭环（仅元数据）
→ 客户端任务数据库和受控文件目录
→ 整份文件适配、Form Schema 与容量预检
→ Flask 鉴权、Provider 和直接上下文工作流
→ 人工审核、Excel 写入、校验、报告和历史
→ 双平台联调与比赛验收
```

“整份文件适配”只负责让模型完整读取任务材料，不得生成来源文档 Fact、DocumentUnit、FTS、向量索引、Embedding 或 RAG。

## 2. MVP 范围基线

唯一核心目标：

> 用户为一个任务选择一张目标 `.xlsx` 和多份来源文档；全部材料通过容量检查后进入同一个模型上下文，模型直接生成可追溯字段结果，用户审核后安全写入并导出新 Excel。

必须包括：

- 注册、登录、JWT 鉴权和任务隔离；
- 目标 `.xlsx` 与 PDF/DOCX/XLSX/TXT/图片来源文件；
- 任务文件 Hash、完整读取状态和来源标识；
- 目标 Excel Form Schema 与写入白名单；
- Provider 能力、Context Budget 和整批提交；
- 直接上下文分析、四类字段状态和来源引用；
- 人工审核、Excel 写入、确定性校验、报告、导出和历史版本；
- Mock/百炼 Provider 及 School Provider 扩展接口；
- 本地资料库（仅元数据）：上传、命名、描述、标签、筛选和删除，不做内容读取或与分析联动【3.1 追加】。

明确不做：

- 资料库的内容读取、解析、检索、预览和与任务分析的联动；结构化事实、全文/向量检索和知识回写【3.1 追加改写】；
- 超限后的摘要、证据包或自动多轮降级；
- 目标 DOCX/PDF、多目标表、规则引擎、多智能体和自动提交。

## 3. 四周排期

| 周期    | 主目标                                             | 阶段    |
| ------- | -------------------------------------------------- | ------- |
| 第 1 周 | 冻结新契约，迁移前端 Mock                          | 0、1    |
| 第 2 周 | 资料库前端 Mock、客户端任务数据库、文件适配、Form Schema 和容量预检 | 1.5、2、3 |
| 第 3 周 | Flask 鉴权、Provider 与直接上下文分析              | 4       |
| 第 4 周 | 写入、校验历史、联调和双平台发布                   | 5、6、7 |

## 4. 阶段总览

| 阶段 | 名称                         | 退出产物                                              |
| ---- | ---------------------------- | ----------------------------------------------------- |
| 0    | 范围、样本与契约冻结         | DTO、状态机、容量规则、Golden Files、验收用例         |
| 1    | 安全骨架、鉴权界面与任务框架 | 三进程边界、Preload 白名单和从登录到结果的新口径 Mock |
| 1.5  | 本地资料库前端（Mock）        | 资料库页面、导航与 library 域 Mock 闭环【3.1 追加】     |
| 2    | 客户端任务存储与文件生命周期 | SQLite、任务目录、附件、版本仓储和资料库真实存储【3.1 追加】 |
| 3    | 整份文件上下文准备           | 文件适配、Form Schema、Context Budget 和整批输入      |
| 4    | 后端鉴权与直接分析           | Flask、JWT、Provider、LangGraph 和字段决策            |
| 5    | 人工审核与 Excel 自动填写    | 风险处理、来源审核和新 Excel 产物                     |
| 6    | 校验、报告、历史与清理       | 校验报告、版本历史和临时文件清理                      |
| 7    | 联调与比赛发布               | 双场景 E2E、Windows/macOS 包和演示材料                |

## 5. 各阶段任务

### 5.1 阶段 0：范围、样本与契约冻结

任务：

- 以 PRD 3.1 和 MVP 功能清单 3.1 为范围基准（3.1 追加本地资料库，仅元数据）。
- 冻结 TaskFile、FormSchema、ContextBudget、DirectAnalysisInput、FieldDecision、TaskState、Report DTO。
- 冻结 Provider 文件能力、上下文能力、临时文件生命周期和统一错误码。
- 准备学生和教师两组多文档样本。
- 准备普通表、合并单元格和两级表头目标 Excel。
- 为每个目标字段标记期望值、来源、状态、目标位置和校验结果。
- 准备容量通过、容量超限、文件损坏和 Provider 实际拒绝样本。

退出门禁：

- 现行文档不再把知识库、Fact、FTS、Vector、RAG 或回写列为 MVP 能力。
- 所有页面和接口映射到明确需求和运行时 Schema。
- Golden Files 不包含未经授权的真实敏感信息。
- “完整或不提交”有可执行的验收用例。

### 5.2 阶段 1：安全骨架、鉴权界面与任务框架

按顺序实现：

1. 保留并复核 Main、Preload、Renderer、Shared 三进程边界。
2. 保持 `contextIsolation`、sandbox 和 Renderer Node 禁用。
3. 将 `window.easyfill` 调整为 `system/auth/tasks/settings/provider` 领域。
4. 完成启动/服务状态、注册、登录、会话守卫和登录后任务列表默认入口。
5. 完成任务草稿、一张目标 Excel、多份来源文件和逐文件读取状态 Mock。
6. 完成重复提示、移除、重新选择和 Context Budget 检查/通过/超限 Mock。
7. 完成文件准备、整批上下文提交和直接模型分析进度。
8. 完成 Missing、Conflict、Inferred、来源抽屉、全字段审核、结果和导出页面壳。
9. 移除资料库、Fact、检索、索引和知识回写入口，旧 URL 提供明确迁移行为。
10. 设置页展示脱敏 Provider 上下文/文件能力，保留主题、统一错误和测试基础设施。

Mock 必须覆盖：

- 正常流程；
- 目标表错误；
- 单个来源文件不可读；
- 重复文件；
- 容量超限；
- Provider 实际容量拒绝；
- Conflict、Missing、Inferred；
- Token 过期、AI 超时、非法输出、校验失败和导出失败。

退出门禁：

- Renderer 无 Node、文件、数据库、Flask、Provider 和任意 IPC 能力。
- 不依赖数据库和后端即可从登录走到导出 Mock。
- 文件清单和容量状态是开始分析前的强制步骤。
- 旧资料库 URL 有明确迁移跳转或已移除说明。
- 页面中不存在 Fact、检索、索引或知识回写入口。
- 页面状态和 DTO 与规格一致。
- 类型检查、Lint、测试、Electron E2E 和构建通过。

### 5.3 阶段 1.5：本地资料库前端 Mock【3.1 追加】

任务：

- 落地 Library 契约（设计规格 §4.14）与边界测试。
- 同批实现 library 域 IPC、Preload 与 Main 确定性 Mock（上传不弹真实对话框）。
- 实现 `/library` 列表页与 `/library/:entryId` 编辑页，按 impeccable Operate 工作流设计开发。
- AppShell 增加资料库入口并退役 `LegacyLibraryRedirect`。
- 补齐组件与 Electron E2E 用例。

退出门禁：

- Mock 闭环覆盖上传、重复提示、标签筛选、名称搜索、元数据编辑和删除清理。
- 页面无任何通向任务分析的入口，全程无内容读取；条目不进入任务 Mock 数据。
- 五条质量命令全部通过。

### 5.4 阶段 2：客户端任务存储与文件生命周期

任务：

- 建立 fill_task、task_file、analysis_version。
- 建立 form_schema、form_field、field_decision、candidate、source_reference。
- 建立 user_action、validation_issue、task_artifact、task_event。
- 实现 Schema Version、备份、可回滚迁移、事务和仓储测试。
- 实现应用任务目录、相对路径、文件复制、Hash 和删除清理。
- 实现任务历史、分析版本和产物版本查询。
- 建立资料库三表（library_entry/library_tag/library_entry_tag）、真实文件对话框、副本复制与删除清理，将 library 域 Mock 替换为真实仓储【3.1 追加】。
- 裁决列表筛选与分页的服务端化：消除"客户端过滤切片 + library.list(query) 服务端筛选"双轨（推荐 SQL LIMIT/OFFSET + 筛选参数化，或删除 query 参数）【分页功能登记】。
- 设计旧知识库表的非破坏迁移：停止新业务读写，备份后由独立迁移决定保留或删除。

退出门禁：

- 一个任务只能有一个目标表，支持多个 Source ID。
- Hash 不触发跨任务解析或知识复用。
- Analysis Version 绑定文件集合、Form Schema 和 Provider Binding。
- 数据库迁移失败能够回滚，不损坏用户文件。
- 资料库真实存储通过上传、重复提示、元数据编辑、筛选、分页与删除清理闭环；删除时副本清理成功才提交事务【3.1 追加】。

### 5.5 阶段 3：整份文件上下文准备

任务：

- 实现 PDF、DOCX、XLSX、TXT 和图片的完整内容适配器。
- 为每份来源文件保留任务级 Source ID 和位置能力。
- 实现目标 Excel 完整读取、Form Schema 和不可识别区域。
- 实现客户端 Context Budget 估算和能力版本。
- 实现整批准备的原子语义：任一文件失败即阻止分析。
- 实现不截断、不摘要、不选择相关片段的负向测试。

退出门禁：

- 五类来源 Golden Files 的全部预期内容均能被 Provider 输入表示覆盖。
- 适配器不产生 DocumentUnit、Fact、Embedding 或索引。
- Form Schema 目标位置稳定且白名单外 Range 被拒绝。
- 容量超限样本在模型调用前被阻止。

### 5.6 阶段 4：Flask 鉴权与直接上下文分析

任务：

- 实现注册、登录、退出、JWT、撤销和任务所有权。
- 实现任务创建、容量复核、分析、状态查询、取消和恢复 API。
- 实现 Provider Registry、Mock/百炼 Provider 和统一错误。
- 实现上下文、输出、文件数量/大小、MIME 和临时文件能力声明。
- 实现 Provider 文件准备、取消、删除和清理重试。
- 建立 LangGraph：文件校验 → 容量复核 → 直接分析 → 输出校验 → 人工暂停 → 报告。
- 实现 Confirmed、Inferred、Missing、Conflict 和 Source Reference。
- 为任务记录 Provider、模型、适配器和能力版本。

退出门禁：

- 未授权、越权和过期 Token 测试通过。
- 主模型输入包含目标表、Form Schema 和全部来源文件。
- 任一文件或容量失败时不发生部分模型分析。
- 非法输出不能进入任务结果。
- 重试保持 Analysis Version 和文件 Hash 集合不变。
- Mock 与百炼切换不修改业务 DTO，失败激活保留原配置。

### 5.7 阶段 5：人工审核与 Excel 自动填写

任务：

- 实现 Conflict 候选、Missing 补充和 Inferred 编辑。
- 实现来源文件、位置和短依据抽屉。
- 实现全字段审核、已有值覆盖确认和结果冻结。
- 按 Form Schema 写入新 Excel，保留样式、Merge、尺寸和公式。

退出门禁：

- 原始文件 Hash 不变。
- 输出可被常见 Office 软件打开，关键样式无明显破坏。
- 必填 Missing、未处理 Conflict 和已有值覆盖均经过明确人工决策。
- 模型返回的白名单外 Range 不会进入写入流程。

### 5.8 阶段 6：校验、报告、历史与清理

任务：

- 执行必填、格式、长度、逻辑和写入一致性校验。
- 生成报告、预览、导出和多产物版本。
- 实现历史任务详情、输入文件清单、Analysis Version 和 Provider Binding 展示。
- 实现任务删除说明、输入/产物清理和 Provider 临时文件清理状态。
- 保证历史任务只复现原任务，不向新任务提供字段答案。

退出门禁：

- 预设校验错误全部进入报告。
- 历史任务可追溯输入、分析、来源、修改和产物。
- 新任务不自动读取旧任务字段结果。
- 任务清理失败有可重试状态，不静默遗留 Provider 临时文件。

### 5.9 阶段 7：联调、双平台与比赛验收

任务：

- 跑通学生奖学金和教师课程分析两条 E2E。
- 验证断网、百炼超时、Token 过期、文件损坏、容量超限、非法输出和写入失败恢复。
- 验证任务取消、删除及 Provider 临时文件清理。
- 执行敏感日志、任意路径、越权和 Provider Secret 检查。
- 构建 Windows 和 macOS 安装包并冒烟。
- 记录耗时、字段正确率、来源覆盖率、人工修改率和容量预检一致率。
- 保留可重复的离线 Mock 演示，但不得冒充真实 AI。

退出门禁：

- 两条核心场景可连续重复演示。
- 安装包无开发环境依赖。
- 全部关键失败有可读原因和恢复路径。
- PRD、功能清单、规格、架构、页面和演示口径一致。

## 6. 持续质量要求

### 6.1 测试

- 每个文件适配器、仓储、状态机、容量计算、校验器和写入器有单元测试。
- IPC、HTTP、DirectAnalysisInput、Provider 和 LangGraph State 有契约测试。
- Golden Files 变更需要人工确认预期差异。
- E2E 默认使用可重复的 Mock Provider，发布前运行真实 Provider 冒烟。
- 增加负向架构测试，防止重新引入 Fact、FTS、Vector、Embedding 或 RAG。

### 6.2 文档

- 范围变化先更新 PRD 和 MVP 功能清单，再更新规格及实现文档。
- 新接口同步更新 Shared Schema、HTTP 契约和 Preload API。
- 阶段完成后同步 README、架构、进度和验收状态。

### 6.3 安全

- 不提交 `.env`、Token、真实用户资料和 Provider Secret。
- 日志、测试快照和诊断默认脱敏。
- 文件路径、扩展名、MIME、大小、目标 Range 和 IPC 参数在信任边界校验。
- 完整文件上传前必须让用户看到范围和 Provider。

## 7. 延期时的裁剪顺序

可以降级：

1. 来源位置先保证文件名 + 页码/Sheet/Range，不做复杂图像区域高亮。
2. OCR 先支持一种引擎和常见图片格式；无法完整读取时阻止任务。
3. 目标 Excel 逻辑区域先覆盖 Golden Files 中的常见结构。
4. 预览先使用字段列表和只读网格。
5. 报告先内置页面展示，不生成独立 PDF。

不得裁剪：

- 文件清单和隐私告知；
- 完整或不提交；
- Context Budget；
- 四类字段状态和来源；
- 人工审核；
- Form Schema 写入白名单；
- 原件保护；
- 基础校验和单张 Excel 闭环。

## 8. 完成定义

MVP 完成必须同时满足：

- PRD 和 MVP 功能清单验收通过；
- 规格契约与实现一致；
- 现行主链路没有资料库、Fact、FTS、Vector、Embedding、RAG 或知识回写；
- Windows 和 macOS 核心链路可运行；
- 学生与教师场景均有可重复样本；
- 容量超限和文件失败不会产生部分成功结果。
