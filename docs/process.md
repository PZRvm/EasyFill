# 项目开发进度

> 更新日期：2026-10-28
>
> 当前阶段：阶段 9 联调子任务“前端真实后端收敛与模型信息同步”**已完成**（前端 918 测试 / E2E 25 全绿、真实百炼 qwen3.8-flash 生成与填表导出冒烟通过、五项质量门禁通过、八项审查 0 阻塞闭环）；双平台安装包发布等其余阶段 9 门禁待办。
>
> 软件名称：易填通

## 1. 当前产品基线

EasyFill 当前只做智能填表：

```text
一张目标 .xlsx + 多份来源文档
→ 完整读取（上下文容量检查已移除，2026-09）
→ 全部材料进入同一个模型上下文
→ 字段建议、来源和风险状态
→ 人工审核
→ 新 Excel、校验、报告和导出
```

不再建设跨任务知识库：不生成 DocumentUnit、Fact、FTS、向量索引、RAG 或知识回写。历史任务只用于复现原任务，不向新任务提供答案。2026-09-01（PRD 3.1）追加本地资料库（仅元数据）：只做上传、命名、描述、标签、筛选和删除，不读取内容、不参与分析，落阶段 2 实施。

## 2. 阶段状态

| 阶段     | 目标                                        | 当前状态                                                                |
| -------- | ------------------------------------------- | ----------------------------------------------------------------------- |
| 范围同步 | PRD、清单、规格、架构、阶段、步骤和界面文档 | **已完成**                                                              |
| 阶段 1   | 安全骨架、鉴权与新任务流程 Mock             | **已完成**；五条质量命令全过，E2E 7 项覆盖成功与失败路径，finish review ship |
| 阶段 1.5 | 本地资料库前端（Mock）                       | **已完成**（2026-09-01）；契约/六域 IPC/两页面/导航三项，E2E 闭环与 finish review ship |
| 阶段 2   | 客户端任务存储、文件生命周期与本地资料库存储  | **已完成**（2026-09-02）；SQLite 15 表 + 迁移器、真实文件副本与对话框、服务端分页、E2E 10 项含重启持久化，finish review 修复轮闭环 |
| 阶段 2.5 | 任务来源材料接入本地资料库（PRD 3.2）        | **已完成**（2026-09-02）；显式复制语义、选择器与 IPC、E2E 11 项，审查 6 项修复闭环 |
| 阶段 3   | 后端骨架与整体数据库设计【3.4 变更】         | **已完成**（2026-09-02）；Flask 骨架 + 7 表迁移底座 + /api/health + ER 图 + 接口文档，101 后端测试全绿，审查 4 中 8 低全部处置 |
| 阶段 4   | 数据库 v2 迁移与新增页面 Mock（双库 task_type/prompt/prompt_hash/markdown + 任务类型/提示词/重执行/韧性）【3.6/3.9 重排】 | **已完成**（2026-09-03）；客户端 002 + 服务端 Alembic 002 双库迁移（含迁移器外键窗口）、任务类型二选一与 PromptField、Markdown 结果页、重新执行编辑态（复用创建页 resume）、韧性三态 SourceFileRow 公共组件与三个新 IPC 通道，前端 457 / 后端 107 单测与 E2E 14 项（core-flow 11 + generation-flow 3）全绿 |
| 阶段 5   | Flask 鉴权、文件适配、Provider 与生成任务（填表分析后移）【3.6/3.10 重排】 | **已完成**（2026-09-04）；鉴权+任务六端点+MarkItDown 适配+容量精算+Provider（Mock/百炼/School 占位）+LangGraph 生成工作流+前端真实链路（E2E 起真实 Flask），后端 446 / 前端 523 / E2E 14 全绿，Apifox 11 端点 + 3 场景 37 断言实跑全绿 |
| 阶段 6   | 填表任务后端接入：Form Schema 与直接分析（生成链路已并入阶段 5）【3.6/3.10 重排】 | **已完成**（2026-09-06）；双端契约冻结 + 客户端读表构建 Form Schema + analyze 202/SSE 决策推送 + 四状态校验器 + 前端 real 编排（决策写五表、恢复对账、诚实过渡），后端 641 / 前端 628 / E2E 20 全绿，Apifox 场景 8710607 实跑 0 失败，真实百炼场景1全量冒烟通过 |
| 阶段 7   | 人工审核与 Excel 写入（原阶段 5）【3.6 重排】 | **已完成**（2026-09-07）；审核页收尾（已有值覆盖确认勾选门禁+留痕/敏感字段徽标/不可识别区域提示）、excel-writer 写入器（白名单左上格/类型转换/样式保留/原件不变/同格查重）、服务端 `POST /resume` 收口（analyzed→completed + user_input 检查点首写方）、real 确认真实链路（写入→resume→产物登记→completed，失败保留可重试/同版本幂等复用）、结果页真实导出与 completed 重跑入口（form_fill 专属）、`validate` 端点退役裁决；后端 701 / 前端 734 / E2E 22（form-fill 5）全绿，Apifox resume 端点 + 场景 8710959 实跑 29 断言 0 失败 + 既有 6 场景回归 121 断言 0 失败，真实百炼全链路冒烟通过；审查 0 高 1 中 9 低（4 项当日修复，M1 等转清单阶段 8 处理） |
| 阶段 8   | 校验、报告、历史与清理（原阶段 6）【3.6 重排】 | **已完成**（2026-09-08，详见正文批次记录；旧头部"阶段 7 完成"表述已由本表与正文修正） |
| 阶段 9   | 双平台联调与比赛发布（原阶段 7）【3.6 重排】 | 进行中；联调子任务"前端真实后端收敛与模型信息同步"已完成（客户端去 Mock 模式、真实百炼 qwen3.8-flash、E2E 真实 Flask/MySQL），双平台安装包发布待办 |

## 3. 已完成且可复用的工程基础

### Electron 与安全边界

