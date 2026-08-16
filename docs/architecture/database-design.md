# 数据库说明

> 版本：1.1  
> 更新日期：2026-08-16

## 1. 数据存储分层

EasyFill 不使用一个数据库保存全部数据。

| 数据层 | 位置 | 保存内容 | 不保存内容 |
|---|---|---|---|
| 客户端 SQLite | Electron 本地 | 资料元数据、DocumentUnit、Fact、FTS、向量映射、本地任务、字段结果、报告和文件引用 | 密码、百炼 Key |
| 本地文件目录 | Electron 本地 | 原始资料、目标表、输出文件、必要索引文件 | 服务端用户凭据 |
| 后端数据库 | Flask 服务端 | 用户、密码哈希、会话撤销、最小任务所有权和工作流检查点 | 个人资料库、原始资料全文、长期向量库 |

客户端 SQLite 是个人知识库数据库；后端数据库只服务鉴权和远程工作流协调。

## 2. 客户端数据库

### 2.1 核心实体

```mermaid
erDiagram
    LOCAL_FILE ||--o{ DOCUMENT_UNIT : produces
    LOCAL_FILE ||--o{ FILE_GROUP_MEMBER : grouped_as
    MATERIAL_GROUP ||--o{ FILE_GROUP_MEMBER : contains
    DOCUMENT_UNIT ||--o{ FACT : supports
    DOCUMENT_UNIT ||--o| VECTOR_ENTRY : indexed_as
    FILL_TASK ||--o{ FORM_FIELD : identifies
    FORM_FIELD ||--o{ FIELD_CANDIDATE : has
    FIELD_CANDIDATE ||--o{ EVIDENCE_REF : supported_by
    FILL_TASK ||--o{ USER_ACTION : records
    FILL_TASK ||--o{ VALIDATION_ISSUE : reports
    FILL_TASK ||--o{ TASK_ARTIFACT : produces
    FILL_TASK ||--o{ FACT : confirms
```

### 2.2 表定义

#### `local_file`

| 字段 | 说明 |
|---|---|
| `id` | 本地 UUID |
| `owner_local_id` | 本地用户空间 ID |
| `name` / `extension` / `mime_type` | 文件信息 |
| `path_ref` | 应用管理目录中的相对引用，不向后端发送 |
| `content_hash` | 增量解析标识 |
| `parse_status` | pending/parsing/parsed/failed/no_text |
| `parse_version` | 解析器版本 |
| `error_code` / `error_message` | 失败摘要 |
| `created_at` / `updated_at` | 时间 |

`UNIQUE(owner_local_id, content_hash)` 用于复用相同内容。

#### `material_group` 与 `file_group_member`

资料组是可选的多对多标签。文件可以属于零个、一个或多个资料组；“未分组”是查询结果，不创建固定分组记录。删除组只删除关联，不删除文件。

#### `document_unit`

| 字段 | 说明 |
|---|---|
| `id` / `file_id` | 标识与文件外键 |
| `unit_type` | section/paragraph/key_value/table/table_row/text_block/semantic_chunk 等 |
| `title` / `content` | 单元内容 |
| `source_json` | sheet/range/page/bbox/section/paragraph/table/block |
| `metadata_json` | 非核心结构元数据 |
| `ordinal` | 在文件中的稳定顺序 |
| `content_hash` | Unit 级去重与重建判断 |

#### `document_unit_fts`

使用 SQLite FTS5，至少索引 `title`、`content` 和可检索元数据。内容由 `document_unit` 重建，不作为唯一真实来源。

#### `vector_entry`

| 字段 | 说明 |
|---|---|
| `unit_id` | DocumentUnit 外键 |
| `embedding_model` | 向量模型标识 |
| `dimension` | 维度 |
| `vector_ref` | 本地向量扩展主键或索引文件引用 |
| `content_hash` | 判断是否需要重新向量化 |

#### `fact`

| 字段 | 说明 |
|---|---|
| `id` | Fact ID |
| `owner_local_id` | 本地隔离键 |
| `fact_type` | 归一化类型，如 phone、gpa |
| `value` / `normalized_value` | 原值和归一化值 |
| `status` | Extracted/Confirmed |
| `source_kind` | document_unit/user_confirmed |
| `source_unit_id` | 可空，文档来源 |
| `source_task_id` | 可空，用户确认来源 |
| `confirmed_by_user` | 是否人工确认 |
| `created_at` / `updated_at` | 时间 |

同一 `fact_type` 的不同值允许共存，检索层负责返回 Conflict 候选。

