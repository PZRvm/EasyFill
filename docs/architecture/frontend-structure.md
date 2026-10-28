# 前端项目骨架说明

> 版本：3.6（2026-09-03 公共组件清单对齐阶段 4 实现：SourceFileRow 入清单，PromptField/MarkdownPreview 归界面私有；同日早前：提示词必填范围修正【3.8 修订】）
>
> 更新日期：2026-09-03
>
> 工程：Electron + React + TypeScript + electron-vite

## 1. 文档目标

定义 EasyFill Electron 客户端的三进程边界、目录结构、任务文件职责、完整上下文准备、Preload API 和 MVP 工程约束。

客户端负责目标表和来源文件的安全选择（元数据级校验）、本地任务保存、目标 Excel 读取与 Form Schema、人工审核、Excel 写入和任务产物【容量状态展示已移除，2026-09】。来源文件的完整内容适配由 Flask 后端在任务执行时逐文件调用 MarkItDown 完成，客户端不解析来源文件内容【3.3 变更】。客户端不建设 Fact Store、FTS、向量索引、跨任务知识库，也不做资料库内容分析。

## 2. 当前脚手架

`frontend/` 使用 Node.js 22.12+、electron-vite、Electron、React、TypeScript 和 styled-components。后续开发必须在现有脚手架上迁移，不另建第二套前端工程。

| 依赖 | 用途 |
|---|---|
| electron-vite | Electron 三入口开发和构建 |
| Electron | 桌面运行时和受控系统能力 |
| React / react-dom | Renderer UI |
| TypeScript | 全工程类型检查 |
| styled-components | Renderer 主题和样式 |
| lucide-react | Renderer 功能图标 |
| Zod | IPC 运行时契约 |
| better-sqlite3 | 客户端 SQLite 原生驱动（N-API prebuild，Node/Electron ABI 稳定，阶段 2 引入） |

`styled-components` v6 自带 TypeScript 类型，不安装 `@types/styled-components`。

常用命令：

```bash
npm run dev
npm run typecheck
npm run lint
npm test
npm run test:e2e
npm run build
```

平台构建必须复用 `npm run build`，不得绕过类型检查。

## 3. 三进程职责

### 3.1 Main Process

负责：

- BrowserWindow 生命周期、安全配置、导航和系统菜单；
- 目标表与来源文件选择、应用任务目录、Hash、复制和删除；
- 目标 Excel 完整读取、Form Schema、写入、预览和导出；
- 来源文件的元数据级校验（类型、大小、数量）与读取状态展示；内容适配在后端执行【3.3 变更】；
- 基于文件元数据的上下文占用粗估及 Provider 能力版本协同【3.3 变更】；
- 本地任务 SQLite、字段结果、来源引用、报告和产物版本；
- Flask HTTP Client、Token 安全存取、上传、取消和任务轮询；
- 向 Renderer 暴露受限 IPC Handler。

Main 不得实现 DocumentUnit、Fact、FTS、Vector、Embedding、RAG 或知识回写业务。

### 3.2 Preload

Preload 是能力白名单，不是业务服务层。它通过 `contextBridge` 暴露唯一、固定、类型化的 `window.easyfill`。

禁止暴露：

- `ipcRenderer` 实例或任意 Channel 调用；
- 任意文件路径读写；
- Node.js、Shell、数据库连接或 Buffer 句柄；
- Provider URL、Secret 或原始认证错误。

### 3.3 Renderer

Renderer 负责页面、路由、AppShell、任务创建、文件列表、分析进度、风险处理、审核和报告展示。

Renderer 不直接访问：

- 文件系统；
- SQLite；
- Node.js 或 Electron 通用 API；
- Flask 或 Provider；
- 客户端绝对路径。

登录后的 AppShell 必须固定为视口高度；页面过长时只允许 `<main>` 内容区滚动。

## 4. 目标目录结构

