# 阶段 1：安全骨架、鉴权界面与任务框架

## 1. 阶段目标

建立 Electron 三进程安全边界和完整前端 Mock 骨架，使后续数据库与后端可以按已冻结 DTO 接入。

## 2. 功能范围

- Main、Preload、Renderer、Shared 目录与职责。
- `contextIsolation`、sandbox、Node 集成关闭。
- 类型化 `window.easyfill` 与 IPC 白名单。
- 启动状态、注册、登录、AppShell、路由守卫。
- 资料库、任务列表、新建任务、进度、风险处理、审核、结果和设置的路由壳。
- Mock Session、Mock Task State 和统一错误展示。

## 3. 开发顺序

1. 整理入口和安全配置。
2. 定义 Shared DTO 与 Preload API。
3. 建立 AppShell、Provider、Router 和守卫。
4. 实现注册登录 Mock。
5. 建立全部业务页面和状态占位。
6. 配置类型、Lint、构建检查。

## 4. 明确不做

- SQLite、真实文件解析、Flask 和百炼调用。
- 内容生成、规则引擎、目标 DOCX 和证件照填充。

## 5. 交付物

- 安全 Electron 骨架。
- 共享 DTO、IPC API 和 Mock Adapter。
- 可点击的全流程页面框架。

## 6. 验收

- Renderer 不能直接访问 Node、文件和数据库。
- 未登录不能进入业务路由，Token 过期 Mock 能返回登录页。
- 页面可以从登录走到结果页，Conflict/Missing/Inferred 均有模拟交互。
- `typecheck`、`lint`、`build` 通过。
