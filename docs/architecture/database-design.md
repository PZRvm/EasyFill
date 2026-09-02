# 数据库说明

> 版本：2.1（2026-09-01 追加本地资料库表【3.1 追加】）
>
> 更新日期：2026-08-31

## 1. 数据存储原则

EasyFill 只持久化完成和复现填表任务所需的数据，不建设个人知识库。

| 数据层 | 位置 | 保存内容 | 明确不保存 |
|---|---|---|---|
| 客户端 SQLite | Electron 本地 | 本地任务、任务文件、Form Schema、字段决策、来源引用、用户操作、校验和产物引用 | 密码、Provider Key、DocumentUnit、Fact、FTS、Vector |
| 本地文件目录 | Electron 本地 | 目标表、来源文件受控副本、完整内容适配临时文件、输出文件和报告 | 服务端凭据、跨任务知识索引 |
| 后端数据库 | Flask 服务端 | 用户、会话、远程任务、工作流检查点、Provider Binding、临时文件引用和审计 | 客户端绝对路径、长期个人资料库、完整正文日志 |

客户端任务数据库用于历史、恢复和产物版本；后端数据库只服务鉴权、远程工作流和 Provider 文件生命周期。

## 2. 客户端数据库

### 2.1 核心实体

```mermaid
erDiagram
    FILL_TASK ||--o{ TASK_FILE : contains
    FILL_TASK ||--o{ ANALYSIS_VERSION : produces
    ANALYSIS_VERSION ||--o| FORM_SCHEMA : uses
    FORM_SCHEMA ||--o{ FORM_FIELD : contains
    ANALYSIS_VERSION ||--o{ FIELD_DECISION : returns
    FIELD_DECISION ||--o{ FIELD_CANDIDATE : has
    FIELD_DECISION ||--o{ SOURCE_REFERENCE : cites
    FIELD_CANDIDATE ||--o{ SOURCE_REFERENCE : cites
    FILL_TASK ||--o{ USER_ACTION : records
    FILL_TASK ||--o{ VALIDATION_ISSUE : reports
    FILL_TASK ||--o{ TASK_ARTIFACT : produces
    FILL_TASK ||--o{ TASK_EVENT : tracks
    LIBRARY_ENTRY ||--o{ LIBRARY_ENTRY_TAG : has
    LIBRARY_TAG ||--o{ LIBRARY_ENTRY_TAG : groups
```

### 2.2 `fill_task`

| 字段 | 说明 |
|---|---|
| `id` | 本地任务 UUID |
| `owner_local_id` | 本地用户空间隔离键 |
| `remote_task_id` | 可空，Flask 远程任务 ID |
| `name` | 任务名称 |
| `status` | 当前任务状态 |
| `active_analysis_version` | 当前分析版本号 |
| `created_at` / `updated_at` | UTC 时间 |
| `completed_at` | 可空，完成时间 |
| `error_code` / `error_message` | 可空，失败摘要 |
| `presentation_json` | 可空，最小 UI 表现快照 `{ progress, steps }`（阶段 2 落地；只允许存进度与步骤展示态，禁止存放业务字段） |

任务状态：

```text
draft
preparing_files
checking_context
analyzing
awaiting_user_input
awaiting_confirmation
filling
validating
completed
failed
cancelled
```

### 2.3 `task_file`

| 字段 | 说明 |
|---|---|
| `id` / `task_id` | 文件标识和任务外键 |
| `role` | `target_workbook` 或 `source` |
| `source_id` | 来源文件的任务内稳定 ID；目标表为空 |
| `name` / `extension` / `mime_type` | 文件信息 |
| `size_bytes` | 文件大小 |
| `content_hash` | 完整性、重复提示和历史追溯 |
| `path_ref` | 应用管理目录中的相对引用 |
| `status` | pending/reading/ready/failed |
| `adapter_id` / `adapter_version` | 完整内容适配器版本 |
| `estimated_input_units` | 当前能力版本下的预计占用 |
| `error_code` / `error_message` | 文件读取失败摘要 |
| `created_at` / `updated_at` | UTC 时间 |

约束：

- 每个任务只能存在一个 `target_workbook`。
- `source_id` 在任务内唯一，不得跨任务复用。
- `content_hash` 不做跨任务唯一约束，不触发知识或解析结果复用。
- `path_ref` 必须是应用管理目录相对引用，不发送给 Flask。