- Main、Preload、Renderer、Shared 分层已经建立。
- 已启用 `contextIsolation` 和 sandbox，关闭 Node 集成。
- Renderer 只通过固定 `window.easyfill` API 调用 Main；IPC 输入、输出使用 Zod 校验。
- 已限制导航、新窗口、WebView、权限申请和 Renderer 剪贴板访问。

### 前端基础设施

- 已有启动、注册、登录、任务、风险处理、审核、结果和设置页面骨架。
- 已有 Conflict、Missing、Inferred 交互和来源展示基础。
- 已有结果预览、校验提示、产物版本和任务操作历史 Mock。
- 已有 AppShell、主题、公共组件、路由守卫和统一错误。

### 品牌与桌面运行

- 软件显示名称统一为“易填通”。
- Logo 已用于启动页、鉴权页、工作台、窗口、任务栏、Dock 和打包配置。
- 已配置 Windows、macOS、Linux 构建入口；内部 `appId` 和 npm 包名保留 `easyfill`。

### 历史测试记录

- TypeScript、ESLint、Vitest 和生产构建曾通过。
- 历史记录：9 个 Vitest 文件、41 项测试通过。
- 历史 Playwright Electron E2E：2 项通过。
- macOS ARM64 无签名目录打包曾通过。

这些记录证明安全骨架和旧 Mock 基线当时可运行，不代表新的直接上下文业务已经实现。迁移后必须重新运行全部验证。

## 4. 已退出现行范围的旧 Mock

阶段 1 曾按旧需求实现以下 Mock，它们已在本次迁移中全部删除（保留旧 URL 迁移提示）：

- 资料库和资料详情页面、导航及 DTO；
- 文档结构单元、结构化事实和索引状态展示；
- Fact/全文/向量检索分析阶段；
- “只发送命中片段”的数据边界文案；
- 知识回写弹层、API 和结果页入口；
- 登录后进入资料库和 AI 离线时浏览资料库的路由逻辑。

不得把这些旧 Mock 当作现行产品验收内容。

## 5. 下一阶段工作

阶段 1 已于 2026-09-01 验收完成：用户可在纯 Mock 环境走完"登录 → 任务文件 → 容量检查 → 直接分析 → 风险处理 → 审核 → 结果与导出"；旧资料库/检索/回写代码与文案已全部退役。实施记录见 [notes/plans/20260901010714-阶段1安全骨架与直接上下文Mock迁移开发计划.md](../notes/plans/20260901010714-阶段1安全骨架与直接上下文Mock迁移开发计划.md)。

阶段 1.5 已于 2026-09-01 验收完成：资料库契约、六域 library IPC、/library 与 /library/:entryId 页面、三项导航与 LegacyLibraryRedirect 退役全部落地；用户可在纯 Mock 环境完成上传、重复提示、筛选、搜索、编辑、删除闭环，页面无任何分析入口。实施记录见 [notes/plans/20260901160102-阶段1.5资料库前端Mock开发计划.md](../notes/plans/20260901160102-阶段1.5资料库前端Mock开发计划.md)。

2026-09-01 追加交付列表分页（[计划](../notes/plans/20260901221926-任务与资料库分页开发计划.md)）：任务列表与资料库接入共享 Pagination 组件（每页 5/10/20 默认 20、四图标翻页按钮禁用逻辑、页码计数、筛选重置与删除钳制）；客户端分页不改 IPC，阶段 2 迁移服务端分页；期间修复 TaskList 卡片描边 CSS 语法错误。

阶段 2 已于 2026-09-02 验收完成（[计划](../notes/plans/20260902013945-阶段2客户端存储与文件生命周期开发计划.md)）：任务域与资料库域由内存 Mock 替换为本地 SQLite（better-sqlite3，15 表 + 可回滚迁移器 + 聚合仓储）与应用管理目录下的真实文件副本（复制、SHA-256、相对引用、删除清理）；`mock-easyfill-service` 退役拆分为 `easyfill-service` + `library-service` + `analysis-mock-engine`（场景与文件名标记注入保留至阶段 4）；真实系统文件对话框（取消返回 `FILE_SELECTION_CANCELLED`）；`tasks.list`/`library.list` 服务端分页与筛选、客户端切片双轨归零；startup/system/provider/settings 契约双轨清零；E2E 改造为真实文件选择 + userData 隔离并新增重启持久化用例（10 项）。审查修复轮处置 0 高 / 2 中 / 6 低（[清单](../notes/review-todo/20260902051253-阶段2客户端存储与文件生命周期.md)）：删除事务重构为"事务外物化清理"、空文件口径统一 FILE_EMPTY、导出降级与清理可观测等；两条低危（file-store-kit 去重、tasks.count 契约）转阶段 3。阶段 1.5 遗留的禁用态主操作底色视觉小项仍未处理。

阶段 2.5 已于 2026-09-02 验收完成（[计划](../notes/plans/20260902112824-任务来源材料接入本地资料库开发计划.md)、[需求](./steps/02.5-library-task-source.md)）：按 PRD §14 流程以【3.2 追加】开放"从资料库选取来源材料"——任务创建页新增资料库选择器（搜索/标签/分页/多选/空库引导），Main 把选中条目受控副本复制为任务来源文件（fileName 条目名快照、按 Hash 与系统文件交叉去重、批次中途失败回收）；两表保持零外键零引用、资料库页仍无分析入口；8 类基准文档同步、rg 清点归零。审查（[清单](../notes/review-todo/20260902123753-阶段2.5资料库来源材料.md)）0 高 / 1 中 / 7 低：6 项已修复（批次孤儿回收、ENOENT 转译、重复归一、错误码登记等），2 项结构性低危（UI 辅助复刻、hook 成功路径收敛）转阶段 3 与 file-store-kit 合并跟踪。