```text
frontend/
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
    │   ├── services/
    │   │   ├── backend-client/
    │   │   ├── task-file-store/
    │   │   ├── form-schema/
    │   │   ├── context-budget/
    │   │   ├── excel-writer/
    │   │   ├── library-file-store/
    │   │   └── credential-store/
    │   └── database/
    │       ├── migrations/
    │       └── repositories/
    ├── preload/
    │   └── api/
    ├── renderer/
    │   └── src/
    │       ├── app/
    │       │   └── providers/
    │       ├── views/
    │       │   ├── foundation-preview/
    │       │   ├── startup/
    │       │   ├── library/
    │       │   ├── library-entry/
    │       │   ├── register/
    │       │   ├── login/
    │       │   ├── not-found/
    │       │   ├── task-list/
    │       │   ├── task-create/
    │       │   ├── task-progress/
    │       │   ├── task-resolve/
    │       │   ├── task-review/
    │       │   ├── task-result/
    │       │   └── settings/
    │       ├── features/
    │       │   ├── session/
    │       │   ├── library/
    │       │   ├── task-create/
    │       │   ├── task-files/
    │       │   ├── task-progress/
    │       │   ├── field-review/
    │       │   └── validation-report/
    │       ├── components/
    │       ├── services/
    │       ├── styles/
    │       └── assets/
    └── shared/
        └── contracts/
```

旧知识库体系的 `library-detail`、`fact-store`、`search`、`knowledge-writeback` 路由和模块不属于当前目标骨架。代码迁移时先移除入口与调用，再按数据保留策略处理旧本地表；本文不授权直接销毁用户文件。

2026-09-01（PRD 3.1）新增本地资料库（仅元数据）：`views/library/` 与 `features/library/` 是全新实现的归档界面，只调用固定 library 域 Preload API；它不复用旧知识库的解析、检索或详情模块【3.1 追加】。

## 5. 目录职责

### 5.1 Main Services

| 目录 | 职责 |
|---|---|
| `backend-client/` | Flask URL、JWT Header、multipart/文件引用、超时、取消、错误映射和轮询 |
| `library-file-store/` | 资料库文件副本的复制入库、Hash、存储键与删除清理；不读取文件内容【3.1 追加】 |
| `task-file-store/` | 任务目录、目标表/来源文件副本、Hash、元数据级校验、相对引用和清理【3.3 变更】 |
| `form-schema/` | 目标字段、约束、不可识别区域和写入白名单【阶段 6 落地：exceljs 读取目标工作簿（Sheet/Cell/Merge/公式/已有值）+ 识别启发式构建 `form-schema-v1`（标签+相邻待填位、已有值快照、必填/长度初判、不可识别区域如实列举不猜测）；黄金夹具为脚本生成的场景1目标表（`fixtures/scenario1-target.xlsx`，合成表单入库），真实测试材料只存 gitignore 的仓库根 `testdata/`（隐私红线：身份证影像等不入库，仅 MANIFEST.md 白名单例外）】 |
| `context-budget/` | 【已移除，2026-09】容量门禁退役（1M 上下文模型 + 图片材料无法估算），目录与组件不再存在 |
| `excel-writer/` | 将审核后的字段写入新 Excel，并保护原件和样式【阶段 7 落地：exceljs `load(原件副本字节) → 仅对 Form Schema 白名单 (sheet, targetRange) 左上格写值 → writeBuffer()`——merge 区域只写 master 格、空值/keep_empty 跳过；类型转换按 formField.dataType（number=float、boolean ∈ {true,false}、date 按 ISO/YYYY-MM-DD 解析为 Date，string 直写，与阶段 6 校验器解析口径同源）；不触碰任何非目标单元格（字体/边框/背景/Merge/行列尺寸/公式经 exceljs round-trip 自然保留）；输出命名 `<原名>_已填写[_vN].xlsx`；防御：白名单外位置、多字段指向同一目标格（一字段一位置不变量）均 `WRITE_RANGE_FORBIDDEN`（不可重试，拒绝整次写入零部分写入）、损坏/加密 `EXCEL_WRITE_FAILED`；接口纯函数化（输入原件字节 + 字段终值清单，输出新 buffer，无路径写权限——结构上不可能覆盖原件）；已知限制登记：公式格被选为目标格时以值覆盖公式，图表/图片等 exceljs 不支持元素不承诺保留（目标表为表单类场景）】【阶段 8 追加 `compare-cell-value.ts`：值语义等价判定公共纯函数——同版本重试的幂等复用判定与写一致性校验（write_consistency）同源消费，两侧共享一套语义】【阶段 8 修复轮补记（审查 D1/D2 收敛）：`isEmptyFinalValue`（keep_empty 空值谓词，类型守卫）与 `parseIsoDateOrNull`（ISO 日期解析）自本模块导出供 fill-validator/compare-cell-value/easyfill-service 共用；xlsx 字节加载的类型收窄统一收敛为 `form-schema/read-workbook.ts` 的 `loadWorkbookFromBytes` 导出（原五处收窄副本归一）】 |
| `fill-validator/` | 【阶段 8 落地】确定性校验器纯函数模块（零 IPC/零文件写权限）：五类规则——required（必填空，error）、format（dataType 违反=error 与 `convertFinalValue` 同源口径 + 标签启发式电话/邮箱=warning，保守关键词清单）、length（maxLength 超限，error）、logic（开始/结束时间对 start>end，warning）、write_consistency（读回输出文件白名单目标格与审核终值按 `compare-cell-value` 语义等价核对，error；读回失败映射 FILE_UNREADABLE）。校验时序=confirm 链路写入成功后、产物登记前；`validating` 不落库（与 `filling` 同理：同步快速序列，崩溃一致性优先）；校验 issue 只进报告不阻断完成（启发式规则恒 warning，不完美识别不构成缺陷口径）【阶段 8 修复轮补记：length 规则与版本提示词摘要共用 grapheme（用户感知字符）口径——`main/utils/grapheme.ts`，代理对与 ZWJ 组合序列不切开；mock 演示链路的写一致性不进入逐格值核对，收敛为单条解释性 warning（审查 B1——占位产物非写入器输出，演示语境无修复路径）】 |
| `credential-store/` | 使用系统安全存储保存会话 Token 引用 |