#### `fill_task`

保存本地任务名称、状态、原始目标表引用、后端工作流 ID、创建/更新时间、失败信息和完成时间。每条记录只能关联一个目标 `.xlsx`。

#### `form_field`

保存标签、语义类型、Sheet、目标 Range、数据类型、必填性、长度/格式约束、已有值、最终值、四类字段状态和是否用户修改。

#### `field_candidate` 与 `evidence_ref`

候选值与证据一对多。Evidence 指向 Fact、DocumentUnit 或用户输入，并保存适合展示的来源文件、位置和摘要快照。

#### `user_action`

记录冲突选择、缺失补充、推断确认、手动修改、留空、覆盖已有值和知识回写选择。不得保存 Token。

#### `validation_issue`

保存 required/format/length/logic、severity、field_id 和可读信息。

#### `task_artifact`

保存 original_excel/output_excel/report/preview 等产物的本地引用和 Hash。原始文件记录不可被输出文件替换。

## 3. 后端数据库

### 3.1 表定义

#### `user_account`

保存用户 ID、唯一登录名或邮箱、密码哈希、状态、创建时间和更新时间。

#### `auth_session`

保存 Token ID、用户 ID、签发/过期/撤销时间和会话版本。只保存支持撤销的最小信息，不保存明文 Token。

#### `remote_task`

保存任务 ID、用户 ID、客户端任务 ID、当前工作流状态、检查点引用、`provider_id`、`model_id`、`adapter_version`、创建/更新时间和错误码。不保存客户端原始文件路径。任务创建后固定 Provider 版本，默认配置变化不得修改进行中任务。

#### `workflow_checkpoint`

保存 LangGraph 恢复必需的最小结构化 State。任务上下文中的临时 DocumentUnit 摘要按数据保留策略清理，不转化为后端长期知识库。

#### `provider_config`

保存 Provider ID、适配器版本、模型 ID、非敏感服务配置、Secret 引用、能力快照、健康/认证状态、是否激活和检查时间。密钥或 Token 不得直接写入该表，只保存服务端 Secret Manager 或环境配置引用。

#### `provider_activation_audit`

保存 Provider 校验、激活、回滚操作的操作者、时间、结果、旧/新配置版本和脱敏错误码，不保存明文凭据。

#### `provider_user_grant`（校级 API 阶段）

当学校 API 需要用户委托令牌时，保存 EasyFill 用户 ID、Provider ID、加密令牌引用、过期时间、授权范围和撤销时间。不得保存校园密码。MVP 只预留迁移，不要求创建实际表。

## 4. 数据生命周期

### 4.1 文件导入

```text
计算 Hash → 查 local_file → 复用或解析 → 写 DocumentUnit
→ 抽取 Fact → 更新 FTS → 更新 Vector
```

事务要求：解析完成前旧版本仍可读取；新版本全部成功后原子切换。失败时保留旧可用版本和错误状态。

### 4.2 任务完成

```text
字段审核 → 新 Excel → 校验与报告 → 用户选择回写
→ 新建 Confirmed Fact → 保留任务证据快照
```

删除历史任务不得自动删除仍被知识库使用的 Confirmed Fact；删除文件不得破坏历史任务中的证据展示快照。

## 5. 迁移与一致性

- 客户端和后端数据库分别维护 schema version。
- 应用启动先备份并执行可回滚迁移。
- 外键开启，删除派生索引使用事务。
- FTS 和 Vector 可从 DocumentUnit 重建，不作为唯一数据源。
- 文件路径使用应用目录相对引用，跨平台禁止持久化硬编码分隔符。
- 所有时间使用 UTC 存储，界面按本地时区显示。

## 6. 安全约束

- 客户端数据库不得保存密码和 Provider Key。
- Token 优先进入系统安全凭据存储，不进入 SQLite 普通字段。
- 后端密码只存强哈希，JWT Secret 只来自环境变量。
- SQL 查询必须参数化；后端仓储查询必须包含 `user_id`。
- 调试导出默认脱敏身份证号、手机号和邮箱。

## 7. MVP 验收

- 相同 Hash 不产生重复 DocumentUnit、FTS 和 Vector 数据。
- 单个文件更新不会重建其他文件索引。
- 文件可处于零个资料组并正常检索。
- 冲突 Fact 可同时返回，不被唯一约束错误覆盖。
- 历史任务可追溯字段、候选、证据、用户操作、校验和产物。
- 客户端数据库包含知识库数据，后端数据库不包含个人资料库表。
