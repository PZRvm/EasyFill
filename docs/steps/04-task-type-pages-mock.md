# 阶段 4：数据库 v2 迁移与新增页面交互 Mock【3.6 追加；3.9 重排：双库 v2 迁移自阶段 6 前移】

> 前置：阶段 1—3 已完成（Mock 基础设施 + 真实本地存储）。本阶段一次性落地**全部数据库结构演进**（双库 v2 迁移，database-design §2.13/§3.9），随后按阶段 1/1.5 的 Mock 闭环模式交付 PRD 3.5/3.6 的全部前端面；分析推进仍由 `analysis-mock-engine` 承担，真实后端接线在阶段 5/6 完成。【3.9 重排】后续阶段（5—9）不再有数据库结构变更。

## 1. 阶段目标

在纯 Mock 环境交付任务类型二选一、任务提示词（生成必填/填表选填）、生成任务 Markdown 结果页、任务重新执行编辑态与资料库删除韧性提示的完整交互闭环。【3.7/3.8 修订】

## 2. 功能范围

- **客户端 v2 迁移（database-design §2.13）**【3.9 前移】：`fill_task.task_type`（CHECK `form_fill`/`generate`，默认 `form_fill` 兼容既有数据）、`analysis_version.prompt`（可空列，两类任务提示词原文唯一存储点）、`task_artifact.artifact_type` CHECK 扩展 `markdown`（SQLite 无法 ALTER 表级 CHECK，需"建新表 → 拷贝 → drop → 改名"重建）；配套 task/analysis-version/task-record 仓储读写接线，`schema_version` 升至 2，迁移含升级/回滚/幂等测试。
- **服务端 v2 迁移（database-design §3.9）**【3.9 前移】：Alembic 002 为 `remote_task` 增加 `task_type`（默认 `form_fill`）与 `prompt_hash`（可空，SHA-256 指纹——原文只落客户端，服务端仅存指纹做幂等校验）；SQLAlchemy 模型同步，升级/降级/模型一致性测试。
- **契约与存储接线**：`TaskType`、`FillTaskState.taskType`、prompt 展示字段、`markdown` 产物类型从"Mock 层先行"升级为真实落库读写（DTO 对齐 spec GEN-001~004）。
- 任务创建页任务类型二选一：
  - 填表任务：目标表 + 多份来源文件 + **选填任务提示词**（有长度上限）【3.8 修订】；
  - 生成任务：多份来源文件 + **必填任务提示词**（无目标表、无 Form Schema 概念）【3.8 修订】。
- 生成任务 Mock 闭环：创建 → 分析进度 → Markdown 结果页（预览/复制/导出 `.md` Mock）→ 历史版本列表。
- 重新执行 Mock：任务详情/结果页“重新执行”入口 → 编辑态（移除/新增来源文件、修改任务提示词）→ 新 Analysis Version 的 Mock 分析 → 新结果；旧版本与产物可查看。【3.7/3.8 修订】
- 资料库删除韧性：任务详情回链“来自资料库”的条目已删除时展示提示条（文案对齐 PRD §13）；本地副本缺失场景显示文件级错误态，不崩溃。
- `analysis-mock-engine` 扩展：生成任务场景、markdown 产物夹具、prompt 版本化夹具（改说明/提问即新版本）。
- 共享契约扩展：`TaskType`、`FillTaskState.taskType`、`analysis prompt` 展示字段、`markdown` 产物类型（Mock 层先行，DTO 对齐 spec §4.8/GEN-001~004）。

## 3. 开发顺序

1. 客户端 v2 迁移（002）：三处结构演进 + 仓储/契约接线 + 升降级/幂等/回归测试【3.9 前移】。
2. 服务端 v2 迁移（Alembic 002）：remote_task.task_type / prompt_hash + 模型同步 + 升降级测试【3.9 前移】。
3. 冻结 Mock 层契约：taskType、prompt、markdown 产物类型与 mock-engine 场景开关。
4. 任务创建页类型切换与提示词输入（含校验与文案）。
5. 生成任务进度与 Markdown 结果页（预览/复制/导出 Mock、版本列表）。
6. 重新执行编辑态与新版本 Mock 分析。
7. 韧性提示与错误态（已删条目、副本缺失场景注入）。
8. E2E：两类型创建→结果→重执行闭环、韧性用例、重启持久化（task_type/prompt/markdown 产物跨重启保留）。

## 4. 约束

- 本阶段为唯一数据库结构变更点：阶段 5—9 不得再新增迁移；出现新结构需求须回本阶段补登记或单独裁决【3.9 重排】。
- 提示词原文只落客户端 `analysis_version.prompt`；服务端只存 `prompt_hash` 指纹（数据最小化，database-design §3.9/§8）。
- 生成任务不得触碰 Form Schema、字段决策、候选与来源引用五表（Mock 亦然，负向断言）。
- 重新执行必须是完整重跑语义（新版本），Mock 不做增量合并。
- 已删条目与副本缺失场景只允许提示/错误态，不允许崩溃或静默丢数据。

## 5. 验收

> 勾选状态对齐 2026-09-03 最终形态：前端 457 / 后端 107 单测全绿；E2E 全套 14 项通过（core-flow 11 + generation-flow 3，含重启持久化与韧性证明）。

- [x] 客户端 002 迁移：升级/回滚/幂等测试通过；既有数据 `task_type` 默认回填 `form_fill`；生成任务产物可落 `markdown` 行；`schema_version`=2。【3.9 前移】
- [x] 服务端 002：`alembic upgrade head → downgrade base → upgrade head` 三连通过；`task_type`/`prompt_hash` 与模型一致（防漂移断言）。【3.9 前移】
- [x] 重启持久化：两类任务、提示词与 markdown 产物跨重启完整保留（单测 + E2E 双证明）。【3.9 前移】（E2E 证明见 `generation-flow.spec.ts` 重启段：v2 结构 + 提示词 + 跨版本产物恢复）
- [x] 纯 Mock 下：填表（含说明）与生成两类任务均可“创建 → 进度 → 结果 → 重新执行（改文件/说明）→ 新版本”闭环。
- [x] 生成任务结果页可预览、复制并导出 Markdown；版本历史可见旧产物。
- [x] 修改说明或文件集合必然产生新版本；旧版本与产物保留可查。
- [x] “来源条目已删除”提示与副本缺失错误态按文案展示，无崩溃路径。