来源文件的完整内容适配（原 `document-adapters/` 职责）已迁移至 Flask 后端，客户端不再包含任何来源文件内容解析模块【3.3 变更】。

阶段 5 契约冻结（【3.10 重排口径】）：`backend-client/` 与 `main/apis/` 自阶段 5 落地——前者是唯一 HTTP 传输核心（统一信封 `{data, error, request_id}` 解析、JWT Header、multipart、超时、有限重试、错误码映射），后者放领域封装（`auth-api` / `task-api` / `provider-api`）供服务层调用；Renderer 永不直接持有 Flask URL。设置契约新增 `backendConnection: 'mock' | 'real'`（默认 `mock`），real 模式消费既有 `flaskBaseUrl`；会话 Token 按 `credential-store/` 既有职责经 Electron `safeStorage` 保存，不落 settings 表、不入日志。

### 5.2 Database

`src/main/database/` 管理客户端 SQLite 连接、事务和迁移。Repository 只返回可序列化任务 DTO，不向 Renderer 暴露数据库对象。

现行核心仓储（`src/main/database/repositories/`，阶段 2 落地）：

- `task-repository.ts`：fill_task 与 `FillTaskState` 聚合单事务读写；
- `task-file-repository.ts`：task_file（单目标表约束、source_id 任务内唯一）；
- `analysis-version-repository.ts`：analysis_version（版本只增不改）；
- `form-schema-repository.ts`：form_schema + form_field；
- `field-decision-repository.ts`：field_decision + field_candidate + source_reference；
- `task-record-repository.ts`：user_action + validation_issue + task_artifact + task_event；
- `library-repository.ts`：library_entry + library_tag + library_entry_tag（含分页参数化查询）。

迁移与连接位于 `src/main/database/index.ts` 与 `migrations/`（migrator 负责备份、逐版本事务迁移与失败回滚；旧知识库库文件只备份改名、不读不写）。

### 5.3 Preload API

`src/preload/api/` 按 `system`、`auth`、`tasks`、`settings`、`provider` 组织固定 IPC 调用。Preload 只做参数转发和最小错误归一化，不处理业务状态和 HTTP。

### 5.4 Renderer Views