### 2.4 `analysis_version`

| 字段 | 说明 |
|---|---|
| `id` / `task_id` / `version` | 分析版本标识 |
| `file_set_hash` | 目标表与来源文件 Hash 集合的稳定摘要 |
| `provider_id` / `model_id` | 固定 Provider Binding |
| `adapter_version` / `capability_version` | 适配器和能力版本 |
| `context_limit` | Provider 容量上限 |
| `estimated_input` | 预计输入占用 |
| `reserved_output` | 输出预留 |
| `safety_margin` | 安全余量 |
| `budget_status` | checking/fits/exceeded/unknown |
| `budget_context_json` | 可空，容量检查表现快照 `{ checkedAt, blockingReasons }`（阶段 2 落地；与容量数值列配套，禁止存放其他字段） |
| `output_schema_version` | 模型输出 Schema 版本 |
| `request_id` | 可空，Provider 请求 ID |
| `started_at` / `finished_at` | 执行时间 |
| `status` | prepared/analyzing/succeeded/failed/cancelled |

文件集合、Form Schema 或 Provider Binding 变化时必须新建分析版本，不得原地覆盖。

### 2.5 `form_schema` 与 `form_field`

`form_schema` 保存目标工作簿名、Schema 版本和不可识别区域。`form_field` 至少保存：

| 字段 | 说明 |
|---|---|
| `id` / `form_schema_id` | 字段标识和 Schema 外键 |
| `label` / `semantic_type` | 字段显示与语义 |
| `sheet` / `target_range` | 写入白名单位置 |
| `data_type` | string/number/date/boolean |
| `required` | 是否必填 |
| `max_length` / `format` | 可空约束 |
| `existing_value` | 原表已有值快照 |
| `generative` | 是否允许生成性内容 |

### 2.6 `field_decision`

| 字段 | 说明 |
|---|---|
| `id` / `analysis_version_id` / `field_id` | 标识与关联 |
| `status` | Confirmed/Inferred/Missing/Conflict |
| `proposed_value` | 模型建议值，可空 |
| `reason` | 推断、缺失或冲突说明 |
| `final_value` | 用户审核后的最终值，可空 |
| `selected_candidate_index` | 冲突选择，可空 |
| `user_modified` | 是否用户修改 |
| `requires_review` | 是否需要审核 |
| `model_output_json` | 经 Schema 校验后的最小原始字段对象 |

`UNIQUE(analysis_version_id, field_id)` 防止同一版本出现重复字段结果。

### 2.7 `field_candidate` 与 `source_reference`

`field_candidate` 保存冲突候选值和稳定顺序。

`source_reference` 至少包含：

| 字段 | 说明 |
|---|---|
| `id` | 引用 ID |
| `decision_id` / `candidate_id` | 二选一关联目标 |
| `source_id` | 必须指向当前任务 Source File |
| `file_name_snapshot` | 审核展示用名称快照 |
| `location_json` | page/sheet/range/section/paragraph/line/bbox |
| `excerpt` | 审核所需最短依据，可空 |

来源引用不指向 Fact 或 DocumentUnit，不建立跨任务外键。

### 2.8 `user_action`

记录：

- 冲突候选选择；
- Missing 补充或留空；
- Inferred 接受、编辑或留空；
- 手动修改；
- 已有值覆盖确认；
- 返回审核和重新生成；
- 任务取消或删除确认。

不得保存 Token、Provider Secret 或校园密码。

### 2.9 `validation_issue`

保存 `required`、`format`、`length`、`logic`、`write_consistency`，以及 `severity`、`field_id`、产物版本和可读信息。

### 2.10 `task_artifact`

| 字段 | 说明 |
|---|---|
| `id` / `task_id` | 产物标识和任务外键 |
| `analysis_version_id` | 对应分析版本 |
| `artifact_type` | original_excel/output_excel/report/preview |
| `artifact_version` | 产物版本 |
| `path_ref` | 本地相对文件引用 |
| `content_hash` | 完整性校验 |
| `created_at` | 创建时间 |

原始文件记录不可被输出文件替换。

### 2.11 `task_event`

保存任务状态变化、远程请求摘要、重试、取消和清理结果。只记录 ID、状态、错误码、耗时和用量，不记录完整正文。

### 2.12 `library_entry`、`library_tag` 与 `library_entry_tag`【3.1 追加】

