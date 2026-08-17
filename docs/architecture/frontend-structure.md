# 前端项目骨架说明

> 版本：2.9
> 更新日期：2026-08-17
> 工程：Electron + React + TypeScript + electron-vite

## 1. 文档目标

定义 EasyFill Electron 客户端的三进程边界、目录结构、本地知识库职责、Preload API 和 MVP 工程约束。客户端既是界面层，也是原始资料、结构解析、本地索引、Excel 写入和任务产物的持有者。

## 2. 当前脚手架

`frontend/` 使用 Node.js 22.12+、electron-vite 5、Electron、React、TypeScript 和 styled-components，已有 Main、Preload、Renderer 入口与开发、构建、Lint、类型检查脚本。后续开发必须在现有脚手架上演进，不另建第二套前端工程。

当前关键依赖基线：

| 依赖                  | 当前版本 | 用途                              |
| --------------------- | -------- | --------------------------------- |
| `electron-vite`       | `5.x`    | Electron 三入口开发和构建         |
| `Electron`            | `43.x`   | 桌面运行时                        |
| `React` / `react-dom` | `19.x`   | Renderer UI                       |
| `TypeScript`          | `5.9.x`  | 全工程类型检查                    |
| `styled-components`   | `6.5.3`  | Renderer 组件样式、主题和全局样式 |
| `lucide-react`        | `1.x`    | Renderer 线性 SVG 图标            |

`styled-components` v6 自带 TypeScript 类型，不安装 `@types/styled-components`。

常用命令：

```bash
npm run dev
npm run typecheck
npm run lint
npm run build
```

提交前至少执行 `typecheck`、`lint` 和 `build`。平台打包必须分别在 Windows 和 macOS 验证。

阶段 1 已将 `build:win`、`build:mac`、`build:linux` 统一为先执行 `npm run build`，平台构建不会绕过类型检查。

## 3. 三进程职责

### 3.1 Main Process

负责：

- BrowserWindow 生命周期、安全配置和系统菜单；
- 文件选择、应用数据目录、Hash、导入和导出；
- SQLite、FTS、向量索引和迁移；
- 多格式解析、OCR 调度、Excel Form Schema 与写入；
- Flask HTTP Client、Token 安全存取和任务协调；
- 向 Renderer 提供受限 IPC Handler。

### 3.2 Preload

Preload 是能力边界，不是业务服务层。它使用 `contextBridge` 暴露固定、类型化的 `window.easyfill`，只转发经过白名单定义的 IPC 调用。

禁止暴露：

- `ipcRenderer` 实例；
- 任意文件路径读写；
- 任意 Channel 调用；
- Node.js、Shell 或数据库连接对象。

### 3.3 Renderer

负责 React 页面、路由、Provider、AppShell、表单状态、进度、风险字段审核和报告展示。Renderer 不直接访问文件系统、SQLite、Node.js 或百炼 API。

登录后的 `AppShell` 必须锁定为视口高度，顶栏、侧边栏和全局提示不随路由内容滚动；路由页面过长时，只能由 `AppShell` 的 `<main>` 区域提供滚动。

## 4. 目标目录结构与目录职责

以下目录树同时覆盖当前阶段已经落地的目录和后续阶段预留的业务目录。标注“预留”的目录应在对应功能开始开发时创建；构建产物和第三方依赖不属于源码骨架。

