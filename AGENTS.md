# 仓库贡献指南

## 项目结构与模块组织

EasyFill 是一个 Electron 桌面应用，后续将接入 Flask 后端。需求和架构文档位于 `docs/`；修改功能范围或进程边界前，先阅读 `docs/steps/` 和 `docs/architecture/`。

本文件同时作为开发规范索引：进行前端开发前必须阅读并遵循 [`docs/architecture/frontend-structure.md`](docs/architecture/frontend-structure.md)，进行后端开发前必须阅读并遵循 [`docs/architecture/backend-structure.md`](docs/architecture/backend-structure.md)。如果实现方式与骨架文档冲突，应先更新并确认对应骨架文档，不能在代码中自行建立另一套结构。

前端源码位于 `frontend/src/`：

- `main/`：Electron 生命周期、窗口、IPC 和高权限本地服务。
- `preload/`：类型化 IPC 白名单桥接，对 Renderer 暴露为 `window.easyfill`。
- `renderer/`：React 界面、组件、功能模块和样式；路由界面的 JSX 直接写在 `views/[界面名称]/index.tsx` 中。
- `shared/`：可序列化 DTO、常量和跨进程共享类型。

测试文件与被测源码放在一起，命名为 `*.test.ts` 或 `*.test.tsx`。打包资源放在 `frontend/build/`，运行时资源放在 `frontend/resources/`。

## 构建、测试与开发命令

在 `frontend/` 目录执行命令。项目要求 Node.js 22.12 或更高版本，可通过 `nvm use` 读取 `.nvmrc`。

- `npm install`：安装依赖并重建 Electron 原生模块。
- `npm run dev`：启动 electron-vite 开发环境和热更新。
- `npm run typecheck`：检查 Main、Preload 和 Renderer 的 TypeScript 类型。
- `npm run lint`：运行 ESLint、React 和 Hooks 规则检查。
- `npm test`：运行一次 Vitest；开发时使用 `npm run test:watch`。
- `npm run test:e2e`：构建后启动真实 Electron，运行 Playwright 核心链路测试。
- `npm run build`：执行类型检查并生成 `frontend/out/` 生产构建。
- `npm run build:mac` / `npm run build:win`：生成对应平台安装包。
- `npm run hooks:install`：重新启用仓库 `.githooks/` 下的 Git Hooks。

后端源码位于 `backend/`（Flask + SQLAlchemy + Alembic），使用 venv 管理，首次执行：

```bash
cd backend && python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt -r requirements-dev.txt
```

在 `backend/` 下（激活 `.venv` 后）执行：

- `ruff check .`：Python lint 检查。
- `ruff format --check .`：格式检查。
- `pytest`：运行后端单元、契约与集成测试。

## 编码风格与命名约定

使用 TypeScript、两空格缩进、单引号、不写分号，单行不超过 100 字符，由 Prettier 和 ESLint 统一检查。React 组件和类型使用 `PascalCase`，函数和变量使用 `camelCase`，CSS 类名使用 kebab-case 和 BEM 风格。

每个 styled-components 模块只能定义一个名为 `Wrapper` 的 `styled.div`，内部语义元素通过 class 设置样式。

Renderer 中的功能图标统一使用 `lucide-react` 按需导入，并显式设置尺寸和线宽。禁止用 Emoji、Unicode 特殊字符或英文字母冒充图标；状态圆点、必填星号和页码等非图标语义除外。

编写或修改代码时，必须添加适量、清晰的中文注释。注释应说明模块职责、实现意图、关键流程、安全规则、进程边界和不直观分支，不能只逐行复述代码，也不要为简单赋值或显而易见的语句堆砌无意义注释。公共函数、复杂条件、异常处理和重要配置必须优先注释；JSON 等不支持注释的格式除外。

## 测试规范

使用 Vitest 和 Testing Library。覆盖成功路径、校验失败、安全默认值和恢复路径。Mock 阶段的测试必须稳定、可重复，不依赖真实文件、Flask、数据库或外部 Provider。提交前运行：

```bash
npm run typecheck && npm run lint && npm test && npm run test:e2e && npm run build
```

## 提交与 Pull Request 规范

当前历史使用简短中文提交标题，例如 `初始化易填通项目结构`，尚未采用 Conventional Commits。每个提交只处理一个明确目标。Pull Request 必须说明变更范围、列出验证命令、关联需求或 Issue；可见 UI 改动需附截图，DTO、IPC、安全策略和依赖变更需单独说明。

提交包含 `frontend/` 改动时，`pre-commit` Hook 必须先通过 `npm run lint`。禁止使用 `--no-verify` 绕过检查；Hook 异常时先运行 `npm run hooks:install` 修复配置。

## 安全与配置

Renderer 禁止直接访问 Node.js、文件、数据库、Flask 或任意 IPC。必须保持 `contextIsolation` 和 sandbox 开启，仅通过固定 Preload 方法提供能力，并在 IPC 边界执行运行时校验。禁止将秘密写入 `VITE_` 变量、Fixture、日志或截图。
