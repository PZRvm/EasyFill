# 阶段 2：客户端任务存储与文件生命周期

## 1. 阶段目标

将任务 Mock 替换为本地 SQLite 和应用管理任务目录，实现目标表、来源附件、分析版本与产物的可靠数据底座。

## 2. 功能范围

- SQLite 连接、Schema Version、迁移、事务和仓储。
- fill_task、task_file、analysis_version。
- form_schema、form_field、field_decision、candidate、source_reference。
- user_action、validation_issue、task_artifact、task_event。
- 目标表和来源文件复制、Hash、相对引用、删除和清理。
- 用户本地空间隔离、任务历史和产物版本。
- 旧知识库表的非破坏迁移与停止业务读写策略。

## 3. 开发顺序

1. 冻结数据库 Schema 和迁移规则。
2. 实现任务目录、文件复制和 Hash。
3. 实现任务、附件和分析版本仓储。
4. 实现字段、来源、操作、校验和产物仓储。
5. 通过 Main IPC 替换任务列表与任务创建 Mock。
6. 为旧表建立备份和迁移测试，不直接销毁用户数据。

## 4. 明确不做

- 跨任务文件复用和个人资料库。
- DocumentUnit、Fact、FTS、Vector、Embedding 或 RAG 表。
- 真实 Provider 调用和 Excel 写入。

## 5. 验收

- 每个任务只允许一个目标表并支持多份来源附件。
- Source ID 在任务内唯一，Hash 不触发跨任务知识复用。
- Analysis Version 绑定文件集合、Form Schema 和 Provider Binding。
- 任务删除能够说明并清理受控本地副本和产物。
- 迁移失败可回滚且不损坏原文件。
