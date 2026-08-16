# EasyFill Electron Client

EasyFill 客户端基于 Electron、React、TypeScript、electron-vite 和 styled-components。客户端负责本地文件、结构解析、SQLite/FTS/Vector、目标 Excel 写入和任务产物；Renderer 不直接访问 Node.js、数据库或 Flask。

详细约束见 [前端项目骨架说明](../docs/architecture/frontend-structure.md)。

前端视觉与组件用色见 [EasyFill 前端风格指南](./docs/style-guide.md)。

Renderer 使用 `styled-components` v6 实现主题和组件样式。该版本自带 TypeScript 类型，不安装 `@types/styled-components`。每个页面或组件文件只定义一个基于 `styled.div` 的 `Wrapper`，内部子元素通过 `className` 在 `Wrapper` 中集中设置样式，禁止再声明子级 styled component。

## 环境准备

需要 Node.js 22.12 或更高版本。

```bash
npm install
```

安装依赖时会自动将 Git Hooks 路径配置为仓库根目录的 `.githooks/`。提交包含 `frontend/` 改动时，`pre-commit` Hook 会执行 `npm run lint`；检查失败则阻止提交。也可运行 `npm run hooks:install` 手动重新启用 Hook。

## 开发

```bash
npm run dev
```

## 质量检查

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

## 平台构建

```bash
npm run build:win
npm run build:mac
```

平台安装包需要分别在 Windows 和 macOS 执行核心链路冒烟测试。不得将百炼 Key、JWT Secret 或其他服务端秘密放入 `VITE_` 环境变量。

`build:win`、`build:mac` 和 `build:linux` 均先复用 `npm run build`，因此平台构建不会绕过类型检查。

## Electron 安全边界

Renderer 启用 `contextIsolation` 和 sandbox，并关闭 Node 集成、WebView 与默认权限请求。Preload 只暴露类型化的 `window.easyfill`；当前阶段该对象采用空白、默认拒绝的形状，后续按 Shared DTO 和 IPC 白名单逐项增加能力。新窗口和页面导航默认拒绝，外部链接只有加入 HTTPS 主机白名单后才可由系统浏览器打开。