| 目录 | 界面职责 |
|---|---|
| `startup/` | 启动检查、任务存储和 Flask/Provider 状态 |
| `register/` | 用户注册和反馈 |
| `login/` | 登录、会话恢复和错误处理 |
| `task-list/` | 创建、筛选、恢复和查看历史任务 |
| `task-create/` | 任务类型二选一：填表 = 一张目标表 + 多份来源文档 + 选填任务提示词（PromptField 组件，提供给 AI 的提示词）；生成 = 多份来源文件 + 必填任务提示词（无目标表）【3.8 修订】；容量检查已移除（2026-09，开始动作一键完成 准备→分析/生成）；来源可从系统文件或资料库选择器（复制副本）加入【3.2 追加，3.5/3.6/3.7 修订】；重新执行编辑态（移除/新增文件、修改提示词）【3.6 追加】 |
| `task-progress/` | 文件准备、上下文提交、模型分析和失败恢复；填表与生成两类任务共用（生成任务展示生成阶段文案）【3.7 修订】 |
| `task-resolve/` | 处理 Missing、Conflict、Inferred 并查看来源 |
| `task-review/` | 全字段审核、已有值覆盖和确认写入【阶段 7 增强：已有值覆盖确认（existingValue 非空且与 finalValue 不同的字段列"旧值→新值"清单，页级勾选默认不选、未勾选阻断确认——FRM-005，确认留痕 `user_action`（action=`overwrite_confirmed`）；敏感字段徽标（`sensitive-fields.ts` 保守关键词判定：证件/身份证/护照/手机/电话/邮箱/email/地址/住址，命中显示徽标且不参与筛选隐藏，不打码不承诺完美识别）；不可识别区域写入前提示（消费 formSchema.unrecognizedRegions）】 |
| `task-result/` | 校验、预览、产物版本、历史和导出；展示本版本任务提示词快照【3.7 修订】；生成任务展示 MarkdownPreview 与 `.md` 导出，提供"重新执行"入口【3.5/3.6 追加】【阶段 8 增强：报告统计全指标（suggested/userModified/conflicts/risks 等对齐 spec §4.9 命名）+ 校验问题面板五类分组与字段定位；Excel 预览升级为读真实输出产物文件（`tasks:read-output-preview`，Main 读回矩阵 DTO，行列上限截断如实标注）；ProviderBinding 四元组/来源文件清单/分析版本展示；历史区块激活（TaskHistoryPanel 接 versionedArtifacts）+ 版本列表/切换查看 + 两版本对比（填表=字段级 diff，生成=markdown 并排）；来源材料区含"来源条目已删除"提示复用】 |
| `settings/` | Flask、Provider、上下文/文件能力和本地任务存储 |
| `library/` | 资料库列表、上传、标签筛选、名称搜索与删除确认；无任何分析入口【3.1 追加】 |
| `library-entry/` | 资料条目编辑：名称/描述/标签与只读文件信息；含条目不存在态【3.1 追加】 |

### 5.5 Renderer Features

| 目录 | 能力职责 |
|---|---|
| `session/` | 会话状态和表单校验，不保存密码 |
| `task-create/` | 草稿、任务名称、提交条件与资料库来源选择编排【3.2 追加】；任务类型切换、**任务提示词输入（生成任务必填校验 + 长度上限，填表任务选填）**【3.8 修订】与重新执行编辑编排【3.5/3.6/3.7 修订】 |
| `task-files/` | 文件选择结果、删除确认、读取状态和重复提示 |
| `context-capacity/` | 【已移除，2026-09】随容量门禁一并退役 |
| `task-progress/` | 轮询、取消、重试和状态路由 |
| `field-review/` | 字段接受、修改、冲突选择、缺失补充和来源抽屉 |
| `validation-report/` | 校验问题、统计、版本和报告展示 |
| `library/` | 上传结果、重复提示、元数据编辑和标签筛选状态【3.1 追加】 |

### 5.6 Shared Contracts

`src/shared/contracts/` 是 Main、Preload、Renderer 之间 DTO 和 Zod Schema 的唯一来源。只保存可序列化的纯 TypeScript 定义，不依赖 Electron、Node.js、React 或数据库。

必须覆盖：

- Session；
- TaskFile；
- FormSchema；
- ContextBudget；
- FillTaskState；
- FieldDecision/SourceReference；
- ValidationReport；
- ProviderDescriptor；
- EasyFillError；
- LibraryEntry/LibraryQuery/LibraryUpdateInput【3.1 追加】。

## 6. 页面与组件组织规则

### 6.1 Route View

所有 Router 可访问界面必须位于 `renderer/src/views/`，使用 kebab-case 目录名。

每个界面的 JSX、页面状态和页面级 Wrapper 必须直接写在 `views/[界面名称]/index.tsx`，不得增加同层 `TaskCreateView.tsx` 等转发文件。

只在当前界面使用的组件放入该界面的 `components/`；跨界面组件提升到公共 `components/`，复用业务逻辑放入 `features/`。

路由只能从目录入口导入，不得跨目录引用其他界面的内部文件。