2026-09-02 排期重排（【3.4 变更】）：阶段 3 不再包含文件适配，改为交付 Flask 后端骨架与整体数据库设计（后端表结构、可回滚迁移、统一错误契约、健康检查与测试底座）；来源文件适配（MarkItDown）、Form Schema 与 Context Budget 移入阶段 4，阶段 4 从用户鉴权开始。此前同日的 PRD 3.3 职责重划（适配为后端逐文件 MarkItDown、客户端不解析来源内容）继续有效【3.3 变更】。原登记“转阶段 3”的四条前端低危项（file-store-kit 去重、tasks.count 契约、UI 辅助复刻、hook 成功路径收敛）随本次重排改挂阶段 4 客户端侧任务。

阶段 3 已于 2026-09-02 验收完成（[计划](../notes/plans/20260902154623-阶段3后端骨架与数据库设计开发计划.md)）：Flask 应用工厂（统一 `{data,error,request_id}` 信封 + 请求 ID + 脱敏日志）、7 张服务端表 SQLAlchemy 模型 + Alembic 可回滚迁移（batch 模式、迁移连接关外键）、最小仓储与事务边界（with_transaction 唯一提交点、审计只追加）、`GET /api/health`（DB 探针 + 503 断连路径 + `HEALTH_CHECK_FAILED` 补登 spec §4.13）、`flask provider` CLI 与 `/api/provider/status` 占位、Secret fail-fast 与两库边界负向断言；交付整体 ER 图（客户端 15 表 + 服务端 7 表 mermaid 双图，表集合与迁移产出测试锁定；原 `docs/database/er-diagram.md`，2026-09-03 已合并入 database-design.md）与 `docs/api/`（README 通用约定 + 全 API 索引 + health 契约）。审查（[清单](../notes/review-todo/20260902175755-阶段3后端骨架与数据库设计.md)）0 高 / 4 中 / 8 低：M1—M4 与 L1—L7 修复或处置（python-dotenv 显式装载 .env、health engine 创建异常归一 503、迁移 FK 约定入库文档、归属校验归属层声明），L8 转阶段 4。工程裁决：venv + requirements.txt（Flask 3.1.3 / SQLAlchemy 2.0.52 / Alembic 1.19.1 / pydantic 2.13.5 / pytest 9.1.1 / ruff 0.16.5）、模块直挂 `src/`、AI 目录收拢 `src/agent/`、`src/api/` 按模块纵向切分。前端零改动，五条命令复跑全绿（351 单测 + 11 E2E + build）。

2026-09-02（PRD 3.6）追加任务说明、重新执行与资料库删除韧性，并按用户裁决重排未执行阶段：新[阶段 4 = 新增页面与交互 Mock](./steps/04-task-type-pages-mock.md)（3.5/3.6 全部前端面，Mock 闭环）；原阶段 4→[5](./steps/05-generation-task-backend.md)（鉴权与分析底座，承接后端审查遗留：越权守卫、状态机方向校验、生产启动入口）、原 4.5→[6](./steps/06-direct-context-analysis.md)（后端任务接入，前端已 Mock）、原 5→7、6→8、7→9；四条前端低危项随新阶段 4 一并处理。历史记录（notes/、已完成计划）中的旧阶段编号按此映射解读【3.6 重排】。

2026-09-03（PRD 3.7/3.8）任务说明正名为**任务提示词**（本质是提供给 AI 的提示词、与上传文件同为模型核心输入）并修正必填范围（生成任务必填、填表任务选填）；界面草图（§5.4 提示词区块与任务类型）、前端骨架、数据库说明（含 ER 图合并为单一文档、`analysis_version.prompt` 入字段表）、功能清单、规格（GEN-003/REX-001）、开发阶段与步骤路线均已同步【3.7/3.8 修订】。

2026-09-03（3.9 重排）双库 v2 数据库迁移（客户端 002 + 服务端 Alembic 002：task_type / prompt / prompt_hash / markdown 产物）自阶段 6 前移至阶段 4 一次落齐，阶段 5—9 零数据库结构变更【3.9 重排】。

阶段 4 已于 2026-09-03 验收完成（[计划](../notes/plans/20260903012507-阶段4数据库v2迁移与任务类型页面Mock开发计划.md)、[需求](./steps/04-task-type-pages-mock.md)）：双库 v2 迁移一次落齐——客户端 `002-task-type-prompt`（`fill_task.task_type` CHECK 默认 `form_fill` 回填、`analysis_version.prompt` 可空列、`task_artifact` CHECK 扩 `markdown`；迁移器新增外键窗口 + `foreign_key_check` 断言，v1 数据一字不丢）与服务端 `0002_remote_task_generation`（`remote_task.task_type` 默认 `form_fill` + `prompt_hash` 可空指纹列，models.py 对齐，upgrade/downgrade 往返测试）。页面层：创建页任务类型二选一 + PromptField（生成必填/填表选填、4000 字上限）；进度/结果页按 `taskType` 条件渲染，生成结果页含 MarkdownPreview（等宽原文预览）、复制与 `.md` 导出、版本历史；重新执行编辑态复用创建页 resume 形态（保存即新版本完整重跑，旧版本与产物保留可查）。韧性三态：`libraryOrigin` 经 `library_source_linked` 事件快照 + 组装时按 entryId 对照 `library_entry` 存在性计算（两域零跨引用），已删条目提示条与副本缺失文件级 FILE_MISSING 错误态无崩溃路径，SourceFileRow 提升为公共组件。新增 `tasks:update-prompt` / `tasks:start-rerun` / `tasks:read-artifact-content` 三个 IPC 通道（preload 白名单 37 方法）；服务层新增 TASK_PROMPT_REQUIRED、TASK_TYPE_MISMATCH、TASK_NOT_RERUNNABLE、TASK_ARTIFACT_NOT_READABLE、TASK_ARTIFACT_READ_FAILED 错误码。收尾波次（步骤 12）已交付 generation-flow E2E 3 项（生成闭环与重执行新版本、填表携带提示词回归、韧性三态）并全量通过：typecheck / lint / 单测 457 / E2E 14（含构建）/ 后端 ruff·format·pytest 107 全绿，重启持久化 E2E 证明在生成闭环用例内。

