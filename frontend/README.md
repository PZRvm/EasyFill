# EasyFill Electron Client

EasyFill 客户端基于 Electron、React、TypeScript、electron-vite 和 styled-components。客户端负责安全选择和保存任务文件、构建目标 Excel Form Schema、准备整份来源文档、承载人工审核、写入新 Excel 及保存任务产物；Renderer 不直接访问 Node.js、数据库或 Flask。

客户端不建设 Fact Store、FTS、向量索引或跨任务知识库。详细约束见[前端项目骨架说明](../docs/architecture/frontend-structure.md)，视觉与组件规则见[EasyFill 前端风格指南](./docs/style-guide.md)。

Renderer 使用 `styled-components` v6。该版本自带 TypeScript 类型，不安装 `@types/styled-components`。每个页面或组件文件只定义一个基于 `styled.div` 的 `Wrapper`，内部子元素通过 `className` 在 `Wrapper` 中集中设置样式，禁止再声明子级 styled component。

## 单一真实后端（无运行模式）

客户端**没有 Mock / 演示模式**：所有鉴权、任务、Provider 请求都发往设置页配置的 Flask 服务器。旧的 `EASYFILL_BACKEND_CONNECTION`、`EASYFILL_MOCK_SCENARIO`、`EASYFILL_MOCK_STREAM_INTERVAL_MS` 环境变量已退役，即使残留也不会产生任何本地模拟行为。

服务器地址解析优先级（`EASYFILL_FLASK_BASE_URL` 显式设置 > `app_meta` 已保存配置 > 默认 `http://127.0.0.1:5000`）：

- 环境变量拥有最高优先级：设置了它就**不会**采用已保存配置，适合登录前地址写错时的恢复启动（例如 `EASYFILL_FLASK_BASE_URL=http://127.0.0.1:5000 npm run dev`）。
- 设置页地址支持键盘输入、粘贴与一键复制（复制当前可见值，含尚未保存的编辑；空值禁用）；保存后当前进程立即生效并跨重启保留，安装标识不变。
- **切换服务器地址会清理旧会话**：旧 Token 与 SSE 流在切换前被隔离，不会发送给新地址；保存成功后跳转登录页重新登录。仅修改自动更新或复制地址不会登出。

本地任务与资料库数据仍保存在本机（SQLite / 文件副本），去掉模拟模式不改变 Electron 三进程安全边界。

## 环境准备

需要 Node.js 22.12 或更高版本。

```bash
npm install
```

安装依赖时会自动将 Git Hooks 路径配置为仓库根目录的 `.githooks/`。提交包含 `frontend/` 改动时，`pre-commit` Hook 会执行 `npm run lint`；检查失败则阻止提交。也可运行 `npm run hooks:install` 手动重新启用 Hook。

## 开发与质量检查

```bash
npm run dev
npm run typecheck
npm run lint
npm test
npm run test:e2e
npm run build
```

`npm run test:e2e` 会先生成生产构建，再使用 Playwright 启动真实 Electron 窗口，覆盖“选择目标表和来源文档 → 分析 → 风险处理 → 审核 → 写入与导出”的直接上下文闭环、生成流（SSE 增量、取消、断线恢复、两版本对比）及失败/恢复路径（Token 过期、Provider 离线、文件读取失败、AI 超时）。

### E2E 前置条件（真实 Flask + 隔离 MySQL）

E2E 会拉起真实后端进程并使用独立随机 MySQL schema，需要：

1. **Python 3.12+ 且装有后端运行依赖**的解释器：默认按 `backend/.venv/bin/python` → `backend/venv/bin/python` 探测（本机实际环境为 `backend/venv`），或用 `EASYFILL_E2E_PYTHON` 显式指定；缺失时明确报错，不回落全局 Flask。
2. **测试 MySQL DSN**：在 shell 或 `backend/.env` 设置 `EASYFILL_TEST_MYSQL_URL`（`mysql+pymysql://`、服务器级、不选库；不读取生产 `EASYFILL_DATABASE_URL`，也不在夹具中写真实凭据）。

服务端使用确定性测试 Provider（后端自带的 `MockProvider`，仅存在于测试进程）；真实百炼模型验收是独立的手工冒烟（脚本与证据见 `notes/accept/` 对应目录），二者不互相冒充。

## 平台构建

```bash
npm run build:win
npm run build:mac
```

平台安装包需要分别在 Windows 和 macOS 执行核心链路冒烟测试。不得将百炼 Key、JWT Secret 或其他服务端秘密放入 `VITE_` 环境变量。

`build:win`、`build:mac` 和 `build:linux` 均先复用 `npm run build`，平台构建不得绕过类型检查。

## Electron 安全边界

Renderer 启用 `contextIsolation` 和 sandbox，并关闭 Node 集成、WebView 与默认权限请求。Preload 只暴露类型化的 `window.easyfill`，各方法绑定固定 IPC Channel；Shared Zod Schema 在 Main 校验输入和输出。新窗口和页面导航默认拒绝，外部链接只有加入 HTTPS 主机白名单后才可由系统浏览器打开。剪贴板写入仅经 `system.copyText` → Main 白名单通道。