```text
frontend/
├── .vscode/
├── build/
├── docs/
├── resources/
├── scripts/
└── src/
    ├── main/
    │   ├── windows/
    │   ├── ipc/
    │   ├── mocks/
    │   ├── apis/
    │   ├── utils/
    │   ├── services/                         # 预留
    │   │   ├── backend-client/
    │   │   ├── file-store/
    │   │   ├── parsers/
    │   │   │   ├── word/
    │   │   │   ├── excel/
    │   │   │   ├── pdf/
    │   │   │   ├── text/
    │   │   │   └── image-ocr/
    │   │   ├── form-schema/
    │   │   ├── fact-store/
    │   │   ├── search/
    │   │   ├── excel-writer/
    │   │   └── credential-store/
    │   └── database/
    │       ├── migrations/                   # 预留
    │       └── repositories/                 # 预留
    ├── preload/
    │   └── api/
    ├── renderer/
    │   └── src/
    │       ├── app/
    │       │   └── providers/
    │       ├── views/
    │       │   ├── foundation-preview/
    │       │   ├── startup/
    │       │   ├── register/
    │       │   ├── login/
    │       │   ├── library/
    │       │   ├── library-detail/
    │       │   ├── not-found/
    │       │   ├── task-list/
    │       │   ├── task-create/
    │       │   ├── task-progress/
    │       │   ├── task-resolve/
    │       │   ├── task-review/
    │       │   ├── task-result/
    │       │   └── settings/
    │       ├── features/
    │       │   ├── file-import/
    │       │   ├── session/
    │       │   ├── parse-status/
    │       │   ├── task-create/
    │       │   ├── field-review/
    │       │   ├── validation-report/
    │       │   └── knowledge-writeback/
    │       ├── components/
    │       │   ├── Button/
    │       │   ├── AuthLayout/
    │       │   ├── Dialog/
    │       │   ├── Drawer/
    │       │   ├── EmptyState/
    │       │   ├── ErrorPanel/
    │       │   ├── FileStatusBadge/
    │       │   ├── LoadingState/
    │       │   ├── RoutePlaceholder/
    │       │   ├── SelectField/
    │       │   ├── StatusBadge/
    │       │   └── TextField/
    │       ├── services/
    │       ├── styles/
    │       └── assets/
    └── shared/
        └── contracts/
```

### 4.1 工程顶层目录

| 目录                     | 职责与边界                                                             |
| ------------------------ | ---------------------------------------------------------------------- |
| `frontend/`              | Electron 前端独立工作区，集中管理依赖、脚本、打包配置和客户端源码。    |
| `frontend/.vscode/`      | 前端工作区的编辑器推荐配置；不得放个人路径、密钥或业务配置。           |
| `frontend/build/`        | electron-builder 使用的图标、权限描述等打包资源，不放运行时业务代码。  |
| `frontend/docs/`         | 前端专属的风格指南和使用说明；跨工程架构文档仍放仓库根目录 `docs/`。   |
| `frontend/resources/`    | 需要随安装包分发并由应用在运行时读取的静态资源。                       |
| `frontend/scripts/`      | 保存构建和安全验证脚本；当前负责阻止 Preload 引入 sandbox 不可用依赖。 |
| `frontend/src/`          | 前端源码根目录，只包含 Main、Preload、Renderer 和跨进程共享代码。      |
| `frontend/out/`          | electron-vite 生成的构建产物，不手工修改、不提交。                     |
| `frontend/node_modules/` | 包管理器生成的第三方依赖，不手工修改、不提交。                         |

### 4.2 Main 目录