2026-09-03（3.9 对齐）阶段 5—9 的测试与验收内容按已交付的双库 v2 结构统一更新：各阶段明示零数据库结构变更与迁移回归项（客户端 001/002、服务端 Alembic 0001/0002 的全量重放、往返与表集合锁定测试）、生成/填表语义隔离负向断言（`task_type` CHECK、`prompt_hash` 指纹对幂等、五表不落行）、阶段 4 前端成果（任务类型二选一、PromptField、MarkdownPreview、重新执行编辑态、generation-flow E2E）真实化接线回归，并接入新测试约定（backend-structure §12：apifox-cli 同步 Apifox 项目 EasyFill/8789115 场景测试 + `notes/accept/` 手动验收文档，阶段 9 以场景测试全量通过作为接口层发布门禁）。

2026-09-03（3.10 重排）按用户裁决对调阶段 5/6 的交付顺序（生成式任务难度低于填表，先行交付）：**阶段 5 = Flask 鉴权、文件适配与生成任务**——公共底座（鉴权、逐文件 MarkItDown 适配、两级容量、Provider Registry/Mock/百炼）加生成工作流与 Markdown 产物真实闭环，前端 Mock 在此阶段切真实 API；**阶段 6 = 填表任务后端接入**——Form Schema、直接上下文分析与字段决策（四状态 + 来源引用），复用阶段 5 全部管线。两份步骤文档随内容更名：`05-direct-context-analysis.md` → `05-generation-task-backend.md`、`06-generation-task-backend.md` → `06-direct-context-analysis.md`；阶段 7—9 与数据库零结构变更口径不受影响，历史记录中的旧阶段语义按此映射解读【3.10 重排】。

阶段 5 已于 2026-09-04 验收完成（[计划](../notes/plans/20260903155919-阶段5鉴权文件适配与生成任务开发计划.md)、[需求](./steps/05-generation-task-backend.md)）：**鉴权与公共底座**——auth 三端点（PyJWT + Werkzeug 哈希 + auth_session 撤销 + 频控 + 统一文案不泄露存在性）、require_auth 装饰器、越权守卫与状态机方向校验（阶段 3 审查遗留清偿）；**适配与容量**——markitdown 逐文件适配（五类 Golden Files，png 无 OCR 走显式 FILE_UNREADABLE 诚实口径）+ 服务端精算（422 模型调用前阻断）；**Provider**——Registry 检查链/激活审计/失败回滚、Mock（复刻前端生成语义）、百炼（httpx OpenAI 兼容，MockTransport 零外呼）、School 占位、`/api/provider/status` 与 CLI 真实化（既有 12 项契约断言零回归）；**任务 API 与工作流**——六端点（幂等指纹对、TaskFileStore 内存+磁盘兜底零落库、multipart 能力校验）+ LangGraph 五节点生成工作流（四种失败注入正确节点阻断、协作取消、checkpoint 无原文无正文）；**前端真实链路**——backend-client/credential-store（safeStorage）/apis 三层、`backendConnection: mock|real` 设置、注册登录与生成全链路真实化（IPC 面与 DTO 契约零变更）、generation-flow E2E 改为 Flask 子进程夹具起真实后端（迁移+激活+健康就绪门）。质量：后端 446 / 前端 523 单测、E2E 14、build 全绿；零数据库结构变更（迁移重放与表集合锁定回归）；Apifox 11 端点同步 + 3 场景测试（鉴权链路/任务链路/错误守卫）实跑 37 断言 0 失败。检查点修复三项：激活 Provider 行 AttributeError（补激活路径回归测试）、旧测试服务端桩形漂移、目录型 ignore 断言。各波次手动验收文档见 notes/accept/（波次 1—7 共 9 份）；真实百炼冒烟列"需人工执行"（清单见波次 7 验收文档）。

2026-09-04（工程裁决：服务端数据库引擎切换）后端数据库由 SQLite 切换为 **MySQL 8.x**（InnoDB、utf8mb4、PyMySQL 驱动，连接经新增 `EASYFILL_DATABASE_URL` DSN 注入，`EASYFILL_DATABASE_PATH` 随实现批次退役）。理由：SQLite 整库单写并发锁，多客户端同时创建任务/写检查点与审计会出现 database is locked，MySQL 行级并发写满足需求。范围：**仅服务端**——客户端 Electron 本地库（better-sqlite3，15 表）单用户无并发写问题，保持不变；两库边界与"零共享表、零跨库外键"约定不变（database-design §8）。映射口径（database-design §3/§5 已同步改写）：主键 CHAR(36)、时间列 DATETIME naive 北京墙钟（口径不变）、JSON 列用原生 JSON 类型、`provider_config` 激活唯一性改"唯一索引 (provider_id, is_active) + 非激活行 NULL"（MySQL 无部分索引）；既有 Alembic 0001/0002 对 MySQL 全新库直接执行（batch 写法兼容），存量 SQLite 开发库不做数据迁移（无生产数据）。实现批次待执行（建议作为阶段 6 前置独立小批次）：引入 PyMySQL、config/db/alembic env 改造、测试夹具从临时 SQLite 文件改独立 MySQL 测试库（沿用"测试与验收同引擎同路径"原则）、E2E flask-backend 夹具与 .env.example 同步。本条推翻阶段 3 计划契约核对第 2 条"服务端采用 SQLite（单实例比赛部署零运维）"的引擎选择，其余（SQLAlchemy/Alembic/表结构/迁移纪律）继续有效。