生成任务不新增独立路由：复用任务域页面（`task-create` 类型切换、`task-progress`、`task-result` 的 Markdown 形态），由 `taskType` 驱动条件渲染——无目标表区块、结果区渲染 MarkdownPreview【3.7 修订】。

唯一授权例外（SSE 流式改造批次，2026-09-05）：进度页 `task-progress` 的 `GenerationStreamPanel` 直引 `task-result/components/MarkdownPreview`——实时预览与结果页必须同一渲染实现，避免两份 Markdown 展示漂移；若后续出现第三个消费方，应把该组件提升到公共 `components/`。

### 6.2 公共组件

建议公共组件：

```text
Button
AuthLayout
Dialog
Drawer
EmptyState
ErrorPanel
FileDropZone
FileReadStatusBadge
ContextBudgetBar
SourceFileRow
LoadingState
Pagination
SelectField
StatusBadge
TextField
```

组件归属核对（阶段 4 落地口径）：`SourceFileRow`（来源文件行：资料库回链徽标 / 已删条目提示条 / 副本缺失错误态三态渲染）为公共组件，创建页、重新执行编辑态与结果页跨界面消费【3.5/3.6 追加】；`PromptField` 归 `task-create` 私有、`MarkdownPreview` 归 `task-result` 私有（见 §5.4），不进公共清单。

功能图标统一使用 `lucide-react` 按需导入并显式设置尺寸和线宽。不得使用 Emoji、Unicode 特殊字符或英文字母冒充图标；状态圆点、必填星号和页码除外。

## 7. styled-components 与主题约束

`styled-components` 只属于 Renderer。Main、Preload 和 Shared 不得导入。

根节点只挂载一次：

```tsx
<ThemeProvider theme={easyFillTheme}>
  <GlobalStyle />
  <App />
</ThemeProvider>
```

规则：

- Token 来自 [`frontend/docs/style-guide.md`](../../frontend/docs/style-guide.md)，禁止组件内硬编码品牌色和状态色。
- `theme.ts` 只把 Token 组织成语义字段。
- 中文标题和正文共用无衬线字体栈。
- 每个页面或组件模块最多声明一个本地 styled component。
- 该组件必须命名为 `Wrapper`，并使用 `styled.div`。
- 标题、按钮、输入框、导航等使用语义 HTML，通过 `className` 在 Wrapper 内设置样式。
- 子元素类名使用 kebab-case 和 BEM 风格。
- 状态变化使用语义修饰类，不使用 styled props 隐藏业务条件。
- 不在 React 组件函数内部创建 styled component。
- `createGlobalStyle` 只用于 reset、字体、`body/#root` 和通用桌面行为。
- `styles/GlobalStyle.ts` 是唯一不受 Wrapper 命名约束的样式基础设施例外。
- 样式注入必须纳入 Electron CSP 测试，不得放宽脚本和资源策略。

示例：

```tsx
const Wrapper = styled.div`
  .file-row__status {
    color: ${({ theme }) => theme.colors.text.secondary};
  }

  .file-row__status--failed {
    color: ${({ theme }) => theme.colors.action.danger};
  }
`

export function FileRow({ failed }: { failed: boolean }) {
  return (
    <Wrapper>
      <span
        className={`file-row__status${failed ? ' file-row__status--failed' : ''}`}
      >
        {failed ? '读取失败' : '可用于分析'}
      </span>
    </Wrapper>
  )
}
```

## 8. 任务文件与直接上下文流水线

```text
选择目标 .xlsx
→ Main 复制到任务目录并计算 Hash
→ 构建 Form Schema 和写入白名单
→ 选择多份来源文档
→ Main 复制、计算 Hash、执行元数据级校验
→ 基于元数据粗估 Context Budget
→ 整批上传目标表、Form Schema 和全部来源文件到 Flask
→ Flask 逐文件调用 MarkItDown 适配【3.3 变更；容量复核已移除 2026-09】
→ Provider 直接分析
→ 接收并保存 FieldDecision / SourceReference
→ Renderer 处理风险字段并审核
→ Main 写入新 Excel
→ 校验、报告、预览和导出
```

流水线约束：

- 任一文件失败即阻止整批分析。
- 不得只提交成功文件。
- 不得自动生成摘要或相关片段。
- Provider 返回的目标 Range 必须属于本地 Form Schema 白名单。
- 重试必须复用相同 Analysis Version 的文件 Hash 集合。

