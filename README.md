# EasyFill（智填通）

EasyFill 是面向高校学生和教师的本地优先、证据可追溯智能填表 Agent。MVP 使用 Electron + React 管理本地知识库，使用 Flask + LangGraph + 阿里云百炼完成字段理解和智能体工作流，首版只填写一张目标 `.xlsx`。

当前阶段：需求、规格、架构、页面草图和开发路线已按新版 MVP 功能清单统一，业务开发尚未完成。

## 项目文档

| 文档 | 说明 |
|---|---|
| [MVP 功能清单](docs/MVP功能清单.md) | MVP 功能范围的唯一上游基准，定义 29 项功能、完整闭环和技术约束。 |
| [产品需求文档](docs/PRD.md) | 定义产品定位、用户场景、功能行为、系统边界和验收标准。 |
| [MVP 设计规格](docs/spec-design-easyfill-mvp.md) | 定义工程要求、DTO、HTTP/Preload 接口、验收和测试策略。 |
| [开发阶段计划](docs/development/development-stages.md) | 按“前端 → 客户端数据库 → 本地服务 → Flask 后端 → 联调”拆分四周任务。 |
| [前端界面草图](docs/design/20260815152246-前端界面草图.md) | 定义登录、资料库、任务、风险审核、结果报告等页面和 Mock 状态。 |
| [分阶段开发路线](docs/steps/README.md) | 七个累计交付阶段的入口与完成门禁。 |

## 架构文档

| 文档 | 说明 | 状态 |
|---|---|---|
| [前端项目骨架说明](docs/architecture/frontend-structure.md) | electron-vite 脚手架、三进程职责、Preload API、本地知识库和安全约束。 | 已编写（2.0） |
| [后端项目骨架说明](docs/architecture/backend-structure.md) | Flask 分层、JWT 鉴权、LangGraph、Provider 和数据最小化边界。 | 已编写（1.0） |
| [数据库说明](docs/architecture/database-design.md) | 客户端 SQLite 与后端鉴权数据库的职责、表结构和数据生命周期。 | 已编写（1.0） |

## MVP 边界

资料库可导入 PDF、Word、Excel、TXT 和图片；目标表格只接受单张 `.xlsx`。MVP 使用可替换 Provider 接入百炼，后续可切换校级 API。Markdown 内容生成、规则引擎、目标 DOCX、多表并行和独立证件照填充不属于本次 MVP。