服务端 MySQL 迁移批次已于 2026-09-04 验收完成（并入[阶段 5 计划](../notes/plans/20260903155919-阶段5鉴权文件适配与生成任务开发计划.md)第二部分）：PyMySQL 1.2.0 + `EASYFILL_DATABASE_URL` 唯一连接来源（fail-fast）；db.py DSN 化（pool_pre_ping/recycle，SQLite PRAGMA 特例移除）；Alembic 基线重置（0001 按 MySQL 口径首次发布：is_active 可空 + `(provider_id, is_active)` 唯一索引，downgrade 改 DROP TABLE 连带回收——MySQL 1553 陷阱）；测试基建全量切 MySQL（pytest 每用例建/删 `easyfill_test_<uuid>`，E2E 用 `easyfill_e2e_<ts>` 一次性库）；并发插入验收（8 线程 × 5 轮三表并发，零异常零丢失，连跑 3 次全绿）。回归：后端 453 / 前端 523 / E2E 14 / build 全绿，Apifox 3 场景 37 断言 0 失败，手工生成链路（注册→登录→创建→上传→容量→生成）在 MySQL 后端全通。**重要发现与处置**：用户 MySQL 实例中既存的 `easyfill` 库为原版项目遗留（alembic 0003、旧账号数据、schema 不同），本仓库不读写不删除，改用独立库 `easyfill_rebuild`（`CREATE DATABASE IF NOT EXISTS` 曾静默复用旧库名，场景首跑因 schema 不符暴露，未发生任何写入）。验收文档已并入 notes/accept/20260903155919-*（MySQL迁移前缀，5 份）。

阶段 6 已于 2026-09-06 验收完成（[计划](../notes/plans/20260906022553-阶段6填表任务后端接入开发计划.md)、[需求](./steps/06-direct-context-analysis.md)）：**双端契约**——analyze 触发/受理/决策/流事件 DTO 与三错误码冻结（`analysis-output-v1`），`model_dump(exclude_none=True)` 序列化与前端 optional-非-nullable Zod 对齐；**客户端读表**——form-schema 模块（exceljs 读工作簿 → `form-schema-v1` 白名单声明，场景1合成目标表黄金夹具）；**后端分析链路**——`POST /api/tasks/{id}/analyze` 202 受理（声明复核不信任客户端自述）→ LangGraph 四节点（复用 SSE 事件总线，填表流无 delta）→ Mock 确定性四状态夹具 → 独立纯函数校验器（ANL-005/006、DEC-002/003/005 全量规则，31 用例矩阵）→ analyzed 检查点（阶段 7 resume 终点）+ `GET analysis_result` 断线续传恢复通道 + 重启遗留 analyzing 批量收口；**前端 real 编排**——prepare 填表远程登记（目标表在前整批上传）→ analyzeTask 真实触发 → done 决策写五表 → 风险处理/填写审核 → 确认诚实过渡（「Excel 写入将在阶段 7 接入」信息条，final_value 冻结不伪造写入）→ 重新执行新版本（改提示词 → 服务端 restart_version）；**实测修复四缺陷**——Confirmed 决策终值提升（finalValue）、client_task_id 安装隔离（迁移 003 app_meta）、Mock 占位值约束归一、百炼 JSON 模式三处（Schema 随提示下发、超长截断含 anyOf 分支、retryable 违规单次重采样）。质量：后端 641 / 前端 628 单测、E2E 20（core 11 + generation 6 + form-fill 3，真实 Flask 子进程）、typecheck/lint/build 全绿；Apifox：analyze 端点 + GET 扩展 + SSE 双流口径同步，场景《阶段6-填表分析链路》（8710607）真实百炼 23 断言 0 失败，既有场景回归 0 失败；真实百炼冒烟：场景1全量（目标表 + 7 来源含 4 图多模态）23.4s 达风险处理页，Confirmed 决策带行级来源定位、持有证书正确引用图片来源、证件号码保守 Missing（不伪造）、个人简介 Inferred；验收截图经视觉复核无敏感明文（见 notes/accept/20260906022553-*）。

2026-09-06（风险字段 AI 草稿批次，计划 notes/plans/20260906175332-*）交付两项用户实测反馈：①风险处理页"信息缺失"字段新增「AI生成」——按用户裁决全链路 202 受理 + SSE 流式（与 generate/analyze 同形态：复用任务事件总线与六事件语法，delta 逐字推送草稿、done 携带权威文本），生成中输入框锁定只读、完成后可编辑、必须人工「保存内容」才成为决策（mock 与真实链路一致）；②创建页来源材料区新增 Provider 文件数上限动态说明（取 capabilities.maxFilesPerRequest，兜底中性文案），页头失实容量残留文案退役。关键裁决：analyzed 后服务端零材料留存的姿态不变——草稿材料由客户端本地副本 multipart 过境即弃；并发仲裁（同字段幂等/异字段 409）用 task_service 进程级登记表（meta 冻结无 field_id）；模型面输出与信封形状分离（FieldDraftModelOutput 只含 draft_text，信封服务端组装——真实百炼首跑暴露"要求模型回显 UUID"缺陷后修复）。质量：后端 673 / 前端 659 / E2E 20/20（AI 生成闭环）/ build 全绿；Apifox 新端点 511355192 + 场景《字段草稿生成（202受理+幂等）》（8710898）真实百炼 18 断言 0 失败、既有场景回归（8710607 首跑撞已知表格错位模型非确定性、重跑全过）；真实百炼冒烟（隔离 schema + 《个人信息与竞赛成果简表》+ 3 来源）：证件类型 Missing → AI生成流式锁定 → 完成可编辑（"居民身份证"，双源依据）→ 人工保存推进，截图经视觉复核无敏感明文。已知登记：8710607 用户真实错位表格的分析单次通过率仍受 qwen 契约遵从非确定性影响（单次重采样内建，重跑即过）。

