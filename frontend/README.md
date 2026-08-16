# EasyFill Electron Client

EasyFill 客户端基于 Electron、React、TypeScript、electron-vite 和 styled-components。客户端负责本地文件、结构解析、SQLite/FTS/Vector、目标 Excel 写入和任务产物；Renderer 不直接访问 Node.js、数据库或 Flask。

详细约束见 [前端项目骨架说明](../docs/architecture/frontend-structure.md)。

前端视觉与组件用色见 [EasyFill 前端风格指南](./docs/style-guide.md)。

Renderer 使用 `styled-components` v6 实现主题和组件样式。该版本自带 TypeScript 类型，不安装 `@types/styled-components`。每个页面或组件文件只定义一个基于 `styled.div` 的 `Wrapper`，内部子元素通过 `className` 在 `Wrapper` 中集中设置样式，禁止再声明子级 styled component。

## 环境准备

```bash
npm install
```

## 开发

```bash
npm run dev
```

## 质量检查

```bash
npm run typecheck
npm run lint
npm run build
```

## 平台构建

```bash
npm run build:win
npm run build:mac
```

平台安装包需要分别在 Windows 和 macOS 执行核心链路冒烟测试。不得将百炼 Key、JWT Secret 或其他服务端秘密放入 `VITE_` 环境变量。

当前 `build:mac` 和 `build:linux` 脚本不会自动执行类型检查；脚本修正前，运行这两个命令之前必须先执行 `npm run typecheck`。