| 目录                              | 职责与边界                                                                |
| --------------------------------- | ------------------------------------------------------------------------- |
| `src/main/`                       | Electron 主进程入口和高权限能力编排；不得包含 React 界面代码。            |
| `src/main/windows/`               | 创建、配置和销毁 `BrowserWindow`，集中维护 CSP、导航和窗口安全策略。      |
| `src/main/ipc/`                   | 注册白名单 IPC Handler，执行运行时入参校验并调用服务；不保存页面状态。    |
| `src/main/mocks/`                 | 提供可重复的本地 Mock 服务和测试夹具；不得连接真实后端或写入用户数据。    |
| `src/main/apis/`                  | 兼容当前脚手架的主进程 API 预留目录；新增领域调用优先下沉到 `services/`。 |
| `src/main/utils/`                 | 仅存放无领域状态的主进程通用工具，禁止形成新的业务服务层。                |
| `src/main/services/`              | 主进程领域服务总目录，封装文件、解析、检索、后端和凭据等高权限逻辑。      |
| `services/backend-client/`        | Flask 请求、JWT、超时、错误映射和任务轮询。                               |
| `services/file-store/`            | 原始文件、Hash、应用数据目录以及导入导出生命周期。                        |
| `services/parsers/`               | 各格式解析器的统一入口、结果归一化和调度。                                |
| `services/parsers/word/`          | Word 文档段落、表格和结构信息解析。                                       |
| `services/parsers/excel/`         | Excel 单元格、工作表和表头结构解析。                                      |
| `services/parsers/pdf/`           | PDF 文本、页码和版面信息解析。                                            |
| `services/parsers/text/`          | TXT、Markdown 等纯文本资料解析。                                          |
| `services/parsers/image-ocr/`     | 图片文字识别及 OCR 结果归一化。                                           |
| `services/form-schema/`           | 从表格模板提取、校验和维护 Form Schema。                                  |
| `services/fact-store/`            | 管理结构化事实、来源证据和知识回写。                                      |
| `services/search/`                | 封装全文检索、向量检索和结果排序。                                        |
| `services/excel-writer/`          | 将确认后的字段写入 Excel，并保留模板格式。                                |
| `services/credential-store/`      | 借助系统安全存储读写 Token 等敏感凭据。                                   |
| `src/main/database/`              | SQLite 连接、初始化和事务边界。                                           |
| `src/main/database/migrations/`   | 按版本保存可追踪、可重复执行的数据库迁移。                                |
| `src/main/database/repositories/` | 封装表级数据访问，不向 Renderer 暴露数据库对象。                          |

### 4.3 Preload 目录

| 目录               | 职责与边界                                                                                                      |
| ------------------ | --------------------------------------------------------------------------------------------------------------- |
| `src/preload/`     | 通过 `contextBridge` 组装并暴露唯一的 `window.easyfill`，不实现业务流程。                                       |
| `src/preload/api/` | 按 `system`、`auth`、`library`、`tasks`、`settings`、`provider` 等领域封装固定 IPC 调用；禁止开放任意 Channel。 |

### 4.4 Renderer 目录

| 目录                           | 职责与边界                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------- |
| `src/renderer/`                | Renderer 构建边界，保存 HTML 入口及浏览器侧源码。                               |
| `src/renderer/src/`            | React 源码根目录，不得直接使用 Node.js、文件系统或数据库 API。                  |
| `renderer/src/app/`            | 组合应用根组件、路由、AppShell 和全局初始化。                                   |
| `renderer/src/app/providers/`  | 放置主题、会话等全局 React Provider；每个 Provider 保持单一职责。               |
| `renderer/src/views/`          | 路由级界面总目录，严格执行“一个界面一个目录、`index.tsx` 直接实现”。            |
| `views/[界面名称]/components/` | 仅供当前界面使用的私有组件；出现跨界面复用时提升到公共 `components/`。          |
| `renderer/src/features/`       | 可被多个界面复用的业务能力和状态逻辑，不负责路由页面布局。                      |
| `renderer/src/components/`     | 跨界面复用的基础展示组件，每个组件使用独立的 `PascalCase` 目录。                |
| `components/[ComponentName]/`  | 单个公共组件的实现、测试和 `index.ts` 出口，不放特定页面业务。                  |
| `renderer/src/services/`       | Renderer 对 `window.easyfill` 的类型化门面；不直接拼 IPC Channel 或 HTTP 请求。 |
| `renderer/src/styles/`         | 主题、Token、全局样式和无业务语义的样式混入。                                   |
| `renderer/src/assets/`         | 仅供 Renderer 打包引用的图片、字体等静态资源。                                  |

路由界面目录的具体职责如下：

