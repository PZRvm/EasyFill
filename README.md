# EasyFill（易填通）

EasyFill 是面向高校学生和教师的桌面端智能填表工具。用户在一个任务中选择一张目标 `.xlsx` 和多份来源文档，系统将目标表与全部来源材料放入同一个模型上下文，由模型直接联合分析字段、来源、缺失和冲突；用户审核后生成新的 Excel 文件。

当前产品基线不建设个人知识库，不生成 DocumentUnit、Fact、FTS、向量索引或 RAG，也不把任务结果回写为跨任务知识。目标 Excel 的 Form Schema 仅用于字段定位和安全写入白名单。

当前阶段：阶段 8（校验、报告、历史与清理）已完成，阶段 9 联调子任务“前端真实后端收敛与模型信息同步”已完成——客户端只连接真实 Flask，无 Mock 运行模式；Provider / 模型信息（当前百炼 `qwen3.8-flash`）由服务器状态接口提供。双平台安装包发布等其余阶段 9 门禁继续推进，进度见[项目开发进度](docs/process.md)。

## 快速启动

| 组件 | 入口 |
|---|---|
| 前端（Electron） | [frontend/README.md](frontend/README.md)：`npm run dev`；服务器地址经设置页配置（默认 `http://127.0.0.1:5000`），无运行模式选择 |
| 后端（Flask + MySQL） | [backend/README.md](backend/README.md)：venv 安装、迁移（显式加载 `.env`）、`python -m flask` 启动与模型状态核对 |

## 项目文档

| 文档 | 说明 |
|---|---|
| [产品需求文档](docs/PRD.md) | 产品定位、直接上下文业务流程、边界和验收标准 |
| [MVP 功能清单](docs/MVP功能清单.md) | MVP 功能范围与明确不做的能力 |
| [MVP 设计规格](docs/spec-design-easyfill-mvp.md) | DTO、HTTP/Preload 接口、Provider 契约、验收和测试策略 |
| [项目开发进度](docs/process.md) | 已完成历史、范围重构状态和下一阶段工作 |
| [开发阶段计划](docs/development/development-stages.md) | 从前端契约调整到直接上下文联调的阶段安排 |
| [前端界面草图](docs/design/20260815152246-前端界面草图.md) | 任务附件、容量检查、审核、报告等页面和状态 |
| [分阶段开发路线](docs/steps/README.md) | 七个累计交付阶段的入口与完成门禁 |

## 架构文档

| 文档 | 说明 |
|---|---|
| [前端项目骨架说明](docs/architecture/frontend-structure.md) | Electron 三进程、任务文件、上下文准备、Preload API 和安全约束 |
| [后端项目骨架说明](docs/architecture/backend-structure.md) | Flask 分层、直接上下文分析、Provider 和临时文件边界 |
| [数据库说明](docs/architecture/database-design.md) | 本地任务附件、字段结果、产物版本及后端最小状态 |

## MVP 边界

- 来源文档：PDF、Word、Excel、TXT 和图片。
- 本地资料库（仅元数据）：上传、命名、描述、标签、筛选和删除；不读取文件内容，不参与任务分析【PRD 3.1 追加】。
- 目标表格：一次只处理一张 `.xlsx`。
- 默认处理方式：全部已选材料完整进入同一模型上下文。
- 超限策略：阻止分析并提示调整材料或 Provider；不自动截断、摘要或回退检索。
- AI 服务：接入阿里云百炼（OpenAI 兼容端点，当前 `qwen3.8-flash`），后续可切换校级 API；自动化测试使用后端自带的确定性测试 Provider，与真实模型验收分开留证。
- 范围外：资料库的内容读取/解析/检索及其与任务分析的联动、目标 DOCX/PDF、多目标表并行、跨任务知识库和无人工审核的自动提交。