阶段 7 已于 2026-09-07 验收完成（[计划](../notes/plans/20260906223145-阶段7人工审核与Excel写入开发计划.md)、[需求](./steps/07-human-review-excel-fill.md)）：**契约**——resume 请求/响应 DTO 双端冻结（`schema/resume.py` + `resumeAcceptedDataSchema`），spec §4.10 `validate` 服务端端点退役（确定性校验归阶段 8 客户端校验器，服务端无校验数据源）、错误码 EXCEL_WRITE_FAILED/WRITE_RANGE_FORBIDDEN 启用（客户端侧）、mock TASK_WRITE_FAILED 收敛。**审核页收尾**——已有值覆盖确认（旧值→新值清单 + 页级勾选门禁 + user_action 留痕，FRM-005）、敏感字段徽标（保守关键词判定恒显）、不可识别区域写入前提示（FRM-006）。**写入器**——`excel-writer/` 纯函数模块（exceljs load→白名单左上格写值→writeBuffer，两阶段复核零部分写入、merge 只写 master 格、类型转换对齐校验器口径、同格查重、原件字节结构上不可变）。**real 确认链路**——WRITE_PENDING_PHASE7 退役，确认=写入（确定性路径幂等落盘）→resume 服务端收口（analysis_version 取 GET 服务端权威值，E2E 抓出本地/服务端计数不一致缺陷后修复）→产物登记（output_excel+report）→completed；失败保留 awaiting_confirmation 可重试（值等价幂等复用跳过重写）；重开再确认 append 检查点。**服务端**——resume 端点（守卫链/幂等/append）+ analyzed→completed 唯一新增边 + resumed 检查点 user_input_json 首写方（载荷最小化，负向断言）。**结果页与重跑**——导出文案模式感知、产物清单过滤原始模板、completed 重跑入口恢复并收窄 form_fill 专属（生成维持用户移除反馈，generation-flow E2E 锁定）。质量：后端 701 / 前端 734 单测、E2E 22（form-fill 5：真实写入闭环+导出读回三重断言/completed 重跑/覆盖门禁）、build 全绿；零数据库结构变更（form_field 存储前缀化属存储形态修复）；Apifox：resume 端点 511368068 + 场景《阶段7-审核提交与任务收口》（8710959）实跑 29 断言 0 失败，既有 6 场景回归 121 断言 0 失败（8710607 目标表路径随用户桌面移动重指）；真实百炼全链路冒烟（qwen3.7-max：Confirmed 6/Missing 1 证件号码保守/Inferred 4，C3 姓名/C5 院校/C11 竞赛列表值落位，Merge 保留原件不变；冒烟抓出并修复 form_field 全局主键撞键缺陷）。审查（[清单](../notes/review-todo/20260907011852-阶段7人工审核与Excel写入.md)）0 高 1 中 9 低不阻塞：L1/L2/L5/L9 当日修复，M1（resume 两事务非原子）、user_action 下沉仓储、同 Provider 重复激活撞唯一索引（registry flush 时序）等转阶段 8 开头处理。验收文档见 notes/accept/20260906223145-*（8 份）。

阶段 8 已于 2026-09-08 验收完成（[计划](../notes/plans/20260907162043-阶段8校验报告历史与清理开发计划.md)、[需求](./steps/08-validation-history-cleanup.md)）：**契约**——报告统计对齐 spec §4.9（suggested/userModified/conflicts 新命名、risks=校验 issues 数、补 analysisVersion/sourceFiles/providerBinding，报告读回派生无兼容负担）+ 四个新 IPC 双端冻结（preload 43→47：输出预览矩阵/删除清理摘要/版本列表/版本详情）。**确定性校验器**——fill-validator 纯函数模块五类规则（required/format/length/logic/write_consistency），dataType 解析与写入器 convertFinalValue 同源（共享 parseFinalValue）、值等价判定抽 compare-cell-value 公共函数（幂等复用与写一致性核对同源）；confirm 链路写入成功后 resume 前执行四类值规则 + 磁盘读回写一致性核对，issue 不阻断完成（启发式恒 warning）、validating 不落库；mock validation_failure 夹具双轨归一为真实校验器检出。**结果页收尾**——统计全指标、校验面板五类徽标与字段定位、Excel 预览升级为读真实输出产物（200×40 截断如实标注）、Provider/来源清单/分析版本上下文面板。**历史与版本**——版本记录区块 + 历史版本只读查看 + 两版本对比（填表字段级 diff/生成 markdown 并排），对比与切换零写路径。**删除与隔离**——删除入口+确认对话框清理范围三态（本地计数+服务端 temporary_files）；新任务隔离 fetch 桩层负向断言 + E2E 零旧任务痕迹。**服务端台账**——provider_temporary_file 首个生产写入方（temporary_file_service：上传登记 pending/终态统一清理 deleted/启动过期扫描 expired/失败 failed 可重试），GET /tasks/{id} 附加脱敏 temporary_files 摘要，零结构变更。质量：后端 738（+25）/前端 908（+159）/E2E 25（22+3）/build 全绿；零数据库结构变更（迁移重放与表集合锁定回归）；Apifox：GET temporary_files 同步 + 新场景《阶段8-临时文件生命周期与历史查询》（8714443）隔离库实跑 28 断言 0 失败 + 模型无关 5 场景回归 83 断言 0 失败——6 个百炼内容场景原因免费额度耗尽列需人工执行，**2026-09-08 随模型切换 qwen3.7-flash（max 额度耗尽、flash 额度可用）已在隔离库补跑全绿（合计 105 断言 0 失败；其中 8709565 场景自身编辑残留修复：上传步骤按提示词对齐 2 份材料、受理后状态断言改 generating；两处目标表路径因用户移动文件按现存位置恢复副本；同日 flash 免费额度亦耗尽，模型再切 **qwen3.7-flash-2026-07-15**（带日期快照版，探针 200、开发库重激活，.env 口径）**。审查（[清单](../notes/review-todo/20260908012024-阶段8校验报告历史与清理.md)）0 高 0 中 10 低：L1/B2/B3 当日修复；**两项待用户裁决**——①startRerun 会清空旧活动版本行决策（阶段 4—6 既有语义，真实重跑数据的历史版本只剩产物与提示词快照，是否保决策快照属产品变更）②mock 演示链路对合法 xlsx 原件的 write_consistency error 文案口径；R1—R3（台账并发窄窗口，可自愈）与 D1/D2（重复代码收敛）转后续修复轮。验收文档见 notes/accept/20260907162043-*（7 份）。