阶段 6 冻结口径（2026-09-06，填表分析真实链路）：目标表与来源文件经 `POST /files` **同批**上传（整批上限 8 文件，来源至多 7 份）；Form Schema 由客户端构建后随 `POST /analyze` 请求提交（服务端复核，不信任自述）；分析经 SSE done 事件携带字段决策（填表流无 delta），Main 落五表后进入 `awaiting_user_input`/`awaiting_confirmation`；~~real 模式审核页"确认完成审核"后的写入动作显式提示「Excel 写入将在阶段 7 接入」（诚实过渡，不伪造成功）~~【阶段 7 接入真实写入，过渡码 WRITE_PENDING_PHASE7 退役】，mock 模式写入演示链路不变。

阶段 7 冻结口径（2026-09-06，人工审核与 Excel 写入真实链路）：real 模式 `confirmTask` = 门禁复核（阻断项 + 已有值覆盖确认勾选）→ `excel-writer` 写入新文件（同版本重试按输出 Hash 复用跳过重写）→ `POST /resume` 服务端收口（失败可重试、任务停留 `awaiting_confirmation`、本地输出保留）→ 产物登记（`output_excel` + `report`，报告沿用 `deriveFillReport`、校验清单如实为空——确定性校验属阶段 8）→ `filling` 瞬态 → `completed`；`validating` 状态保留给阶段 8 校验器本阶段不使用；写入失败统一码 `EXCEL_WRITE_FAILED`（retryable，mock write_failure 场景的 TASK_WRITE_FAILED 收敛至此码）；completed 后"直接重跑"入口解锁（改文件集/提示词经 restart_version 新版本完整重跑）。写入链路不走 IPC 新通道（preload 方法零增删），写入器只存在于 Main。

阶段 8 冻结口径（2026-09-07，校验、报告、历史与清理）：确认链路在写入成功后、产物登记前插入确定性校验序列——`fill-validator` 四类值规则（required/format/length/logic）+ write_consistency 读回核对 → issues 落 `validation_issue` 表并进报告（mock/real 双链路同一校验器，mock validation_failure 夹具双轨归一）→ 报告统计对齐 spec §4.9（suggested/userModified/conflicts 新命名、risks=issues 数、补 analysisVersion/sourceFiles/providerBinding）；`validating`/`filling` 均不落库（同步序列崩溃一致性优先）；校验 issue 不阻断完成（如实进报告，用户经既有"返回审核"链路修正后生成新产物版本）。历史与版本对比为只读查询（`tasks:list-versions`/`tasks:get-version-detail` 新 IPC，preload 43→47），报告按版本重算不回写；删除任务前经 `tasks:get-cleanup-summary` 展示本地副本/产物与服务端临时文件清理范围（不可达如实降级）。【阶段 8 修复轮补记（审查 B4 最小）：被重新执行清除决策的历史版本（有产物零决策）在版本详情页不渲染统计区（避免空决策的完成度 100% 误导）、以决策清除说明口径呈现，对比页在历史侧零决策时先说明新增字段仅表示当前版本有记录再看差异——决策快照是否随重跑保留属产品裁决待定】

## 9. IPC API 约束

公开形状：

