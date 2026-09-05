# 阶段 1：安全骨架、鉴权界面与任务框架

## 1. 阶段目标

保留 Electron 三进程安全边界，将前端 Mock 骨架调整为现行任务附件流程，使后续数据库和后端可以按新 DTO 接入。

## 2. 功能范围

- Main、Preload、Renderer、Shared 目录与职责。
- `contextIsolation`、sandbox、Node 集成关闭。
- 类型化 `window.easyfill` 与 IPC 白名单。
- 启动状态、注册、登录、AppShell、路由守卫。
- 任务列表、新建任务、进度、风险处理、审核、结果和设置路由壳。
- Mock TaskFile、ContextBudget、Task State 和统一错误。
- 旧资料库路由的迁移跳转或已移除提示。

## 3. 开发顺序

1. 复核安全配置和入口。
2. 调整 Shared DTO、Preload API 和 Main Mock Handler。
3. 移除现行导航中的资料库入口。
4. 建立任务文件状态 Mock（容量状态已移除，2026-09）。
5. 更新全部业务页面壳与状态路由。
6. 更新类型、Lint、测试和构建检查。

## 4. 明确不做

- SQLite、真实文件读取、Flask、百炼和 Excel 写入。
- Fact、FTS、Vector、RAG 或知识回写 Mock 入口。
- 目标 DOCX/PDF、多目标表和自动提交。

## 5. 交付物

- 安全 Electron 骨架。
- 新 Shared DTO、IPC API 和 Mock Adapter。
- 可点击的直接上下文填表页面框架。

## 6. 验收

- Renderer 不能直接访问 Node、文件、数据库或 Flask。
- 未登录不能进入业务路由，Token 过期返回登录页。
- 页面可从登录走到任务文件、分析、风险、审核和结果。
- Conflict、Missing、Inferred 均有稳定 Mock（容量超限 Mock 已移除）。
- 现行导航无资料库或知识回写入口。
- `typecheck`、`lint`、`test`、`build` 通过。
