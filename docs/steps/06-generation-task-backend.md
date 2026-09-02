# 阶段 6：生成任务后端接入【3.6 重排（原阶段 4.5）；3.5 追加】

## 1. 阶段目标

前端 Mock 已在阶段 4 交付；本阶段在阶段 5 的鉴权、MarkItDown 适配与 Provider 管线之上接入真实生成链路，完成生成任务（来源文件 + 必填任务提示词 → Markdown 产物）的真实闭环。【3.8 修订】

## 2. 功能范围

- 客户端 v2 迁移（database-design §2.13）：`fill_task.task_type`、`analysis_version.prompt`、`task_artifact.artifact_type` 扩 `markdown`。
- 服务端 v2 迁移（database-design §3.9）：`remote_task.task_type`（工作流分叉）与 `remote_task.prompt_hash`（提示词指纹，与 `file_set_hash` 构成输入指纹对做幂等校验；原文不落服务端）。
- 任务创建页任务类型二选一；生成任务无目标表，填写必填任务提示词（长度上限）。【3.8 修订】
- 后端生成 API：复用逐文件适配与两级容量（GEN-005），单次生成、非空与长度校验（GEN-006）。
- 状态机子集（GEN-007）；产物版本只增不改（GEN-004）；提问/文件集合变化即新版本（GEN-003）。
- 结果页 Markdown 预览、复制、`.md` 导出。

## 3. 开发顺序

1. 客户端 v2 迁移与契约扩展（TaskType、prompt、markdown 产物类型）；服务端 v2 迁移（remote_task.task_type / prompt_hash）。
2. 创建页任务类型切换与提问输入。
3. 后端生成 API 与状态机子集。
4. 结果页 Markdown 展示与导出。
5. E2E：生成闭环 + 容量/失败阻断 + 五表不落行负向断言。

## 4. 约束

- 同样遵守"完整或不提交"：不截断、不摘要、不按相关性筛选。
- 生成任务不使用 Form Schema、字段决策、候选与来源引用五表。
- 不做流式输出、多轮对话与生成历史的知识化复用。

## 5. 验收

- 创建 → 生成 → 预览 → 导出全闭环可用；重新提问产生新版本且旧版本保留。
- 容量超限或文件失败在模型调用前阻断，语义与填表任务一致。
- 生成任务行不出现在 form_schema/field_decision 等五表（负向断言）。