```ts
window.easyfill = {
  system: { checkStartup, getDiagnostics, exportDiagnostics, copyText },
  auth: { register, login, logout, getSession, clearSession },
  tasks: {
    createDraft,
    // 阶段 2 服务端分页：入参 { filter?, page, pageSize }，出参 PagedResult<FillTaskState>
    list,
    get,
    setTargetFile,
    addSourceFiles,
    // 阶段 2.5【3.2 追加】：从本地资料库多选条目复制为来源材料（入参 entryId 列表）
    addSourceFilesFromLibrary,
    removeTaskFile,
    prepareFiles,
    analyze,
    cancel,
    retry,
    submitReview,
    confirm,
    reopenReview,
    export,
    delete,
    // SSE 流式改造批次（2026-09-05）：订阅生成流。watchGeneration 为 Renderer
    // invoke——返回运行中任务的流式快照 {task_id, phase, text, started_at} | null
    // onGenerationStream 为 Main→Renderer 单向推送（首个推送
    // 模式通道），负载 = SSE 事件 DTO 的 Zod 校验产物（generation-stream 契约，
    // snake_case 原样），返回解绑函数，页面 unmount 必须调用防泄漏。
    // 推送为全窗口广播（register-handlers 经 getAllWindows 转发），
    // Renderer 回调按 taskId 过滤归属任务。
    watchGeneration,
    onGenerationStream,
    // 阶段 8（校验、报告、历史与清理）：输出 Excel 产物真实预览矩阵（Main 读回，
    // 行列上限截断如实标注）；删除前清理范围摘要（本地计数 + 服务端临时文件状态，
    // remoteFiles=null 为 mock/不可达的如实降级）；历史版本列表与指定版本只读详情
    // （决策/issues/重算报告/产物/提示词快照，供两版本对比；零写路径）。
    // 公开方法 43→47。
    readOutputPreview,
    getCleanupSummary,
    listVersions,
    getVersionDetail
  },
  // 阶段 1.5 交付五方法；阶段 2 起入参 { tag?, keyword?, page, pageSize }，
  // 出参 PagedResult<LibraryEntry>（服务端筛选与分页）
  library: { addFiles, list, get, update, remove },
  // get 返回含 Main 计算的只读 localDataPath；update 输入仅 flaskBaseUrl/autoCheckUpdates
  settings: { get, update },
  provider: { getStatus }
}
```

约束：

- Channel 使用 `domain:action`，例如 `tasks:add-source-files`。
- 所有 Handler 在 Main 注册，对输入和输出执行 Zod 校验。
- Main 与 Preload 使用显式 `{ ok, data | error }` 信封。
- 返回值必须可结构化克隆，不返回类实例、Buffer 或数据库对象。
- 错误统一为 `{ code, message, retryable }`。
- `provider.getStatus` 只返回脱敏能力、健康和认证状态。
- `system.copyText` 只接受短文本，由 Main 调用 Electron 剪贴板。
- 文件选择方法不接收 Renderer 提供的任意路径。
- `export` 只能导出任务已登记的产物 ID。
- 推送模式（SSE 改造批次新增）：`tasks:generation-stream` 是 Main→Renderer 单向推送 Channel，Renderer 不可 invoke，只能经 `onGenerationStream` 注册回调；推送负载的完整 Zod 契约校验在 Main 侧（事件进入 StreamSession 前统一过 `generationStreamEventSchema`），sandbox Preload 边界只做手写结构守卫（taskId/event/id/data 外层形状，sandbox 禁第三方依赖、与 `isIpcResult` 同模式），形状不符记日志丢弃；SSE 消费（Authorization 头、心跳空闲超时、Last-Event-ID 重连）只在 Main 的 `backend-client` 完成，Renderer 永不直接触碰 HTTP。

## 10. Electron 安全约束

- `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`。
- Main、Preload、Renderer 分别配置入口和别名，不跨层导入运行时代码。
- 外部链接只允许 HTTPS 白名单。
- 文件访问限制在用户选择结果和应用任务目录。
- Renderer 不能提供任意 Provider URL、文件路径、IPC Channel 或目标 Range。
- 只有 `VITE_` 前缀变量可能进入 Renderer，因此 Secret 不得使用该前缀。
- 原生依赖纳入生产打包和双平台测试。

## 11. 页面路由

```text
/startup
/register
/login
/tasks
/tasks/new
/tasks/:taskId/progress
/tasks/:taskId/resolve
/tasks/:taskId/review
/tasks/:taskId/result
/library
/library/:entryId
/settings
```

除启动、注册和登录外均经过会话守卫。登录成功默认进入 `/tasks`。Token 失效时保留本地任务草稿，清理会话并跳转登录。

旧知识库的 `/library` 与 `/library/:fileId` 路由在资料库页面上线前仍跳转到任务列表；阶段 1.5 交付资料库前端 Mock 后，`/library` 变为真实列表页、`/library/:entryId` 为条目编辑页，`LegacyLibraryRedirect` 随之退役（旧 `fileId` 不做迁移映射，按条目不存在处理）【3.1 追加】。

## 12. 状态管理原则

- 远程状态：Flask 工作流、Provider 请求和检查点。
- 本地持久状态：任务、文件、Form Schema、字段结果、历史和产物。
- 页面临时状态：筛选、表单草稿、抽屉和展开项。
- Provider 能力：以脱敏 Descriptor 为服务端事实来源，按能力版本缓存。
- 不建立包含全部数据的万能全局 Store。
- 任务轮询与文件读取必须可取消并避免重复请求（容量检查已移除）。

