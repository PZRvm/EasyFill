# EasyFill MVP 分阶段开发路线

> 版本：3.1
>
> 更新日期：2026-09-01

## 1. 路线原则

- 所有阶段共同完成一个 MVP，不把范围外能力包装为后续 MVP 阶段。
- 顺序固定为安全骨架 → 资料库前端 Mock → 任务存储 → 整份文件上下文 → 直接模型分析 → 审核写入 → 校验历史 → 联调发布。
- 每阶段必须保留前序成果并通过退出门禁。
- 功能范围以 [PRD.md](../PRD.md) 和 [MVP功能清单.md](../MVP功能清单.md) 为准。
- 分析主链路不读取资料库；不建设 DocumentUnit、Fact、FTS、Vector、Embedding、RAG 或知识回写。资料库（仅元数据）本身是独立归档能力【3.1 追加】。

## 2. 阶段列表

| 阶段 | 文档 | 主要结果 |
|---|---|---|
| 1 | [安全骨架、鉴权界面与任务框架](./01-foundation-auth-ui.md) | Electron 安全骨架和新口径 Mock 路由 |
| 1.5 | [本地资料库前端（Mock）](./01.5-library-frontend-mock.md) | 资料库页面、导航与 library 域 Mock 闭环【3.1 追加】 |
| 2 | [客户端任务存储与文件生命周期](./02-task-storage-attachments.md) | SQLite、任务目录、附件与版本数据底座 |
| 3 | [整份文件适配与上下文准备](./03-whole-file-context-preparation.md) | 五类来源文件、Form Schema 和 Context Budget |
| 4 | [直接上下文分析与 Provider](./04-direct-context-analysis.md) | Flask、Provider、整批分析和字段状态 |
| 5 | [人工审核与 Excel 自动填写](./05-human-review-excel-fill.md) | 风险处理和新 Excel 产物 |
| 6 | [校验、报告、历史与清理](./06-validation-history-cleanup.md) | 可信交付、版本历史和临时文件清理 |
| 7 | [端到端联调与比赛发布](./07-integration-release.md) | 双场景、双平台和演示发布 |

## 3. 累计关系

```text
安全骨架与新契约 Mock
→ 本地资料库前端 Mock（仅元数据，不参与分析）
→ 任务来源材料接入本地资料库（显式复制，PRD 3.2）
→ 本地任务和附件版本
→ 整份文件适配、Form Schema 和容量预检
→ 目标表与全部来源文件直接联合分析
→ 人工审核和安全写入
→ 校验、历史和临时数据清理
→ 双平台比赛交付
```

## 4. MVP 完成门禁

- 注册登录和 JWT 鉴权有效。
- 一个任务选择一张目标 `.xlsx` 和多份来源文件。
- 全部文件完整可读并通过 Context Budget 后才调用模型。
- 超限或文件失败不会触发部分分析、摘要或检索降级。
- Mock 与百炼 Provider 可切换，并预留校级 API。
- Confirmed、Inferred、Missing、Conflict 处理明确且可追溯来源。
- 人工审核后生成新 Excel，不覆盖原件。
- 校验、报告、历史版本和临时文件清理可用。
- Windows 与 macOS 的学生、教师场景均通过。
- 本地资料库可完成上传、命名、描述、标签、筛选和删除，且不参与任务分析【3.1 追加】。
- 任务创建页可从资料库多选条目复制为来源材料；除显式复制外零联动，两表零外键零引用【3.2 追加】。

目标 DOCX/PDF、多目标表、跨任务知识库、多智能体和无人工审核自动提交不属于本路线。