下一步进入[阶段 9：集成与发布](./steps/09-integration-release.md)。

## 6. 常用验证命令

在 `frontend/` 目录执行：

```bash
npm run typecheck
npm run lint
npm test
npm run test:e2e
npm run build
```

历史阶段 1 记录见[阶段 1 前端开发计划](./plans/20260816235845-阶段1前端开发计划.md)。当前范围以 [PRD](./PRD.md)、[MVP 功能清单](./MVP功能清单.md)和[设计规格](./spec-design-easyfill-mvp.md)为准。

### 2026-09-05 容量门禁整体退役（产品决策）

按用户裁决移除"准备文件并检查容量"步骤与全部容量门禁（理由：目标模型 1M 上下文，超限概率可忽略；图片类材料不做 OCR，无法产出可估算文本，容量门禁会永久阻断含图片任务）。变更范围：

- **后端**：LangGraph 生成工作流五节点改四节点（删 verify_context_budget）；capacity-check 端点、capacity_service、schema/budget、CONTEXT_CAPACITY_EXCEEDED 错误码、capacity_checked 状态全部删除（状态机 created → files_received → generating）；图片类（png/jpeg）适配改为显式占位文本通过（不做 OCR、不阻断）；适配挪入生成 try 保护（失败转 failed 不再卡 generating）。
- **前端**：ContextBudget 契约/checking_context 状态/checkCapacity IPC（37 个公开方法）删除；任务创建页移除容量面板与准备按钮，"开始分析/开始生成"为一键动作（名称/提示词落库 → 文件准备 → 分析/生成）；填表步骤 6→5、生成步骤 4→3（删复核容量步骤）；analysis_version 容量事实列退役（列保留恒写 0/unknown，兼容既有迁移）；旧快照读回归一（contextBudget 剔除、checking_context → draft）；context_exceeded Mock 场景删除；draft 状态纳入可取消（保持取消→重试恢复路径）。
- **质量**：后端 415 / 前端 522 单测、E2E 14、typecheck/lint 全绿；PRD/MVP 清单/spec/骨架文档/数据库设计/steps 已同步修订。
- **Apifox**：capacity-check 端点删除与场景更新见当次同步记录。

### 2026-09-05 百炼多模态扩展（图片进入模型上下文）

容量门禁移除后，按用户需求让图片材料真正被模型"看到"（非 OCR 预处理）。核实：qwen3.6/3.7/3.8 系列为原生多模态，百炼 OpenAI 兼容端点直接接受 `image_url`（base64 data URL）内容分片（官方视觉文档示例即用 qwen3.8-max/qwen3.7-plus 传图）。变更：

- `bailian.py`：能力位 `image_input=True`；`structured_generate` 检测 `payload.images`（file_name + base64 data URL）时用户消息改为多模态 content 分片数组（文本在前、图片随后），纯文本载荷保持字符串不变；模型 ID 经 `EASYFILL_BAILIAN_MODEL_ID` 环境变量可配（当前开发环境 `qwen3.7-flash`，已开启、100 万免费额度）。
- `generate_output` 节点：图片来源按文件名回查节点 1 的原始字节视图，base64 编码为 data URL 进入 `payload.images`；单图 >7MB 不进分片（base64 膨胀后超端点 10MB 单图限制），保持占位文本的诚实口径。
- 冒烟（真实百炼 + 场景 1 真实文件）：8 份材料（3 文档 + 5 图片）48.3s 生成求职简历 completed；视觉验证用例中模型准确读出奖状文字（"星光计划"第九届一等奖）与证件照内容。
- 测试：后端 419 passed（新增节点 images 分片 2 例、百炼多模态请求体 2 例）。

### 2026-09-05 文档嵌入图片提取进入多模态通道

按用户需求（"文档里的图片不能丢"）交付：docx 内嵌图片按文档体顺序提取（inline/anchor/VML 三形态，经 rels 取字节），以 base64 data URL 并入既有 `payload.images` 多模态分片，命名 `{文档名}#{媒体名}` 与正文占位符 `[图片k：文档名#媒体名，已随请求附上，内容与本文档相关]` 同源对齐；百炼系统提示同步该关联口径。护栏：单图 7MB、单文档 9 张、emf/wmf/svg 跳过——全部"占位如实标注未附上"，不静默丢弃；嵌入图字节禁入检查点/日志（captured 排除 + 集成负向断言，断言经可证伪验证）。计划见 notes/plans/20260905183531-*；质量：后端 434 passed（+14）、前端 typecheck 零漂移；真实百炼冒烟：模型准确描述嵌入照片（"黑色西装、红色背景"）；Apifox 验证场景《文档嵌入图片-多模态生成验证（bailian）》（8710319）4 请求 8 断言实跑全绿。xlsx/pdf 内嵌图明确不做（2.2 范围边界）。

### 2026-09-05 xlsx 内嵌图与 PDF 页级渲染进入多模态通道

按用户裁决补齐多模态最后两块（计划 notes/plans/20260905192229-*，行为变更经用户确认并图文混排检测补强后执行）：xlsx 内嵌图 zip 级提取（xl/media + drawing 两跳归属工作表与 A1 锚点，归属断裂诚实降级工作簿级）；PDF 页级渲染（pypdfium2==5.13.0，双维度判定：每页文字量 <30 或图像对象面积占比 ≥15%，150DPI 渲染，8 页护栏，空白页不渲染）。**行为变更：纯扫描 PDF 不再 FILE_UNREADABLE 阻断**——合成引导文本 + 页图进上下文；文字层 PDF 零渲染零回归；损坏文件仍阻断。质量：后端 459 passed（+25）、前端 typecheck 零漂移；checkpoint 负向断言（渲染页不进 JSON 列）经可证伪验证。真实冒烟：金牌证书扫描件 2s completed，模型读出"庞泽锐/第二届职业技能大赛（网站技术世赛选拔）/金牌"；带图 xlsx 1s completed，模型同时读到表格与嵌入图颜色。Apifox 场景《扫描件PDF页渲染生成验证（bailian）》（8710339）9 断言实跑全绿。期间发现百炼上游偶发 RemoteProtocolError（断连），重试即过——列为已知偶发，未做自动重试。

