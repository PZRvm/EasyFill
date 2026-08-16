# EasyFill MVP 分阶段开发路线

> 更新日期：2026-08-16

## 1. 路线原则

- 所有阶段共同完成一个 MVP，不再把范围外功能包装为后续 MVP 阶段。
- 顺序固定为前端 → 客户端数据库 → 本地服务 → Flask 后端 → 联调发布。
- 每阶段必须保留前序成果并通过退出门禁。
- 功能范围以 [MVP功能清单.md](../MVP功能清单.md) 为准。

## 2. 阶段列表

| 阶段 | 文档 | 主要结果 |
|---|---|---|
| 1 | [安全骨架、鉴权界面与任务框架](./01-foundation-auth-ui.md) | Electron 安全骨架和全流程 Mock |
| 2 | [客户端数据库与本地资料库](./02-local-knowledge-base.md) | SQLite、资料、任务和索引数据底座 |
| 3 | [结构感知解析与三层检索](./03-structure-aware-parsing.md) | DocumentUnit、Fact、FTS、Vector |
| 4 | [目标 Excel 理解与 LangGraph Agent](./04-form-understanding-agent.md) | Form Schema、鉴权、可替换 Provider、Agent 和字段状态 |
| 5 | [人工审核与 Excel 自动填写](./05-human-review-excel-fill.md) | 风险处理和新 Excel 产物 |
| 6 | [校验、报告、历史与知识回写](./06-validation-history-writeback.md) | 可信交付和知识闭环 |
| 7 | [端到端联调与比赛发布](./07-integration-release.md) | 双场景、双平台和演示发布 |

## 3. 累计关系

```text
安全骨架与 Mock
→ 本地数据库
→ 结构解析和知识检索
→ 目标表理解和智能体
→ 人工审核和写入
→ 校验、历史和回写
→ 双平台比赛交付
```

## 4. MVP 完成门禁

- 注册登录和 JWT 鉴权有效。
- 五类资料可本地增量解析并生成可追溯知识。
- 一张目标 `.xlsx` 可完成字段理解和证据匹配。
- Mock 与百炼 Provider 可切换，并预留校级 API 和认证适配接口。
- Confirmed、Inferred、Missing、Conflict 处理明确。
- 人工审核后生成新 Excel，不覆盖原件。
- 校验、报告、历史和 Fact 回写可用。
- Windows 与 macOS 的学生、教师场景均通过。

内容生成、规则引擎、目标 DOCX、多表并行和独立证件照填充不属于本路线。