| 目录                        | 界面职责                                      |
| --------------------------- | --------------------------------------------- |
| `views/foundation-preview/` | 阶段 1 基础组件、主题和交互状态的开发验收页。 |
| `views/startup/`            | 启动检查、初始化进度和不可恢复错误提示。      |
| `views/register/`           | 用户注册与注册结果反馈。                      |
| `views/login/`              | 登录、会话建立和认证错误处理。                |
| `views/library/`            | 资料库列表、筛选和导入入口。                  |
| `views/library-detail/`     | 单个资料的解析状态、内容和来源信息。          |
| `views/not-found/`          | 处理未知路由，提供返回启动检查的恢复入口。    |
| `views/task-list/`          | 填表任务列表、状态筛选和继续处理入口。        |
| `views/task-create/`        | 选择模板、资料和任务参数并创建任务。          |
| `views/task-progress/`      | 展示解析、检索、生成和校验进度。              |
| `views/task-resolve/`       | 处理缺失、冲突或低置信度字段。                |
| `views/task-review/`        | 提交前集中审核字段、证据和风险。              |
| `views/task-result/`        | 展示任务结果、报告并提供文件导出。            |
| `views/settings/`           | 管理后端地址、Provider 脱敏状态和客户端偏好。 |

业务能力目录的具体职责如下：

| 目录                            | 能力职责                                       |
| ------------------------------- | ---------------------------------------------- |
| `features/file-import/`         | 资料选择、导入校验和导入状态编排。             |
| `features/session/`             | 鉴权表单校验等可复用会话领域逻辑，不保存密码。 |
| `features/parse-status/`        | 统一解析状态、进度和失败重试逻辑。             |
| `features/task-create/`         | 任务创建表单状态、参数校验和提交。             |
| `features/field-review/`        | 字段确认、修改、证据查看和冲突处理。           |
| `features/validation-report/`   | 校验问题分组、筛选和报告展示模型。             |
| `features/knowledge-writeback/` | 将用户确认结果回写本地知识库的交互流程。       |

当前公共组件目录的具体职责如下；新增组件也必须建立独立目录，并沿用相同组织方式：

| 目录                           | 组件职责                                             |
| ------------------------------ | ---------------------------------------------------- |
| `components/Button/`           | 统一主要、次要和危险操作按钮的视觉与交互状态。       |
| `components/AuthLayout/`       | 为登录和注册页提供统一的鉴权布局与可访问标题结构。   |
| `components/Dialog/`           | 承载需要用户确认或短流程输入的模态对话框。           |
| `components/Drawer/`           | 从窗口侧边展示补充信息或非阻断式操作。               |
| `components/EmptyState/`       | 展示无数据原因、说明和推荐下一步操作。               |
| `components/ErrorPanel/`       | 统一呈现可恢复或不可恢复错误及重试入口。             |
| `components/FileStatusBadge/`  | 使用图形和文字统一展示资料解析状态。                 |
| `components/LoadingState/`     | 统一页面或区域加载状态，提供可访问的等待提示。       |
| `components/RoutePlaceholder/` | 在后续步骤实现前承载已冻结路由，防止刷新时误入 404。 |
| `components/SelectField/`      | 封装带标签、帮助信息和校验反馈的选择控件。           |
| `components/StatusBadge/`      | 用固定语义颜色展示任务、字段和服务状态。             |
| `components/TextField/`        | 封装带标签、帮助信息和校验反馈的文本输入控件。       |

### 4.5 Shared 目录

| 目录                    | 职责与边界                                                                          |
| ----------------------- | ----------------------------------------------------------------------------------- |
| `src/shared/`           | 保存三进程共享且可序列化的纯 TypeScript 定义；不得依赖 Electron、Node.js 或 React。 |
| `src/shared/contracts/` | 按领域维护 Zod Schema、请求/响应类型和运行时校验规则，作为 IPC 契约唯一来源。       |

## 5. 关键模块区别

### 5.1 `renderer/src/views`

所有可被 Router 直接访问的界面必须放在 `renderer/src/views/` 下，并按“一个界面一个目录”组织。目录名使用 kebab-case，与界面职责保持一致，例如 `views/login/`、`views/library-detail/`、`views/task-progress/`。