本地资料库（仅元数据）三张表，与任务表完全隔离，不建立任何外键或引用关系。

`library_entry`：

| 字段 | 说明 |
|---|---|
| `id` | 条目 UUID |
| `owner_local_id` | 本地用户空间隔离键，与 `fill_task` 同源 |
| `name` | 条目名称，≤80 字符 |
| `description` | 可空，≤500 字符 |
| `file_name` / `extension` / `mime_type` | 入库文件只读信息 |
| `size_bytes` | 副本大小 |
| `content_hash` | 入库时计算的完整性 Hash；同用户空间内用于重复提示查询 |
| `storage_key` | Main 内部存储引用（应用管理目录下的相对键）；不出现在任何 Renderer DTO |
| `created_at` / `updated_at` | UTC 时间 |

`library_tag`：

| 字段 | 说明 |
|---|---|
| `id` | 标签 UUID |
| `owner_local_id` | 本地用户空间隔离键 |
| `name` | 标签名，1-24 字符；`UNIQUE(owner_local_id, name)` |

`library_entry_tag`：`entry_id` + `tag_id` 关联表，`UNIQUE(entry_id, tag_id)`，单条目标签数 ≤20。

约束：

- 资料库表与任务表（`fill_task`/`task_file` 等）无外键、无 Join 语义；`task_file.source_id` 与 `library_entry.id` 是互不引用的命名空间。任务来源可由用户在任务创建页显式选择资料库条目产生（Main 把受控副本复制进任务目录、重新计算 Hash），复制不建立任何引用关系，两侧生命周期互不影响【3.2 追加】。
- 系统对 `library_entry` 只允许插入（上传）、更新元数据列、删除（连同物理副本）；不得写入任何从文件内容派生的列——`content_hash` 是唯一例外，仅作完整性记录与重复提示。
- 删除条目时在同一事务中删除关联 `library_entry_tag` 行；物理副本删除成功后才提交事务，失败回滚并保持条目（`LIBRARY_FILE_CLEANUP_FAILED`）。
- 不建立资料库全文索引、FTS 虚表或向量表。

## 3. 后端数据库

### 3.1 `user_account`

保存用户 ID、唯一登录名或邮箱、密码哈希、状态、创建时间和更新时间。

### 3.2 `auth_session`

保存 Token ID、用户 ID、签发/过期/撤销时间和会话版本。不得保存明文 Token。

### 3.3 `remote_task`

保存：

- 任务 ID、用户 ID 和客户端任务 ID；
- 当前工作流状态和 Analysis Version；
- Provider ID、模型 ID、适配器版本和能力版本；
- 文件集合 Hash；
- 创建/更新时间和错误码。

不得保存客户端绝对路径。任务创建后固定 Provider Binding。

### 3.4 `workflow_checkpoint`

只保存恢复所需的最小结构化 State：状态、字段决策、用户输入、版本、Provider Binding 和请求摘要。完整文件正文不得作为长期检查点数据保存。

### 3.5 `provider_temporary_file`

| 字段 | 说明 |
|---|---|
| `id` | 本地记录 ID |
| `remote_task_id` / `analysis_version` | 所属任务版本 |
| `provider_id` | 所属 Provider |
| `provider_file_id` | Provider 临时对象 ID |
| `source_id` / `is_target` | 对应任务文件 |
| `content_hash` | 文件一致性 |
| `created_at` / `expires_at` | 生命周期 |
| `cleanup_status` | pending/deleted/expired/failed |
| `cleanup_error_code` | 可空，脱敏错误 |

必须对 `(remote_task_id, analysis_version, provider_file_id)` 建立唯一约束。

### 3.6 `provider_config` 与激活审计

`provider_config` 保存 Provider ID、适配器/能力版本、模型 ID、非敏感服务配置、Secret 引用、能力快照、健康/认证状态、是否激活和检查时间。

`provider_activation_audit` 保存校验、激活和回滚的操作者、时间、旧/新版本和脱敏结果，不保存明文凭据。

### 3.7 `provider_user_grant`（校级 API 阶段）

仅在学校 API 需要用户委托时保存加密令牌引用、过期时间、授权范围和撤销时间。不得保存校园密码。MVP 只预留迁移。

## 4. 数据生命周期

### 4.1 创建任务与文件准备

