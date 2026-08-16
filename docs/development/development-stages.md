# EasyFill（智填通）MVP 开发阶段计划

> 版本：2.0  
> 更新日期：2026-08-16  
> 周期目标：一个月内跑通单张 Excel 智能填表闭环

## 1. 固定开发顺序

项目继续采用已确定的顺序：

```text
需求与契约冻结
→ 前端页面与 Mock 完整走通
→ 客户端数据库设计和实现
→ Electron 本地解析与知识库服务
→ Flask 鉴权与 LangGraph 后端
→ Excel 写入、校验、报告和知识回写
→ 联调、双平台打包和比赛验收
```

“先开发前端”表示先完成全部核心页面、路由、交互状态和 Mock 契约，不表示在 Renderer 中实现文件、数据库或 AI 逻辑。数据库表和后端 API 必须以已冻结 DTO 为准。

## 2. MVP 范围基线

唯一核心目标：

> 一张目标 `.xlsx` 能从上传、理解、检索、证据匹配、冲突与缺失处理、人工审核、写入、校验、导出到知识回写完整跑通。

必须包括：

- 注册、登录、JWT 鉴权；
- PDF、Word、Excel、TXT 和图片资料库；
- Hash 增量解析；
- DocumentUnit、Fact、FTS、Vector；
- 单张目标 Excel 和 Form Schema；
- LangGraph、四类字段状态和可恢复人工介入；
- Excel 写入、校验报告、历史追溯和 Fact 回写。

不得加入：目标 DOCX、内容生成、规则引擎、独立证件照填充、多表并行和无审核自动提交。

## 3. 四周排期

| 周期 | 主目标 | 阶段 |
|---|---|---|
| 第 1 周 | 冻结契约，完成前端全流程 Mock | 0、1、2 |
| 第 2 周 | 客户端数据库、本地解析与索引 | 3、4 |
| 第 3 周 | Flask 鉴权、LangGraph 与百炼接入 | 5 |
| 第 4 周 | 写入、校验、回写、联调和打包 | 6、7 |

## 4. 阶段总览

| 阶段 | 名称 | 退出产物 |
|---|---|---|
| 0 | 范围、样本与契约冻结 | DTO、状态机、Golden Files、验收用例 |
| 1 | Electron 安全骨架 | 三进程边界、Preload API、路由和 AppShell |
| 2 | 全页面与 Mock 流程 | 从登录到导出的可点击原型 |
| 3 | 客户端数据库 | SQLite Schema、迁移、仓储、FTS 基础 |
| 4 | 本地解析与知识库 | 五类解析、DocumentUnit、Fact、三层检索 |
| 5 | 后端鉴权与智能体 | Flask、JWT、LangGraph、百炼 Provider |
| 6 | Excel 交付闭环 | 写入、校验、报告、历史和知识回写 |
| 7 | 联调与比赛发布 | 双场景 E2E、Windows/macOS 包、演示材料 |

## 5. 各阶段任务

### 5.1 阶段 0：范围、样本与契约冻结

任务：

- 以 `MVP功能清单.md` 为唯一功能范围。
- 冻结 DocumentUnit、Fact、Form Schema、FieldDecision、TaskState、Report DTO。
- 准备学生和教师两组资料样本。
- 准备普通 Key-Value、二维表、合并单元格和两级表头 Excel 样本。
- 标记每个目标 Excel 的预期字段、位置、来源、状态和最终值。
- 定义百炼 Provider 的 Mock 返回和统一错误码。

退出门禁：

- 文档中不再将内容生成、规则引擎和目标 DOCX 标为 MVP。
- 所有页面和接口能够映射到至少一条功能需求。
- Golden Files 可供自动测试，且不包含未经授权的真实敏感信息。

### 5.2 阶段 1：Electron 安全骨架

任务：

- 整理 Main、Preload、Renderer、Shared 目录。
- 启用 `contextIsolation`、sandbox，关闭 Renderer Node 集成。
- 定义 `window.easyfill` 类型和 IPC Channel 白名单。
- 建立 AppShell、Auth Provider、路由守卫和全局错误边界。
- 建立 backend-client 接口但先连接 Mock Adapter。
- 配置类型检查、Lint、构建和平台脚本。

退出门禁：

- Renderer 无 Node 和任意 IPC 暴露。
- 所有路由可访问，受保护页面会话失效后跳转登录。
- `typecheck`、`lint`、`build` 通过。

### 5.3 阶段 2：全页面与 Mock 流程

按顺序实现：

1. 启动/服务状态、注册和登录。
2. 资料库、导入、解析状态、资料详情和重解析。
3. 任务列表、新建任务和单张 `.xlsx` 上传。
4. 分析进度和阶段状态。
5. Missing、Conflict、Inferred 集中处理。
6. 全字段填写审核和来源抽屉。
7. 结果报告、预览、导出和知识回写选择。
8. 历史任务详情和设置。

Mock 必须覆盖：成功、解析失败、无文本图片、Conflict、Missing、Inferred、Token 过期、AI 超时、校验失败和导出失败。

退出门禁：

- 用户可以不依赖数据库和后端，从注册 Mock 一直走到导出 Mock。
- 风险字段交互不要求用户逐项审核全部 Confirmed 字段。
- 页面状态和 DTO 与规格一致。

### 5.4 阶段 3：客户端数据库

任务：

- 建立 local_file、资料组可选关联、document_unit、FTS、vector_entry、fact。
- 建立 fill_task、form_field、candidate、evidence、action、issue、artifact。
- 实现 schema version、迁移、事务和仓储测试。
- 实现用户本地空间隔离和应用管理目录引用。
- 实现任务历史和证据快照查询。

