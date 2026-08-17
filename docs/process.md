# 项目开发进度

> 更新日期：2026-08-18
> 当前阶段：阶段 1 已完成，准备进入阶段 2
> 软件名称：易填通

## 1. 总体进度

| 阶段   | 目标                                      | 当前状态                               |
| ------ | ----------------------------------------- | -------------------------------------- |
| 阶段 1 | Electron 安全骨架与完整前端 Mock          | **已完成（14/14）**                    |
| 阶段 2 | SQLite、文件目录与本地资料库              | 未开始                                 |
| 阶段 3 | 五类资料结构解析与三层检索                | 未开始                                 |
| 阶段 4 | Form Schema、Flask、LangGraph 与 Provider | 未开始                                 |
| 阶段 5 | 人工审核与真实 Excel 写入                 | 未开始                                 |
| 阶段 6 | 校验、报告、历史与 Fact 回写              | 未开始                                 |
| 阶段 7 | 双平台联调与比赛发布                      | 未开始；已提前建立 Mock E2E 和打包配置 |

当前代码可以在不依赖数据库、Flask、真实文件解析或外部 AI 的情况下，完整演示“登录 → 资料库 → 风险处理 → 审核 → 结果 → 回写”的前端流程。

## 2. 已完成内容

### Electron 与安全边界

- Main、Preload、Renderer、Shared 分层已经建立。
- 启用 `contextIsolation` 和 sandbox，关闭 Node 集成。
- Renderer 只能通过固定 `window.easyfill` API 调用 Main；IPC 输入、输出使用 Zod 校验。
- 已限制导航、新窗口、WebView、权限申请和 Renderer 剪贴板访问。

### 前端页面与交互

- 完成启动、注册、登录、资料库、资料详情、任务列表、新建任务、进度、风险处理、填写审核、结果和设置页面。
- 完成 Conflict、Missing、Inferred 字段处理及来源追溯。
- 完成资料搜索、筛选、分页、Hash 复用提示、资料组、删除和重新解析交互。
- 完成结果预览、四类校验提示、逐项知识回写、v1/v2 产物版本和任务操作历史。
- AI 服务不可用时仍允许浏览本地资料，并禁用所有新建任务入口。

### 品牌与桌面运行

- 软件显示名称已统一为“易填通”。
- 圆角透明 Logo 已用于启动页、鉴权页、工作台、应用窗口、任务栏、macOS Dock 和打包配置。
- 已配置 Windows、macOS、Linux 构建入口；内部 `appId` 和 npm 包名继续保留 `easyfill`，避免后续升级标识变化。

### 测试与质量门禁

- TypeScript 类型检查通过。
- ESLint 检查通过。
- Vitest：9 个测试文件、41 项测试通过。
- 生产构建和 Preload 沙箱依赖检查通过。
- Playwright Electron E2E：2 项通过，覆盖核心填表闭环和 AI 离线禁用。
- macOS ARM64 无签名目录打包通过，产物名称和 `CFBundleName` 均为“易填通”，并成功生成 `icon.icns`。

## 3. 当前 Mock 边界

以下界面和契约已经存在，但数据或行为仍为确定性 Mock：

- 注册、登录、会话和 Token 失效。
- 资料导入、Hash、解析状态、DocumentUnit、Fact、FTS 和 Vector 状态。
- 任务分析进度、Provider 调用、字段候选和错误场景。
- Excel 预览、结果导出、知识回写、诊断导出和任务历史。

阶段 1 没有实现 SQLite、真实文件复制、PDF/Word/Excel/TXT/图片解析、OCR、Flask、JWT、LangGraph、百炼调用或真实 Excel 写入。界面中的“导入”“导出”和“回写”不能当作生产能力使用。

## 4. 下一阶段工作

下一步进入[阶段 2：客户端数据库与本地资料库](./steps/02-local-knowledge-base.md)，建议顺序如下：

1. 冻结 SQLite Schema、迁移版本和事务规则。
2. 实现应用管理目录、文件复制、类型校验和内容 Hash。
3. 实现资料、分组、DocumentUnit、Fact、任务及产物仓储。
4. 将资料库和任务列表从 `MockEasyFillService` 切换到真实 Main Service。
5. 增加数据库迁移、Hash 复用、删除级联和损坏恢复测试。

阶段 2 开始前不要修改已冻结的 Renderer API 形状；如确需调整，必须同步更新 Shared Schema、Preload、Main Handler、测试和[前端骨架说明](./architecture/frontend-structure.md)。

## 5. 常用验证命令

在 `frontend/` 目录执行：

```bash
npm run typecheck
npm run lint
npm test
npm run test:e2e
npm run build
```

阶段 1 的详细任务记录见[阶段 1 前端开发计划](./plans/20260816235845-阶段1前端开发计划.md)。完整 MVP 范围以[MVP 功能清单](./MVP功能清单.md)和[产品需求文档](./PRD.md)为准。