每个界面目录必须使用 `index.tsx` 直接编写该页面的 JSX、页面状态和页面级 `Wrapper`，不得再创建 `LoginView.tsx`、`LibraryView.tsx` 等同层转发文件。只被该界面使用的组件放在其 `components/` 子目录。推荐结构：

```text
views/login/
├── index.tsx                 # 直接编写登录界面 JSX、交互和页面级样式
├── index.test.tsx            # 登录界面测试
└── components/
    ├── LoginForm.tsx         # 仅登录界面使用的组件
    └── SessionNotice.tsx
```

路由只能从目录入口导入，例如 `import { LoginView } from '@renderer/views/login'`，不得跨目录引用其他界面的内部文件。两个或更多界面复用的通用展示组件提升到 `renderer/src/components/`；可复用业务逻辑放到 `features/`，不得复制到多个界面目录。`index.tsx` 可以导出命名页面组件，供 Router 按路由懒加载。

### 5.2 `preload/api`

定义 Renderer 能调用什么，例如 `window.easyfill.tasks.create()`。它只做参数转发和最小错误归一化，不处理业务状态、不拼 HTTP 请求。

### 5.3 `main/services/backend-client`

运行在 Main Process，负责 Flask URL、JWT Header、超时、请求 DTO、错误码和任务轮询。Renderer 不得直接调用 Flask。

### 5.4 Provider 与 AppShell

- React Provider 提供会话、主题、路由数据和任务通知等跨页面状态。
- AppShell 提供登录后的侧栏、顶栏、后端状态、全局错误和页面 Outlet。
- AI Provider 属于后端模型适配概念，不应与 React Provider 混淆。

### 5.5 `shared`

只保存跨 Main、Preload、Renderer 使用的纯类型、DTO、错误码和 Channel 常量。不得放数据库连接、Node API、React Hook 或业务单例。TypeScript 类型不能替代运行时校验，IPC 和 HTTP 边界仍需 Schema 校验。

### 5.6 `styled-components` 与主题

`styled-components` 只属于 Renderer。Main、Preload 和 `shared` 不得导入 `styled-components`，以免把浏览器样式运行时带入 Node 进程或跨进程契约。

根节点只挂载一次样式 Provider：

```tsx
<ThemeProvider theme={easyFillTheme}>
  <GlobalStyle />
  <App />
</ThemeProvider>
```

实现约束：

- `StyleProvider.tsx` 负责组合 `ThemeProvider` 与 `GlobalStyle`，页面不得重复创建 ThemeProvider。
- `tokens.ts` 的颜色必须来自 [`frontend/docs/style-guide.md`](../../frontend/docs/style-guide.md)，禁止组件内硬编码品牌色和状态色。
- `theme.ts` 只把 Token 组织成语义字段，例如 `theme.colors.action.primary`、`theme.colors.field.conflict`。
- 所有中文标题和正文必须共用 `tokens.ts` 中的无衬线字体栈，禁止使用宋体、楷体、仿宋或中文衬线 Display Font。
- `styled.d.ts` 通过 module augmentation 扩展 `DefaultTheme`，主题属性必须具备完整类型。
- 每个页面或组件模块只允许声明一个本地 styled component，固定命名为 `Wrapper`，并使用 `styled.div` 创建。
- `Wrapper` 只作为当前页面或组件的样式作用域；标题、按钮、输入框、导航等仍使用语义化 HTML 标签，并通过 `className` 在 `Wrapper` 内设置样式。
- 禁止额外声明 `StyledButton`、`StyledHeader`、`StyledInput` 等子级 styled component。
- 子元素类名使用 kebab-case 和 BEM 风格，例如 `.field-card__label`、`.field-card__action`、`.field-card--conflict`，禁止使用 `.left`、`.red`、`.box` 等依赖视觉表现的模糊命名。
- 视觉状态统一使用修饰类表达，例如 `.field-card__status--conflict`，不得通过 styled props 创建 `styled.div<Props>` 变体。
- 不在 React 组件函数内部创建 styled component，避免每次渲染生成新样式规则。
- 不使用 styled component 隐藏业务条件；权限、状态和数据判断仍由 React/feature 层完成。
- `createGlobalStyle` 只允许放 reset、字体、`body/#root` 和通用桌面行为，不允许放页面业务样式。
- 共用基础组件放在 `components/`；每个基础组件也遵循“一个 `Wrapper` + 内部语义化标签 + class 选择器”的约束。
- `styles/GlobalStyle.ts` 中的 `createGlobalStyle` 是唯一不受“一个 `Wrapper`”命名约束的基础设施例外。
- 运行时注入 `<style>` 的行为必须纳入 Electron CSP 测试，不得为了开发方便无限放宽其他脚本或资源策略。