```text
创建 fill_task
→ 复制目标表和来源文件到任务目录
→ 计算 Hash
→ 完整读取与格式适配检查
→ 保存 task_file 状态
→ 构建 Form Schema
→ 创建 analysis_version
```

文件适配结果只用于当前任务调用；不得建立跨任务结构化事实或索引。

### 4.2 上下文检查与分析

```text
计算 Context Budget
→ 客户端标记 fits
→ Flask 复核
→ 为全部文件准备 Provider 临时引用
→ 整批模型分析
→ 校验字段结果
→ 保存 field_decision / source_reference
```

任一步失败时，不保存部分成功为可审核结果。已创建的 Provider 临时引用进入清理队列。

### 4.3 审核与任务完成

```text
用户处理风险字段
→ 冻结最终值
→ 写入新 Excel
→ 校验与报告
→ 保存产物版本
→ 清理 Provider 临时文件
```

任务完成不会创建用户 Fact，也不会影响后续任务输入。

### 4.4 重新分析

增删或替换文件后：

- 保留旧 Analysis Version 和产物；
- 创建新的文件集合 Hash 和 Analysis Version；
- 重新执行全部文件准备、容量检查和直接分析；
- 不复用旧模型字段结果作为新版本输入。

### 4.5 删除任务

删除前展示清理范围。删除操作应在事务和可恢复清理流程中处理：

- 客户端任务记录；
- 任务文件受控副本；
- 输出、预览和报告；
- 后端远程任务和检查点；
- 可主动删除的 Provider 临时文件。

Provider 不支持立即删除时记录预计过期时间和限制。

## 5. 迁移与一致性

- 客户端和后端数据库分别维护 Schema Version。
- 应用启动前备份并执行可回滚迁移。
- 外键开启，任务版本和产物写入使用事务。
- 文件路径只保存应用目录相对引用，跨平台禁止硬编码分隔符。
- 时间统一使用 UTC，界面按本地时区显示。
- 空文件口径（阶段 2 统一）：0 字节文件在文件存储层即拒绝（`FILE_EMPTY`，不可重试），任务域与资料库域一致，不进入任何表；`task_file.size_bytes` 的 `>= 0` 与 `library_entry.size_bytes` 的 `> 0` 约束仅为数据库层兜底，正常路径不会触达。
- Analysis Version、文件集合 Hash、Provider Binding 和 Form Schema 必须一致。
- 旧知识库表如已存在，迁移策略必须先备份，再停止业务读写；是否删除由单独代码迁移任务决定，本文不授权直接销毁用户数据。
- 本地存储位置约定（阶段 2 落地）：数据库 `userData/easyfill.db`；任务目录 `userData/tasks/<taskId>/`；资料库副本 `userData/library/<storage_key>`（日期分桶 + UUID 文件名并保留扩展名）。`path_ref`/`storage_key` 一律以 POSIX 风格相对引用入库，Windows 分隔符只在 Main 解析时转换。
- `owner_local_id` 阶段 2 口径：鉴权接入 Flask（阶段 4）之前，该键取客户端会话 `userId`（现阶段单本地用户），`fill_task` 与 `library_entry` 两表同源；引入真实账户时再评估既有数据的归属迁移，不在本阶段处理。

## 6. 安全约束

- 客户端数据库不得保存密码和 Provider Secret。
- Token 优先进入系统安全凭据存储。
- SQL 查询必须参数化，后端仓储查询必须包含 `user_id`。
- 调试导出默认脱敏身份证号、手机号和邮箱。
- 普通日志只保存文件 Hash 和任务标识，不保存完整正文。
- Provider 临时文件引用视为敏感标识，不向普通客户端或日志公开。

## 7. MVP 验收

- 一个任务只能存在一个目标表并可以存在多个来源文件。
- 同一任务 Source ID 唯一，来源引用只指向本任务文件。
- Hash 不触发跨任务解析或事实复用。
- Analysis Version 能完整绑定文件集合、Form Schema 和 Provider Binding。
- 容量超限不产生可审核字段结果。
- 历史任务可追溯字段、来源、用户操作、校验和产物版本。
- 新任务不自动读取旧任务字段结果。
- 客户端和后端均不存在现行 DocumentUnit、Fact、FTS、Vector 或知识回写表。
- Provider 临时文件能够在完成、取消或删除后进入删除或过期状态。
- 原始目标文件记录不会被输出文件覆盖。