## 当前执行断点（2026-10-28）

计划：`notes/plans/20261028215919-前端真实后端收敛与模型信息同步开发计划.md`。进度与验收记录以该计划 Todo 及 `notes/accept/` 对应子目录为准。

交付后微调（2026-10-29 00:25）：按用户反馈修设置页两卡片等高（资源容器 flex 化+保存沉底，572=572 实测）与注册页密码两行排布；typecheck/lint/test 918/E2E 25/build 全绿，截图证据入验收目录。

ZCode 收尾（2026-10-29 00:20）：本子任务全部 10 步完成。步骤 9：八项审查 0 阻塞 11 建议（清单 `notes/review-todo/20261028233800-真实后端收敛审查清单.md`），主会话当日修复 7 项（URL 校验同源统一+2048 上限、复制空值禁用、reconcileAnalysisRun/createTaskDraft 补 epoch 与同用户复核、切服先落 KV 再清会话、陈旧注释清理、pycache ignore），N1 转产品裁决、X1/S1 登记处置方向。步骤 10：五项质量门禁对最终代码全绿（typecheck / lint / npm test 918 / test:e2e 25（含生产构建）/ build + preload 沙箱检查），`git diff --check` 通过（.gitattributes 声明 PDF 二进制消除 xref 规范空格误报）；根/前端/后端 README 三件套与 frontend-structure 的 URL 上限口径同步，本表阶段 8/9 状态行修正。工作区改动未提交（提交须按文件清单显式 add，见审查 S1）。

### 2026-10-29 场景1真实链路 Bug 修复：生成性 Confirmed 字段导致审核页死循环

用户以场景1真实数据执行填表任务，任务卡死并出现 TASK_ROUTE_MISMATCH"尚未进入最终审核阶段"恢复死循环。根因（客户端，非后端）：后端对 generative 字段有意返回 `Confirmed + requires_review=true`（analysis_validation.py：生成性内容需人工把关），而风险处理页按 `status !== 'Confirmed'` 过滤卡片——竞赛获奖情况/个人简介两张卡不可见、requiresReview 无法清零，任务永远停留 awaiting_user_input，审核页路由守卫报错，"恢复任务"在两页间无限弹跳。E2E 测试 Provider 恰好把这两类字段返回为 Inferred，故既有 E2E 未覆盖该组合。修复：风险卡过滤纳入 `Confirmed && requiresReview`（task-resolve/index.tsx）；编辑器对生成性 Confirmed 按可接受/可编辑的 AI 产出呈现（多行文本 + "接受生成内容" + 保存修改，FieldDecisionEditor.tsx）；新增 2 个组件回归用例。验证：resolve 12/12、全量 920/920、E2E 25/25；并用用户数据副本实锤复现（死循环解除，任务推进 awaiting_confirmation 进入审核页，截图在验收目录 screenshots/resolve-after-fix.png）。用户原任务无需重建：重开风险处理页对两张生成卡点"接受生成内容"即可继续。

### 2026-10-29 场景1真实链路 Bug 修复：重新执行未改输入撞终态 409 死循环

上一问题修复走通后，用户点"重新执行"再次报错"任务当前状态不允许该操作"（后端 TASK_INVALID_STATE 409）。根因：服务端 createTask 以 (client_task_id, file_set_hash, prompt_hash) 判定幂等——"重新执行"不改任何输入时指纹与已结束版本完全一致，服务端原样返回 completed 终态任务且版本不变；后续 analyze/generate 触发被终态封闭状态机 409 拒绝，本地落 failed 后再点"重新执行"重复同一循环（设计上重开新版本必须指纹变化）。修复（客户端三处）：task-api createTask 映射补回 `status` 字段；服务层新增 `assertRestartableCreated` 守卫——幂等命中终态（completed/failed/cancelled）即抛可操作错误 `TASK_RERUN_INPUT_UNCHANGED`（"请修改任务提示词或调整文件集合后再开始"），非终态幂等命中（同运行合法重试）不拦；守卫错误不落 failed、不标记文件，任务保持 draft 供用户就地改输入。验证：新增服务层回归用例（拦截 createTask 回放真实终态幂等载荷）+ task-api 映射断言更新，全量 921/921、E2E 25/25。遗留：服务端同输入重跑（如希望不改输入也强制新版本）属产品裁决——当前口径为"改输入才开新版本"。


## Docker 部署执行断点（2026-10-29）

计划：`notes/plans/20261028223550-后端Docker化部署开发计划.md`。步骤 8 / 8：Docker 部署子任务已完成，独立审查与文档复查闭环。开发 5000；Docker 后端 5555 / MySQL 3406；独立空卷，不自动导入旧库。阶段 9 发布其余门禁仍单独跟踪。

验收摘要：Compose 镜像构建、非root/无.env/缺密钥拒绝、真实百炼生成与SSE、backend restart及down/up的Token/任务持久、客户端地址切换与无环境覆盖重启持久均通过。后端ruff与751测试（含9部署脚本测试，另4 subtests）、前端typecheck/lint/929测试/E2E25/build与preload检查通过。前端测试使用本机已有Node25.3.0；Node22.20.0的better-sqlite3直接初始化会崩溃，已在验收记录注明，未改版本声明或依赖。Apifox EasyFill/8789115/main场景8907197（环境50003755）8请求19断言全过。审查高0中0低2（均为文档），已修复；复查0问题。

Docker 服务保持运行于本机回环5555/3406，不影响开发5000/原MySQL3306，不自动搬迁旧数据。证据：`notes/accept/20261028223550-后端Docker化部署开发计划/`；审查：`notes/review-todo/20261029021307-Docker部署审查.md`、`notes/review-todo/20261029021532-Docker部署文档修复复查.md`。本次未提交Git，未处理用户预存目录/文档删除。