推荐主题形状：

```ts
interface EasyFillTheme {
  colors: {
    action: {
      primary: string;
      primaryHover: string;
      secondary: string;
      danger: string;
    };
    field: {
      confirmed: string;
      inferred: string;
      conflict: string;
      missing: string;
    };
    text: {
      primary: string;
      secondary: string;
      disabled: string;
    };
    surface: {
      canvas: string;
      default: string;
      raised: string;
    };
    border: {
      default: string;
      subtle: string;
    };
  };
  spacing: Record<string, string>;
  radii: Record<string, string>;
  typography: Record<string, string | number>;
}
```

组件示例：

```tsx
const Wrapper = styled.div`
  .field-card__label {
    color: ${({ theme }) => theme.colors.text.primary};
  }

  .field-card__status {
    color: ${({ theme }) => theme.colors.text.secondary};
  }

  .field-card__status--confirmed {
    color: ${({ theme }) => theme.colors.field.confirmed};
  }

  .field-card__status--inferred {
    color: ${({ theme }) => theme.colors.field.inferred};
  }

  .field-card__status--conflict {
    color: ${({ theme }) => theme.colors.field.conflict};
  }

  .field-card__status--missing {
    color: ${({ theme }) => theme.colors.field.missing};
  }

  .field-card__action {
    color: ${({ theme }) => theme.colors.action.primary};
  }
`;

export function FieldCard({ status }: { status: FieldStatusType }) {
  return (
    <Wrapper>
      <span className="field-card__label">联系电话</span>
      <span className={`field-card__status field-card__status--${status}`}>
        {status}
      </span>
      <button className="field-card__action" type="button">
        查看来源
      </button>
    </Wrapper>
  );
}
```

不得向 `Wrapper` 传递只为生成样式的业务对象或 styled props；样式变化通过语义明确的类名表达。`Wrapper` 不替代语义化控件，交互行为、键盘焦点和可访问性属性应落在内部实际的 `button`、`input`、`nav` 等元素上。

## 6. 本地知识库流水线

```text
文件选择
→ Main 复制到应用管理目录
→ 计算 Hash
→ 复用或调用格式 Parser
→ DocumentUnit
→ Fact 抽取
→ FTS 更新
→ Vector Index 更新
→ Renderer 展示解析状态
```

解析与索引必须在 Worker、子进程或异步任务中执行，不阻塞 Main 事件循环和 Renderer。

## 7. 目标 Excel 流水线

```text
选择一张 .xlsx
→ 本地读取 Workbook 结构
→ 生成初步 Form Schema
→ Main 通过 backend-client 发送必要上下文
→ 接收字段决策并保存本地任务
→ Renderer 处理风险字段
→ Main 写入新 Excel
→ 校验、报告、预览与导出
```

客户端不得把原始文件绝对路径发送到后端；后端返回的目标 Range 必须属于客户端生成的 Form Schema 白名单。

## 8. IPC API 约束

公开形状：

```ts
window.easyfill = {
  system: { checkStartup, getDiagnostics, exportDiagnostics, copyText },
  auth: { register, login, logout, getSession, clearSession },
  library: { importFiles, listFiles, getFileDetail, deleteFile, reparseFile },
  tasks: {
    create,
    list,
    get,
    retry,
    submitReview,
    confirm,
    reopenReview,
    writeback,
    export
  },
  settings: { get, update },
  provider: { getStatus }
}
```

