# 阶段 2：客户端任务存储与文件生命周期

## 1. 阶段目标

将任务 Mock 替换为本地 SQLite 和应用管理任务目录，实现目标表、来源附件、分析版本与产物的可靠数据底座；并将阶段 1.5 的本地资料库 Mock 替换为真实存储【3.1 追加】。

## 2. 功能范围

- SQLite 连接、Schema Version、迁移、事务和仓储。
- fill_task、task_file、analysis_version。
- form_schema、form_field、field_decision、candidate、source_reference。
- user_action、validation_issue、task_artifact、task_event。
- 目标表和来源文件复制、Hash、相对引用、删除和清理。
- 用户本地空间隔离、任务历史和产物版本。
- 旧知识库表的非破坏迁移与停止业务读写策略。
- 本地资料库真实存储【3.1 追加】（页面与路由已由阶段 1.5 交付）：
  - `library_entry`、`library_tag`、`library_entry_tag` 三表、迁移与仓储；
  - 真实系统文件对话框、副本复制入库（含 Hash 计算与重复提示）、存储键和删除清理；
  - library 域 IPC 由 Mock 切换为真实仓储实现，Preload 白名单不变。
  - 裁决列表筛选与分页的服务端化【已裁决并落地 2026-09-02】：采用"服务端 LIMIT/OFFSET + 筛选参数化"，`tasks.list` 与 `library.list` 输入携带筛选与分页参数、输出统一 `PagedResult` 信封（`shared/contracts/pagination.ts`），两列表页客户端过滤/切片双轨已删除。

## 3. 开发顺序

1. 冻结数据库 Schema 和迁移规则。
2. 实现任务目录、文件复制和 Hash。
3. 实现任务、附件和分析版本仓储。
4. 实现字段、来源、操作、校验和产物仓储。
5. 通过 Main IPC 替换任务列表与任务创建 Mock。
6. 为旧表建立备份和迁移测试，不直接销毁用户数据。
7. 实现资料库三表与副本存储，将 library 域 Mock 替换为真实仓储（页面沿用阶段 1.5 成果）【3.1 追加】。

## 4. 明确不做

- 跨任务文件复用；资料库文件的内容读取、解析、检索、预览，以及与任务分析的任何联动（含从资料库选取材料加入任务）【3.1 追加改写】。（"从资料库选取材料加入任务"于 2026-09-02 由 [02.5](./02.5-library-task-source.md) 按 PRD 3.2 以显式复制语义开放）
- DocumentUnit、Fact、FTS、Vector、Embedding 或 RAG 表。
- 真实 Provider 调用和 Excel 写入。

## 5. 验收

- 每个任务只允许一个目标表并支持多份来源附件。
- Source ID 在任务内唯一，Hash 不触发跨任务知识复用。
- Analysis Version 绑定文件集合、Form Schema 和 Provider Binding。
- 任务删除能够说明并清理受控本地副本和产物。
- 迁移失败可回滚且不损坏原文件。
- 资料库在真实存储下完成上传、重复提示、元数据编辑、标签筛选、名称搜索和删除清理闭环；删除条目时副本清理成功才提交事务；全程无内容读取，条目不进入任何任务发送清单【3.1 追加】。