## 13. 测试要求

- Shared：TaskFile、ContextBudget、TaskState、FieldDecision 和错误 Schema。
- Preload：每个方法只调用指定 Channel，不能注入任意路径或 Channel。
- Main：任务目录、Hash、元数据级校验、Form Schema 和写入白名单（容量粗估已移除）。
- Renderer：文件空状态、读取失败、风险处理和审核。
- E2E：完整闭环、材料移除、文件损坏、AI 超时、Token 过期、写入失败和导出失败。
- 安全：Renderer 无 Node/文件/数据库/Provider 直接访问，日志和构建产物无 Secret。

## 14. MVP 验收

- Renderer 无 Node、文件、数据库和 Provider 直接访问。
- 页面和组件符合单 Wrapper、BEM 类名、Theme Token 和 lucide 图标规则。
- 任务创建页支持一张目标表和多份来源文件。
- 每个文件展示读取状态和预计上下文占用。
- Context Budget 超限时分析按钮禁用，且不产生部分分析。
- 单张 `.xlsx` 可进入进度、风险处理、审核和结果页。
- Conflict、Missing、Inferred 有明确交互和来源查看。
- 输出、报告和历史版本通过类型化 Preload API 完成。
- 现行导航和 API 中不存在资料库或知识回写入口。
- `typecheck`、`lint`、`test`、`test:e2e`、`build` 通过。
- Windows 与 macOS 安装包完成核心链路冒烟测试。

## 15. 官方依据

- [electron-vite Guide](https://electron-vite.org/guide/)
- [Electron Context Isolation](https://www.electronjs.org/docs/latest/tutorial/context-isolation)
- [Electron Security](https://www.electronjs.org/docs/latest/tutorial/security)
- [Electron Process Model](https://www.electronjs.org/docs/latest/tutorial/process-model)
- [styled-components Documentation](https://styled-components.com/docs)

## 当前运行契约（2026-10-28：单一真实后端）

本节覆盖下文历史阶段的 Mock/real 双模式约定。生产客户端仅连接 `flaskBaseUrl`，不再提供模式类型、设置字段或模拟执行开关；测试替身只属于测试依赖。

- Main 的 `client-settings.ts` 管理正式默认值和优先级：显式 `EASYFILL_FLASK_BASE_URL` > app_meta 已校验公开配置 > `http://127.0.0.1:5000`；公开配置仅含 URL 和自动更新设置。URL 校验（完整 HTTP(S)、拒绝内嵌凭据、长度上限 2048）由 `shared/contracts/settings.ts` 导出的 schema 与常量统一，Renderer 预检和 Main 解析同源。
- `task-state.ts` 承载步骤、Hash、审核状态及草稿派生等纯计算，真实绑定必须显式传入，不能从演示夹具补造。新草稿先获得真实 Descriptor，再在一个本地事务创建任务和初始版本；执行绑定取自服务器。历史模型不改写。
- AppSettings / 更新 DTO 删除 `backendConnection`；旧模式变量不再读取。保持现有 IPC 白名单和运行时校验，不新增匿名设置读写权限。
- 切换 URL 时先隔离旧任务流、清除旧 Token 与会话，再启用新地址；旧 Token 不发往新服务器。仅复制、编辑未保存文本或修改自动更新不登出。
- 设置页保留可编辑和粘贴的服务器地址，经 `system.copyText` 复制当前可见值，独立展示复制反馈；移除运行模式与“直接分析能力”网格，底层能力 DTO 和业务安全规则保留。
- Provider、模型和健康状态以服务器脱敏响应为准；设置、Provider、诊断独立加载，后端不可达不隐藏已登录用户的地址配置。
- 重新执行受服务端版本语义约束：createTask 以（clientTaskId、fileSetHash、promptHash）幂等，输入未变化时命中既有远端任务且版本不变——completed/failed/cancelled/analyzed 等无法原地续跑的状态会在 prepare 早期被 `TASK_RERUN_INPUT_UNCHANGED` 拦截并就地提示修改输入（任务保持 draft），改文件或提示词后才创建新版本重跑。
- 后端测试 Provider、Vitest 替身、隔离 MySQL 的真实 HTTP E2E 仍可使用；它们不是客户端运行模式。