- Channel 使用 `domain:action`，例如 `library:import-files`。
- 所有 Handler 在 Main 注册，所有参数执行运行时校验。
- Shared 契约使用 Zod 同时校验 IPC 输入和输出，不能只依赖 TypeScript 静态类型。
- Main 与 Preload 之间使用显式 `{ ok, data | error }` 结果信封，避免 Electron 序列化异常时丢失统一错误字段。
- 返回值必须是可序列化 DTO，不返回类实例、Buffer 句柄或数据库对象。
- 错误统一转换为 `{ code, message, retryable }`。
- `provider.getStatus` 只返回脱敏的 Provider 名称、模型、能力、健康和认证状态，不返回密钥或令牌。
- `system.copyText` 只接受短文本并由 Main 调用 Electron 剪贴板，Renderer 不直接申请网页剪贴板权限。
- 任务结果重新审核后通过 `reopenReview` 生成新产物版本，`writeback` 必须逐项提交字段 ID。

## 9. electron-vite 与安全约束

- Main、Preload 和 Renderer 分别配置入口和别名，不跨层导入运行时代码。
- `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`。
- 外部链接只允许 `https` 白名单；文件路径限制在用户选择路径和应用管理目录。
- Vite 环境变量中只有 `VITE_` 前缀可进入 Renderer，因此任何秘密不得使用该前缀。
- 原生依赖放入生产依赖并验证打包；解析器静态资源通过 electron-vite 推荐方式复制。
- `build:mac`、`build:win` 前必须执行类型检查，不允许平台脚本绕过质量门禁。

## 10. 页面路由

```text
/startup
/register
/login
/library
/library/:fileId
/tasks
/tasks/new
/tasks/:taskId/progress
/tasks/:taskId/resolve
/tasks/:taskId/review
/tasks/:taskId/result
/settings
```

除启动、注册和登录外均经过会话守卫。Token 失效时保留本地未完成任务，清理会话后跳转登录。

## 11. 状态管理原则

- 服务端状态：当前远程工作流状态，来自 Flask。
- 本地持久状态：知识库、任务文件和历史，来自 Main/SQLite。
- 页面临时状态：筛选、表单草稿和展开项，保留在 feature 内。
- 不建立一个包含所有数据的全局 Store；任务进度轮询必须可取消并避免重复请求。

## 12. MVP 验收

- Renderer 无 Node、文件、数据库和 Provider 直接访问。
- Renderer 根节点只存在一个 ThemeProvider，所有品牌色与字段状态色来自统一 Theme Token。
- 页面和组件不使用 `$status`、`$active` 等 styled props，DOM 中不出现 React unknown-prop 警告。
- 每个页面或组件模块最多只有一个本地 `styled.*` 声明，且命名为 `Wrapper`、基于 `styled.div`。
- 子元素样式全部通过 `className` 和 `Wrapper` 内的类选择器实现，不存在 `StyledButton`、`StyledInput` 等子级 styled component。
- 五类资料可通过统一 UI 导入并展示解析状态。
- 单张 `.xlsx` 可创建任务并进入进度、风险处理、审核和结果页。
- Conflict、Missing、Inferred 均有明确交互和来源查看。
- 输出、报告和回写均通过类型化 Preload API 完成。
- `typecheck`、`lint`、`build` 通过，Windows 与 macOS 安装包完成核心链路冒烟测试。

## 13. 官方依据

- [electron-vite Guide](https://electron-vite.org/guide/)
- [Electron Context Isolation](https://www.electronjs.org/docs/latest/tutorial/context-isolation)
- [Electron Security](https://www.electronjs.org/docs/latest/tutorial/security)
- [Electron Process Model](https://www.electronjs.org/docs/latest/tutorial/process-model)
- [styled-components Documentation](https://styled-components.com/docs)