退出门禁：

- 相同 Hash 受唯一约束和仓储逻辑保护。
- 文件可以零分组存在。
- 同类型冲突 Fact 可以共存。
- FTS/Vector 数据可从 DocumentUnit 重建。

### 5.5 阶段 4：本地解析与知识库

任务：

- 实现文件导入、复制、Hash、删除和增量重解析。
- Word：章节、段落、列表、表格、表格行。
- Excel 资料：Key-Value、二维表、Merge Range、逻辑区域、两级表头。
- PDF：页码、Block、表格和扫描 OCR。
- TXT：段落；图片：OCR 和无文本状态。
- 统一生成 DocumentUnit，长 Unit 才二次 Chunk。
- 抽取基础 Fact，建立 FTS 和本地 Vector Index。
- 实现 Fact → FTS → Vector 检索顺序。
- 实现目标 Excel 初步 Form Schema 和不识别区域输出。

退出门禁：

- 五类 Golden Files 均产生带来源定位的 Unit。
- 重复文件不重复解析，更新单文件不影响其他索引。
- 基础事实查询优先命中 Fact，复杂查询可回退 FTS/Vector。
- 证件照无文字时不生成虚假 Fact，也不将任务标记为系统错误。

### 5.6 阶段 5：Flask 鉴权与 LangGraph 智能体

任务：

- 实现注册、登录、退出、JWT、撤销和所有权检查。
- 实现任务创建、分析、状态查询、暂停和恢复 API。
- 建立百炼 Provider、Mock Provider 和统一错误处理。
- 实现 Provider Registry、能力声明、健康/认证/结构化输出检查和配置回滚。
- 为任务记录 Provider、模型和适配器版本，并预留校级 API 的服务令牌与用户委托认证接口。
- 实现字段语义理解、证据匹配和结构化输出校验。
- 实现 Confirmed、Inferred、Missing、Conflict 分类。
- Conflict 返回全部候选，Missing 触发中断，用户提交后恢复。
- 限制请求只包含当前任务相关 Fact/Unit。

退出门禁：

- 未授权、越权、过期 Token 测试通过。
- 非法模型输出不能进入任务结果。
- 人工介入前后的 State 连续，恢复时不重新分析全部文件。
- Mock Provider 可稳定跑通集成测试。
- Mock 与百炼切换不修改 LangGraph 业务节点，失败激活不会覆盖上一个可用配置。

### 5.7 阶段 6：Excel 交付闭环

任务：

- 按 Form Schema 将最终值写入新 Excel。
- 保留样式、Merge、行列尺寸和公式，不覆盖原件。
- 执行必填、格式、长度和基础逻辑校验。
- 生成完成度、证据覆盖率、字段详情和风险报告。
- 实现本地预览和文件导出。
- 实现用户确认事实的选择性回写。
- 实现历史任务完整详情。

退出门禁：

- 原始文件 Hash 写入前后不变。
- 输出文件可被常见 Office 软件打开，关键样式无明显破坏。
- 校验样本中的预设错误全部进入报告。
- 回写 Fact 在下一任务中优先命中且来源为 user_confirmed。

### 5.8 阶段 7：联调、双平台与比赛验收

任务：

- 跑通学生奖学金和教师课程分析两条 E2E。
- 验证断网、百炼超时、Token 过期、解析失败、写入失败恢复。
- 执行敏感日志、任意路径、越权和 Provider Key 检查。
- 构建 Windows 和 macOS 安装包并做冒烟测试。
- 记录操作次数、耗时、字段准确率、证据覆盖率和风险拦截结果。
- 准备稳定的离线 Mock 兜底演示模式，但不得冒充真实 AI 调用。

退出门禁：

- 两条核心场景连续演示成功。
- 安装包无开发环境依赖。
- 关键失败均有可读提示和恢复路径。
- PRD、规格、架构、页面和演示口径一致。

## 6. 持续质量要求

### 6.1 测试

- 每个 Parser、仓储、状态机、校验器和写入器必须有单元测试。
- IPC、HTTP、Provider 和 LangGraph State 必须有契约测试。
- Golden Files 变更必须人工确认预期差异。
- E2E 不直接依赖百炼，默认使用可重复的 Mock Provider；发布前另跑真实 Provider 冒烟。

### 6.2 文档

- 功能范围变化先更新 `MVP功能清单.md` 和 PRD，再更新规格及实现文档。
- 新接口同步更新共享 DTO、HTTP 契约和 Preload API。
- 阶段完成后同步 README、架构和验收状态。

### 6.3 安全

- 不提交 `.env`、Token、用户真实资料和百炼 Key。
- 日志和测试快照必须脱敏。
- 所有文件路径、扩展名、大小和 IPC 参数在信任边界校验。

## 7. 延期时的裁剪顺序

可以降级但不能破坏闭环：

1. Vector Search 先支持一种本地实现，不做模型切换。
2. OCR 先支持一种引擎和常见图片格式。
3. Excel 逻辑区域只覆盖 Golden Files 中的常见结构。
4. 预览可先使用字段列表和只读网格，不追求 Office 级渲染。
5. 报告先内置页面展示，不做独立 PDF。

不得裁剪：鉴权、证据来源、四类字段状态、人工审核、不覆盖原件、基础校验和单张 Excel 完整闭环。

## 8. 完成定义

MVP 完成必须同时满足：功能清单 29 项功能均有实现或明确的受控降级；PRD 验收通过；规格契约实现一致；Windows 和 macOS 核心链路可运行；学生与教师场景均有可重复演示样本。
