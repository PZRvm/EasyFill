# 阶段 3：后端骨架与整体数据库设计

## 1. 阶段目标

搭起 Flask 后端工程骨架并落地服务端数据库，为阶段 4 的用户鉴权、文件适配与直接上下文分析提供可运行、可测试的底座。

【3.4 变更】原阶段 3 的来源文件适配（MarkItDown）、Form Schema 与 Context Budget 移入阶段 4；本阶段只交付后端骨架与整体数据库设计，不包含任何文件适配操作。

## 2. 功能范围

- Flask 应用工厂与分层目录：api 按模块纵向切分（health、provider 先行，auth、tasks 占位；每模块 `router.py` + `service.py` + `schema.py` 三件套，内容多时升级为目录按功能拆分）、agent（providers/workflows/adaptation，AI 相关统一收拢）、schemas（仅跨模块共享）、commands、persistence 各模块占位齐备，符合后端骨架文档的分层约束；模块直挂 `src/`，不建独立包名层【2026-09-02 裁决】。
- 配置分层与安全配置：Secret 只来自服务端配置；迁移与测试可在无生产密钥环境运行。
- 统一响应信封与 EasyFillError 错误契约落地（错误码、retryable、request_id）。
- 后端数据库（SQLAlchemy + 迁移）：users、会话与 Token 撤销、远程任务与任务 Provider Binding、工作流检查点、provider_config、Provider 临时文件引用和审计记录。
- 迁移可回滚、事务边界与仓储单元测试。
- `/api/health` 健康检查与最小 CLI 占位（`flask provider` 命令骨架）。
- pytest 单元、契约、集成测试基础设施。
- 与客户端 SQLite 的整体边界复核：两库零共享表、零跨库外键，职责划分与数据库说明文档一致。

## 3. 开发顺序

1. 冻结后端表结构与迁移规则（对齐数据库说明文档服务端章节）。
2. 搭建 Flask 应用工厂、配置分层和统一响应/错误契约。
3. 实现 SQLAlchemy 模型、迁移与失败回滚测试。
4. 实现仓储层与事务边界测试。
5. 打通 `/api/health` 与 CLI 占位。
6. 建立 pytest 基础设施并纳入提交前验证命令。

## 4. 明确不做

- 注册、登录、JWT 等鉴权业务（阶段 4 第一优先级）。
- MarkItDown 文件适配、Form Schema、Context Budget（阶段 4）。
- Provider 实现、LangGraph 工作流和任何模型调用（阶段 4）。
- 跨任务知识库、FTS、Vector、Embedding 或 RAG（永不）。

## 5. 验收

- 后端可启动并返回健康检查；统一响应与错误码契约测试通过。
- 全部后端表结构具备迁移与失败回滚测试；迁移失败不损坏已有数据。
- Secret 不入库、不进日志；客户端绝对路径不出现在任何表结构中。
- 目录与分层符合后端骨架文档；占位模块不含业务实现。
- 与客户端数据库边界一致：零共享表、零跨库外键。
