# 数据库说明（含 ER 图与表职责说明）

> 原 `docs/database/er-diagram.md`（全字段 ER 图 + 表职责 + 两库边界）已于 2026-09-03 合并进本文档（§2.1 / §3.1 / §8），该文件与 `docs/database/` 目录随之删除；本文档是数据库结构的唯一权威来源。

> 版本：3.7（2026-09-04 服务端引擎切换 MySQL 已随迁移批次落地：PyMySQL 2.2.8、0001 基线重置、is_active NULL 语义、每用例独立 schema 测试基建、并发插入验收通过；开发库名 easyfill_rebuild——原版项目遗留的 easyfill 库未触碰）
>
> 更新日期：2026-09-04

## 1. 数据存储原则

EasyFill 只持久化完成和复现填表任务所需的数据，不建设个人知识库。

| 数据层 | 位置 | 保存内容 | 明确不保存 |
|---|---|---|---|
| 客户端 SQLite | Electron 本地 | 本地任务、任务文件、Form Schema、字段决策、来源引用、用户操作、校验和产物引用 | 密码、Provider Key、DocumentUnit、Fact、FTS、Vector |
| 本地文件目录 | Electron 本地 | 目标表、来源文件受控副本、输出文件和报告（适配在服务端执行，不产生本地适配临时文件【3.3 变更】） | 服务端凭据、跨任务知识索引 |
| 后端数据库 | Flask 服务端 | 用户、会话、远程任务、工作流检查点、Provider Binding、临时文件引用和审计 | 客户端绝对路径、长期个人资料库、完整正文日志 |

客户端任务数据库用于历史、恢复和产物版本；后端数据库只服务鉴权、远程工作流和 Provider 文件生命周期。

## 2. 客户端数据库

15 张业务表（任务域 12 + 资料库域 3）总览：

| 表 | 职责 | 域 |
|---|---|---|
| `fill_task` | 任务主表：名称、状态机当前态、活跃分析版本与失败摘要 | 任务 |
| `task_file` | 任务文件：目标表与来源文件受控副本记录（Hash、状态、相对引用） | 任务 |
| `analysis_version` | 不可变分析版本：绑定文件集合 Hash 与 Provider Binding（容量结果列已退役，2026-09） | 任务 |
| `form_schema` | 目标工作簿结构快照：Schema 版本与不可识别区域 | 任务 |
| `form_field` | 表单字段：写入白名单位置、类型与约束 | 任务 |
| `field_decision` | 字段决策：四类状态、建议值、最终值与审核标记 | 任务 |
| `field_candidate` | 冲突候选值：按稳定顺序保存全部候选 | 任务 |
| `source_reference` | 来源引用：决策/候选指向本任务来源文件与位置 | 任务 |
| `user_action` | 用户操作审计：冲突选择、补充、修改与覆盖确认 | 任务 |
| `validation_issue` | 校验问题：类型、严重级别与可读信息 | 任务 |
| `task_artifact` | 任务产物：原始/输出/报告/预览的版本化文件登记 | 任务 |
| `task_event` | 任务事件：状态变化、错误码、耗时与用量摘要 | 任务 |
| `library_entry` | 资料库条目：仅元数据 + 副本存储键 | 资料库 |
| `library_tag` | 资料库标签：用户空间内唯一命名 | 资料库 |
| `library_entry_tag` | 条目-标签关联表 | 资料库 |

### 2.1 ER 图（全字段）

15 张业务表全字段关系图（列、类型与约束注释逐列对齐迁移 DDL；任务域 12 + 资料库域 3；时间列 INTEGER Unix 毫秒（DTO 北京时间读出）、布尔列 INTEGER 0/1）：

```mermaid
erDiagram
    fill_task {
        text id PK "本地任务 UUID"
        text owner_local_id "本地用户空间隔离键"
        text remote_task_id "可空，逻辑关联服务端 remote_task.id"
        text name "任务名称"
        text task_type "form_fill/generate，CHECK，默认 form_fill"
        text status "draft…cancelled 共 11 态"
        integer active_analysis_version "可空，当前分析版本号"
        integer created_at "Unix 毫秒（北京时间读出）"
        integer updated_at "Unix 毫秒（北京时间读出）"
        integer completed_at "可空，完成时间"
        text error_code "可空，脱敏错误码"
        text error_message "可空，失败摘要"
        text presentation_json "仅 { progress, steps } 展示快照"
    }
    task_file {
        text id PK
        text task_id FK "ON DELETE CASCADE"
        text role "target_workbook 或 source"
        text source_id "任务内稳定 ID，目标表为空，部分唯一索引"
        text name "文件名"
        text extension "扩展名"
        text mime_type "MIME 类型"
        integer size_bytes "字节数，CHECK >= 0"
        text content_hash "SHA-256，完整性与重复提示"
        text path_ref "应用目录内相对引用，永不外发"
        text status "pending/reading/ready/failed"
        text adapter_id "可空，后端适配器标识"
        text adapter_version "可空，MarkItDown 封装版本，服务端回填"
        integer estimated_input_units "可空，预计占用粗估值"
        text error_code "可空，读取失败错误码"
        text error_message "可空，读取失败摘要"
        integer created_at "Unix 毫秒（北京时间读出）"
        integer updated_at "Unix 毫秒（北京时间读出）"
    }
    analysis_version {
        text id PK
        text task_id FK "ON DELETE CASCADE"
        integer version "UNIQUE(task_id, version)，版本只增"
        text file_set_hash "文件集合 Hash 稳定摘要"
        text provider_id "Provider Binding"
        text model_id "Provider Binding"
        text adapter_version "适配器版本"
        text capability_version "能力版本"
        integer context_limit "已退役（恒 0）：容量门禁移除 2026-09，列保留兼容既有迁移"
        integer estimated_input "预计输入占用"
        integer reserved_output "输出预留"
        integer safety_margin "安全余量"
        text budget_status "checking/fits/exceeded/unknown"
        text budget_context_json "仅 { checkedAt, blockingReasons }"
        text prompt "可空，任务提示词（生成必填/填表选填）"
        text reason "可空，版本说明（004 起，产生该版本的输入变化）"
        text output_schema_version "模型输出 Schema 版本"
        text request_id "可空，Provider 请求 ID"
        integer started_at "可空，执行开始（Unix 毫秒）"
        integer finished_at "可空，执行结束（Unix 毫秒）"
        text status "prepared/analyzing/succeeded/failed/cancelled"
        integer created_at "Unix 毫秒（北京时间读出）"
    }
    form_schema {
        text id PK
        text analysis_version_id FK, UK "UNIQUE，每版本至多一份"
        text workbook_name "目标工作簿名"
        text schema_version "Schema 结构版本"
        text unrecognized_regions_json "不可识别区域列表，默认 []"
        integer created_at "Unix 毫秒（北京时间读出）"
    }
    form_field {
        text id PK
        text form_schema_id FK "ON DELETE CASCADE"
        text label "字段显示名"
        text semantic_type "可空，语义类型"
        text sheet "写入白名单位置"
        text target_range "写入白名单位置"
        text data_type "string/number/date/boolean"
        integer required "0/1"
        integer max_length "可空，长度约束"
        text format "可空，格式约束"
        text existing_value "可空，原表已有值快照"
        integer generative "0/1，是否允许生成性内容"
        integer sort_order "稳定排序，默认 0"
    }
    field_decision {
        text id PK
        text analysis_version_id FK "ON DELETE CASCADE"
        text field_id "UNIQUE(analysis_version_id, field_id)"
        text label "字段标签版本内快照"
        integer required "必填性版本内快照"
        text status "Confirmed/Inferred/Missing/Conflict"
        text proposed_value "可空，模型建议值"
        text reason "可空，推断/缺失/冲突说明"
        text final_value "可空，审核后最终值"
        integer selected_candidate_index "可空，冲突选择"
        integer user_modified "0/1，默认 0"
        integer requires_review "0/1"
        text model_output_json "可空，Schema 校验后最小原始对象"
        integer created_at "Unix 毫秒（北京时间读出）"
        integer updated_at "Unix 毫秒（北京时间读出）"
    }
    field_candidate {
        text id PK
        text decision_id FK "ON DELETE CASCADE"
        text value "候选值"
        float confidence "可空，模型置信度"
        integer sort_order "稳定排序，默认 0"
    }
    source_reference {
        text id PK
        text decision_id FK "与 candidate_id 二选一，CHECK 强制"
        text candidate_id FK "与 decision_id 二选一，CHECK 强制"
        text source_id "仅指向本任务来源文件"
        text file_name_snapshot "审核展示用名称快照"
        text location_json "可空，page/sheet/range/line/bbox"
        text excerpt "可空，最短依据"
        integer created_at "Unix 毫秒（北京时间读出）"
    }
    user_action {
        text id PK
        text task_id FK "ON DELETE CASCADE"
        text analysis_version_id FK "可空，版本级追溯"
        text field_id "可空，操作针对字段"
        text action "动作枚举，服务层定义"
        text detail_json "可空，禁止写入任何凭据"
        integer created_at "Unix 毫秒（北京时间读出）"
    }
    validation_issue {
        text id PK
        text task_id FK "ON DELETE CASCADE"
        text analysis_version_id FK "可空，版本级追溯"
        text field_id "可空，关联字段"
        text type "required/format/length/logic/write_consistency"
        text severity "warning/error"
        text message "可读问题描述"
        integer artifact_version "可空，关联产物版本"
        integer created_at "Unix 毫秒（北京时间读出）"
    }
    task_artifact {
        text id PK
        text task_id FK "ON DELETE CASCADE"
        text analysis_version_id FK "ON DELETE CASCADE"
        text artifact_type "original_excel/output_excel/report/preview/markdown"
        integer artifact_version "UNIQUE(task_id, type, version)"
        text file_name "产物文件名"
        text path_ref "本地相对引用"
        text content_hash "完整性校验"
        integer created_at "Unix 毫秒（北京时间读出）"
    }
    task_event {
        text id PK
        text task_id FK "ON DELETE CASCADE"
        text event_type "事件类型"
        text status "可空，事件时任务状态"
        text error_code "可空，脱敏错误码"
        integer duration_ms "可空，耗时"
        text usage_json "可空，用量摘要"
        text detail_json "可空，最小上下文，不含正文"
        integer created_at "Unix 毫秒（北京时间读出）"
    }
    library_entry {
        text id PK "条目 UUID"
        text owner_local_id "与 fill_task 同源"
        text name "1-80 字符"
        text description "可空，<=500 字符"
        text file_name "入库文件只读信息"
        text extension "扩展名"
        text mime_type "MIME 类型"
        integer size_bytes "CHECK > 0"
        text content_hash "完整性 Hash，同 owner 重复提示"
        text storage_key UK "相对存储键，不入 Renderer DTO"
        integer created_at "Unix 毫秒（北京时间读出）"
        integer updated_at "Unix 毫秒（北京时间读出）"
    }
    library_tag {
        text id PK
        text owner_local_id "用户空间隔离键"
        text name "1-24 字符，UNIQUE(owner_local_id, name)"
        integer created_at "Unix 毫秒（北京时间读出）"
    }
    library_entry_tag {
        text entry_id PK, FK "复合主键，ON DELETE CASCADE"
        text tag_id PK, FK "复合主键，上限 20 由服务层保证"
        integer created_at "Unix 毫秒（北京时间读出）"
    }

    fill_task ||--o{ task_file : contains
    fill_task ||--o{ analysis_version : produces
    analysis_version ||--o| form_schema : uses
    form_schema ||--o{ form_field : contains
    analysis_version ||--o{ field_decision : returns
    field_decision ||--o{ field_candidate : has
    field_decision ||--o{ source_reference : cites
    field_candidate ||--o{ source_reference : cites
    analysis_version ||--o{ task_artifact : versions
    fill_task ||--o{ user_action : records
    fill_task ||--o{ validation_issue : reports
    fill_task ||--o{ task_artifact : produces
    fill_task ||--o{ task_event : tracks
    library_entry ||--o{ library_entry_tag : has
    library_tag ||--o{ library_entry_tag : groups
```

图注：

- `path_ref`（`task_file`、`task_artifact`）与 `storage_key`（`library_entry`）一律为应用管理目录内的
  POSIX 风格相对引用，禁止绝对路径；`path_ref` 不发送给 Flask，`storage_key` 不进入任何 Renderer DTO。
- `source_reference.decision_id` / `candidate_id` 二选一（数据库 CHECK 强制），两条 cites 边
  不会同时成立。
- `user_action`、`validation_issue` 另带可空 `analysis_version_id` 外键（以列标注，不另画边），
  用于版本级追溯；`task_artifact.analysis_version_id` 为非空外键，单独画 `versions` 边。
- 每任务单目标表与 `source_id` 任务内唯一由部分唯一索引在数据库层强制（见迁移 DDL）。
- 演进登记【3.5 追加，3.6/3.8 修订】（PRD 3.5/3.6/3.8，已随阶段 4 客户端 v2 迁移落地，详见 §2.13）：`fill_task.task_type`（已正式入 §2.2 字段表）、`analysis_version.prompt`（已正式入 §2.4 字段表；生成任务必填 / 填表任务选填）、`task_artifact.artifact_type` 扩 `markdown`。

### 2.2 `fill_task`

任务主表：一个填表任务的本地聚合根，保存名称、状态机当前态、活跃分析版本与失败摘要；`owner_local_id` 实现本地用户空间隔离（阶段 2 取客户端会话 `userId`）。

| 字段 | 说明 |
|---|---|
| `id` | 本地任务 UUID |
| `owner_local_id` | 本地用户空间隔离键 |
| `remote_task_id` | 可空，Flask 远程任务 ID |
| `name` | 任务名称 |
| `task_type` | **任务类型**：`form_fill`（填表）/ `generate`（生成），CHECK 约束，默认 `form_fill` 兼容既有数据；创建后不可更改，决定后续工作流分叉（生成任务无目标表/Form Schema/字段决策）【3.5 追加，已随阶段 4 v2 迁移落地】 |
| `status` | 当前任务状态 |
| `active_analysis_version` | 当前分析版本号 |
| `created_at` / `updated_at` | Unix 毫秒时间戳（DTO 读出为北京时间） |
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

任务文件表：记录目标表（`target_workbook`）与来源文件（`source`）的受控副本；`path_ref` 是应用管理目录内的相对引用，永不外发给 Renderer 或 Flask。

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
| `adapter_id` / `adapter_version` | 后端适配器（MarkItDown 及封装）版本，由服务端适配结果回填【3.3 变更】 |
| `estimated_input_units` | 当前能力版本下的预计占用（客户端元数据粗估，可被服务端精确值覆盖【3.3 变更】） |
| `error_code` / `error_message` | 文件读取失败摘要 |
| `created_at` / `updated_at` | Unix 毫秒时间戳（DTO 读出为北京时间） |

约束：

- 每个任务只能存在一个 `target_workbook`。
- `source_id` 在任务内唯一，不得跨任务复用。
- `content_hash` 不做跨任务唯一约束，不触发知识或解析结果复用。
- `path_ref` 必须是应用管理目录相对引用，不发送给 Flask。

### 2.4 `analysis_version`

分析版本表：不可变版本记录——文件集合、Form Schema 或 Provider Binding 任一变化必须新建版本，不得原地覆盖。容量检查数值列（context_limit/estimated_input/reserved_output/safety_margin/budget_status/budget_context_json）已随容量门禁退役（2026-09）：列结构保留以兼容既有迁移，新版本恒写 0/unknown/NULL，读取路径不再消费。

| 字段 | 说明 |
|---|---|
| `id` / `task_id` / `version` | 分析版本标识 |
| `file_set_hash` | 目标表与来源文件 Hash 集合的稳定摘要 |
| `provider_id` / `model_id` | 固定 Provider Binding |
| `adapter_version` / `capability_version` | 适配器和能力版本 |
| `context_limit` | 【退役】原 Provider 容量上限，现恒 0 |
| `estimated_input` | 预计输入占用 |
| `reserved_output` | 输出预留 |
| `safety_margin` | 安全余量 |
| `budget_status` | checking/fits/exceeded/unknown |
| `budget_context_json` | 【退役】原容量检查表现快照，现恒 NULL |
| `prompt` | **任务提示词（生成任务必填、填表任务选填【3.8 修订】）**：生成任务的生成指令/问题、填表任务的填写口径与特殊约定；本质是提供给 AI 的提示词，填写后随版本进入模型上下文；修改即新版本【3.6/3.7 追加，已随阶段 4 v2 迁移落地】 |
| `reason` | **版本说明（可空，2026-10 追加，已随 `004-version-reason` 迁移落地）**：产生该版本的输入变化描述（创建草稿/选择与更换目标表/添加与移除来源材料/修改提示词），由服务层各编辑入口随版本行一次性写入，之后随版本不可变；004 前的旧行为 NULL，界面按"无说明"省略展示，不伪造历史事实 |
| `output_schema_version` | 模型输出 Schema 版本 |
| `request_id` | 可空，Provider 请求 ID |
| `started_at` / `finished_at` | 执行时间 |
| `status` | prepared/analyzing/succeeded/failed/cancelled |

文件集合、Form Schema 或 Provider Binding 变化时必须新建分析版本，不得原地覆盖。

### 2.5 `form_schema` 与 `form_field`

`form_schema` 是目标工作簿的结构快照（每个分析版本至多一份），`form_field` 是其中的字段清单——两者共同构成 Excel 写入白名单（spec §4.4）。

`form_schema`：

| 字段 | 说明 |
|---|---|
| `id` | Schema UUID |
| `analysis_version_id` | 所属分析版本外键，`UNIQUE`（每版本至多一份 Schema） |
| `workbook_name` | 目标工作簿名 |
| `schema_version` | Schema 结构版本 |
| `unrecognized_regions_json` | 不可识别区域列表（sheet/range/reason），默认 `[]` |
| `created_at` | 创建时间（Unix 毫秒） |

`form_field`：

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
| `sort_order` | 字段稳定排序（列表与写入顺序） |

### 2.6 `field_decision`

字段决策表：模型对单个字段的判定结果（四类状态）与用户审核后的最终值；同一分析版本内每字段至多一条决策。

| 字段 | 说明 |
|---|---|
| `id` / `analysis_version_id` / `field_id` | 标识与关联 |
| `label` / `required` | 字段标签与必填性的版本内快照（审核展示用） |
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

`field_candidate` 保存某条字段决策的冲突候选值，按稳定顺序排列：

| 字段 | 说明 |
|---|---|
| `id` | 候选 UUID |
| `decision_id` | 所属字段决策外键 |
| `value` | 候选值 |
| `confidence` | 可空，模型置信度 |
| `sort_order` | 候选稳定排序 |

`source_reference` 保存决策/候选的来源引用，至少包含：

| 字段 | 说明 |
|---|---|
| `id` | 引用 ID |
| `decision_id` / `candidate_id` | 二选一关联目标 |
| `source_id` | 必须指向当前任务 Source File |
| `file_name_snapshot` | 审核展示用名称快照 |
| `location_json` | page/sheet/range/section/paragraph/line/bbox |
| `excerpt` | 审核所需最短依据，可空 |
| `created_at` | 创建时间（Unix 毫秒） |

来源引用不指向 Fact 或 DocumentUnit，不建立跨任务外键。

### 2.8 `user_action`

用户操作表：人工审核过程的操作审计，记录冲突候选选择、Missing 补充或留空、Inferred 接受/编辑/留空、手动修改、已有值覆盖确认、返回审核和重新生成、任务取消或删除确认。

| 字段 | 说明 |
|---|---|
| `id` | 操作 UUID |
| `task_id` | 任务外键 |
| `analysis_version_id` | 可空，所属分析版本 |
| `field_id` | 可空，操作针对的字段 |
| `action` | 动作枚举（由服务层对齐契约定义，DDL 不设 CHECK 以免锁死扩展） |
| `detail_json` | 可空，操作上下文 |
| `created_at` | 操作时间（Unix 毫秒） |

不得保存 Token、Provider Secret 或校园密码（服务层字段白名单守卫）。

### 2.9 `validation_issue`

校验问题表：写入与导出前确定性校验（必填、格式、长度、逻辑、写入一致性）产出的告警与错误。

| 字段 | 说明 |
|---|---|
| `id` | 问题 UUID |
| `task_id` / `analysis_version_id` | 任务与所属版本（版本可空） |
| `field_id` | 可空，关联字段 |
| `type` | required/format/length/logic/write_consistency |
| `severity` | warning/error |
| `message` | 可读问题描述 |
| `artifact_version` | 可空，关联产物版本 |
| `created_at` | 创建时间（Unix 毫秒） |

### 2.10 `task_artifact`

任务产物表：版本化的产物文件登记（原始目标文件、输出 Excel、报告、预览）；`UNIQUE(task_id, artifact_type, artifact_version)`，原始文件记录不可被输出文件替换。

| 字段 | 说明 |
|---|---|
| `id` / `task_id` | 产物标识和任务外键 |
| `analysis_version_id` | 对应分析版本 |
| `artifact_type` | original_excel/output_excel/report/preview |
| `artifact_version` | 产物版本 |
| `file_name` | 产物文件名 |
| `path_ref` | 本地相对文件引用 |
| `content_hash` | 完整性校验 |
| `created_at` | 创建时间（Unix 毫秒） |

原始文件记录不可被输出文件替换。

### 2.11 `task_event`

任务事件表：任务状态变化、远程请求摘要、重试、取消和清理结果的时序记录——只记录状态、错误码、耗时和用量摘要，不记录完整正文。

| 字段 | 说明 |
|---|---|
| `id` | 事件 UUID |
| `task_id` | 任务外键 |
| `event_type` | 事件类型 |
| `status` | 可空，事件发生时的任务状态 |
| `error_code` | 可空，脱敏错误码 |
| `duration_ms` | 可空，耗时 |
| `usage_json` | 可空，用量摘要（请求 ID、Token 数等脱敏字段） |
| `detail_json` | 可空，最小上下文（不含正文与凭据） |
| `created_at` | 事件时间（Unix 毫秒） |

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
| `created_at` / `updated_at` | Unix 毫秒时间戳（DTO 读出为北京时间） |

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

### 2.13 演进登记：生成任务结构（PRD 3.5，已随阶段 4 v2 迁移落地）【3.5 追加】

生成任务（PRD §5.14）复用现有 15 表，不新增、不删除任何表；三处结构演进已随阶段 4 客户端 v2 迁移（`002-task-type-prompt`，含迁移器外键窗口）落地【3.9 重排，自阶段 6 前移】，§2.1 ER 图已同步补画三处：

- `fill_task.task_type`：已正式登记于 §2.2 字段表【3.5 追加】——任务类型 `form_fill` / `generate`（CHECK 约束，默认 `form_fill` 兼容既有数据，创建后不可更改）；已落地；
- `analysis_version.prompt`：已正式登记于 §2.4 字段表【3.7/3.8 修订】——任务提示词，生成任务必填、填表任务选填（可空列），随版本进入模型上下文；已落地；
- `task_artifact.artifact_type` 的 CHECK 扩展 `markdown` 枚举值：已落地。

生成任务不使用 `form_schema`、`form_field`、`field_decision`、`field_candidate`、`source_reference` 五表（表结构不变，生成任务行不落这五表）；`task_file` 对生成任务只出现 `source` 角色文件（每任务单目标表的部分唯一索引不受影响——零个目标表合法）。

## 3. 后端数据库

7 张 MVP 表总览（`provider_user_grant` 为校级阶段预留，不建表）：

| 表 | 职责 |
|---|---|
| `user_account` | 用户账户：唯一登录名、密码哈希与账户状态 |
| `auth_session` | 会话与 Token 撤销记录（只存 Token ID，不存明文 Token） |
| `remote_task` | 远程任务：工作流状态、Analysis Version 与固定 Provider Binding |
| `workflow_checkpoint` | LangGraph 工作流恢复检查点（最小结构化 State，不含正文） |
| `provider_temporary_file` | Provider 临时文件引用与清理状态跟踪 |
| `provider_config` | Provider 配置：当前 + 上一个可用配置，Secret 只存引用 |
| `provider_activation_audit` | Provider 校验/激活/回滚审计（只追加） |

> 阶段 3 实现细化（2026-09-02；引擎口径随 2026-09-04 裁决修订）：下表补齐字段类型/长度、应用层默认值与索引约定，实现位于 `backend/src/persistence/models.py` 与 `backend/src/persistence/migrations/versions/0001_initial.py`。通用约定：主键为 36 位 UUID 字符串（MySQL 落 `VARCHAR(36)`——SQLAlchemy `String(36)` 原生映射，避免定长补空白语义）；时间列统一中国标准时间（Asia/Shanghai，UTC+8；MySQL `DATETIME` naive 存北京墙钟，口径与原 SQLite 一致）；默认值均为应用层默认（DDL 不设 server default，`0002` 的 `task_type` 既有 server default 保留兼容）；任何表不得出现保存客户端绝对路径的列。**服务端引擎（2026-09-04 裁决，已随迁移批次落地）**：MySQL 8.x（InnoDB、utf8mb4、PyMySQL 驱动），连接经 `EASYFILL_DATABASE_URL`（DSN）注入，测试与开发/生产同引擎；JSON 列使用 MySQL 原生 `JSON` 类型；客户端库不受影响（仍 better-sqlite3）。

### 3.1 ER 图（全字段）

7 张 MVP 表全字段关系图（主键 UUID 字符串、中国标准时间 naive DateTime（北京墙钟）、应用层默认）：

```mermaid
erDiagram
    %% provider_user_grant：校级 API 阶段预留，MVP 不建表（集成测试断言其不存在）
    user_account {
        text id PK "UUID"
        text login_name UK "登录名或邮箱，唯一"
        text password_hash "强哈希+随机盐，不存明文"
        text status "active/disabled，默认 active"
        datetime created_at "北京时间（CST）"
        datetime updated_at "北京时间，行更新时刷新"
    }
    auth_session {
        text token_id PK "Token 标识（如 jti），非 Token 本体"
        text user_id FK "user_account.id，索引"
        integer session_version "默认 1，提升后旧 Token 失效"
        datetime issued_at "北京时间（CST）"
        datetime expires_at "北京时间，索引，供过期清理"
        datetime revoked_at "可空，撤销时间"
    }
    remote_task {
        text id PK "UUID，远程任务 ID"
        text user_id FK "user_account.id，索引"
        text client_task_id "客户端 fill_task.id，仅逻辑关联；复合索引非唯一"
        text status "默认 created，枚举随阶段 4 定稿"
        integer analysis_version "默认 1"
        text task_type "form_fill/generate，默认 form_fill"
        text prompt_hash "可空，任务提示词 SHA-256 指纹"
        text provider_id "Provider Binding，创建后不可变"
        text model_id "Provider Binding，创建后不可变"
        text adapter_version "适配器版本"
        text capability_version "能力版本"
        text file_set_hash "文件集合 SHA-256 摘要"
        text error_code "可空，脱敏错误码"
        datetime created_at "北京时间（CST）"
        datetime updated_at "北京时间，行更新时刷新"
    }
    workflow_checkpoint {
        text id PK "UUID"
        text remote_task_id FK "remote_task.id"
        integer analysis_version "三元组唯一约束成员"
        integer version "默认 1，UNIQUE(任务,版本,序号)"
        text workflow_state "恢复点工作流状态"
        json field_decisions_json "可空，字段决策最小快照"
        json user_input_json "可空，人工审核用户输入"
        json provider_binding_json "可空，Binding 快照，恢复校验"
        json request_summary_json "可空，脱敏请求摘要"
        datetime created_at "北京时间（CST）"
    }
    provider_temporary_file {
        text id PK "UUID，本地记录 ID"
        text remote_task_id FK "remote_task.id"
        integer analysis_version "三元组唯一约束成员"
        text provider_id "所属 Provider"
        text provider_file_id "三元组唯一约束成员"
        text source_id "可空，对应任务来源文件；目标表为空"
        boolean is_target "默认 false"
        text content_hash "文件一致性"
        datetime created_at "北京时间（CST）"
        datetime expires_at "北京时间，索引，供清理扫描"
        text cleanup_status "pending/deleted/expired/failed"
        text cleanup_error_code "可空，脱敏错误码"
    }
    provider_config {
        text id PK "UUID"
        text provider_id "索引；部分唯一 WHERE is_active"
        text adapter_version "适配器版本"
        text capability_version "能力版本"
        text model_id "模型 ID"
        json service_config_json "可空，非敏感服务配置"
        text secret_ref "可空，Secret 引用，绝不存值"
        json capability_snapshot_json "可空，能力快照"
        text health_status "默认 unknown"
        text auth_status "默认 unknown"
        boolean is_active "默认 false"
        datetime checked_at "可空，最近检查时间"
        datetime created_at "北京时间（CST）"
        datetime updated_at "北京时间（CST）"
    }
    provider_activation_audit {
        text id PK "UUID"
        text provider_id "索引"
        text action "verify/activate/rollback"
        text operator "操作者"
        text old_version "可空，旧版本摘要"
        text new_version "可空，新版本摘要"
        text result_code "脱敏结果码"
        datetime created_at "北京时间，只追加无 updated_at"
    }

    user_account ||--o{ auth_session : issues
    user_account ||--o{ remote_task : owns
    remote_task ||--o{ workflow_checkpoint : saves
    remote_task ||--o{ provider_temporary_file : registers
```

图注：

- `provider_config` 独立实体：无外键、不关联任务生命周期；表内保留历史配置行（当前 + 上一个可用），
  激活项靠 `is_active` 与部分唯一索引约束。
- `provider_activation_audit` 为追加型审计表：只插入不更新，经 `provider_id` 与
  `provider_config` 逻辑关联，不建外键。
- `provider_user_grant` 属校级 API 阶段预留：MVP 不建表、不生成迁移（图中仅以注释标注）。
- 演进登记【3.5/3.6 追加】（PRD 3.5/3.6/3.8，已随阶段 4 服务端 v2 迁移落地，详见 §3.9）：`remote_task.task_type` 与 `remote_task.prompt_hash`（已正式入 §3.4 字段表）。

### 3.2 `user_account`

保存用户 ID、唯一登录名或邮箱、密码哈希、状态、创建时间和更新时间。

| 字段 | 类型 | 约束与默认值 |
|---|---|---|
| `id` | String(36) | 主键，UUID |
| `login_name` | String(80) | 非空，唯一（登录名或邮箱） |
| `password_hash` | String(255) | 非空；强哈希 + 随机盐（算法阶段 4 定稿），不存明文 |
| `status` | String(20) | 非空，默认 `active`；值域 `active`/`disabled`（阶段 4 鉴权定稿） |
| `created_at` / `updated_at` | DateTime | 非空，北京时间（CST）；`updated_at` 行更新时刷新 |

### 3.3 `auth_session`

保存 Token ID、用户 ID、签发/过期/撤销时间和会话版本。不得保存明文 Token。

| 字段 | 类型 | 约束与默认值 |
|---|---|---|
| `token_id` | String(64) | 主键；Token 标识（如 JWT `jti`），不是 Token 本体 |
| `user_id` | String(36) | 非空，外键 `user_account.id`；索引 |
| `session_version` | Integer | 非空，默认 1；提升后旧 Token 失效 |
| `issued_at` | DateTime | 非空，北京时间（CST） |
| `expires_at` | DateTime | 非空，北京时间（CST）；索引（过期清理扫描） |
| `revoked_at` | DateTime | 可空，北京时间（CST）；撤销时间 |

### 3.4 `remote_task`

保存：

- 任务 ID、用户 ID 和客户端任务 ID；
- 当前工作流状态和 Analysis Version；
- Provider ID、模型 ID、适配器版本和能力版本；
- 文件集合 Hash；
- 创建/更新时间和错误码。

不得保存客户端绝对路径。任务创建后固定 Provider Binding。

| 字段 | 类型 | 约束与默认值 |
|---|---|---|
| `id` | String(36) | 主键，UUID（远程任务 ID） |
| `user_id` | String(36) | 非空，外键 `user_account.id`；索引 |
| `client_task_id` | String(36) | 非空；客户端任务 ID，与客户端库仅逻辑关联；复合索引 `(user_id, client_task_id)`（非唯一，允许客户端任务重建远程绑定） |
| `status` | String(40) | 非空，默认 `created`；工作流状态枚举随阶段 4 定稿 |
| `analysis_version` | Integer | 非空，默认 1 |
| `task_type` | String(20) | 非空，默认 `form_fill`；值域 `form_fill`/`generate`——服务端工作流分叉依据（生成任务不走 Form Schema 构建、字段决策与人工审核暂停节点）【3.5 追加，已随阶段 4 v2 迁移落地】 |
| `prompt_hash` | String(64) | 可空；任务提示词 SHA-256 指纹（生成任务必填、填表任务有提示词则记录）——用于"重试输入集合不变"的幂等校验：仅修改提示词也会改变该指纹，防止旧提示词重放绕过版本一致性检查【3.6/3.8 追加，已随阶段 4 v2 迁移落地】 |
| `provider_id` / `model_id` / `adapter_version` / `capability_version` | String(64) | 非空；Provider Binding，任务创建后不可变更 |
| `file_set_hash` | String(64) | 非空；文件集合 SHA-256 摘要 |
| `error_code` | String(64) | 可空；脱敏错误码，不保存错误正文 |
| `created_at` / `updated_at` | DateTime | 非空，北京时间（CST） |

### 3.5 `workflow_checkpoint`

只保存恢复所需的最小结构化 State：状态、字段决策、用户输入、版本、Provider Binding 和请求摘要。完整文件正文不得作为长期检查点数据保存。

| 字段 | 类型 | 约束与默认值 |
|---|---|---|
| `id` | String(36) | 主键，UUID |
| `remote_task_id` | String(36) | 非空，外键 `remote_task.id`；参与唯一约束 |
| `analysis_version` | Integer | 非空；所属 Analysis Version |
| `version` | Integer | 非空，默认 1；检查点递增序号 |
| `workflow_state` | String(40) | 非空；恢复点工作流状态 |
| `field_decisions_json` | JSON | 可空；字段决策最小结构化快照 |
| `user_input_json` | JSON | 可空；人工审核用户输入 |
| `provider_binding_json` | JSON | 可空；Provider Binding 快照（provider/model/adapter/capability），恢复时校验一致性 |
| `request_summary_json` | JSON | 可空；请求摘要（请求 ID、用量、耗时等脱敏字段） |
| `created_at` | DateTime | 非空，北京时间（CST） |

约束：`UNIQUE(remote_task_id, analysis_version, version)`，防止同一恢复点重复登记。

### 3.6 `provider_temporary_file`

Provider 临时文件表：登记上传到 Provider 的每个临时对象（任务级、版本级定位），并跟踪其生命周期与清理状态；临时引用不可跨任务复用，任务结束、取消、过期或删除后按能力清理。

| 字段 | 类型 | 约束与默认值 |
|---|---|---|
| `id` | String(36) | 主键，UUID（本地记录 ID） |
| `remote_task_id` | String(36) | 非空，外键 `remote_task.id`；所属任务 |
| `analysis_version` | Integer | 非空；所属任务版本；参与唯一约束 |
| `provider_id` | String(64) | 非空；所属 Provider |
| `provider_file_id` | String(128) | 非空；Provider 临时对象 ID；参与唯一约束 |
| `source_id` | String(64) | 可空；对应任务来源文件 `source_id`，目标表为空 |
| `is_target` | Boolean | 非空，默认 false；目标表标记 |
| `content_hash` | String(64) | 非空；文件一致性 |
| `created_at` | DateTime | 非空，北京时间（CST） |
| `expires_at` | DateTime | 非空，北京时间（CST）；索引（过期清理扫描） |
| `cleanup_status` | String(20) | 非空，默认 `pending`；pending/deleted/expired/failed |
| `cleanup_error_code` | String(64) | 可空，脱敏错误 |

必须对 `(remote_task_id, analysis_version, provider_file_id)` 建立唯一约束。

阶段 8 语义注记【2026-09-07，零结构变更】：本表首个生产写入方随阶段 8 落地——登记对象为服务端任务暂存文件（TaskFileStore；当前百炼 inline 传输无远端对象、Mock 空集语义），`provider_file_id = <file_name>#<content_hash 前 16 位>` 派生；`expired` = 超 `expires_at`（默认 24h TTL）且物理清理已确认，物理清理失败为 `failed`（可重试，启动扫描自动重试）。清理触发点与状态机详见 backend-structure §8 阶段 8 落地口径；列结构不变、无新增迁移。

### 3.7 `provider_config` 与激活审计

`provider_config` 保存 Provider ID、适配器/能力版本、模型 ID、非敏感服务配置、Secret 引用、能力快照、健康/认证状态、是否激活和检查时间。表内保留历史配置行（当前 + 上一个可用），激活项靠 `is_active` 标记。

| 字段 | 类型 | 约束与默认值 |
|---|---|---|
| `id` | String(36) | 主键，UUID |
| `provider_id` | String(64) | 非空；索引；同一 Provider 至多一个激活配置——MySQL 无部分索引，以**唯一索引 `(provider_id, is_active)` + 非激活行 `is_active` 置 NULL**实现（MySQL 唯一索引忽略 NULL；`is_active` 语义改为"激活为 1、非激活为 NULL"，读取方以 `IS NOT NULL` 判定；替代原 SQLite 部分唯一索引 `WHERE is_active`）【2026-09-04 裁决，已落地】 |
| `adapter_version` / `capability_version` / `model_id` | String(64) | 非空 |
| `service_config_json` | JSON | 可空；非敏感服务配置（基地址、超时等） |
| `secret_ref` | String(255) | 可空；Secret 引用（环境变量名/密钥库键名），绝不保存 Secret 值 |
| `capability_snapshot_json` | JSON | 可空；能力快照（上下文上限、MIME、文件数限制等） |
| `health_status` / `auth_status` | String(20) | 非空，默认 `unknown`；值域随 Provider Registry 定稿 |
| `is_active` | Boolean | 可空（MySQL 口径【2026-09-04 裁决】：激活行=1，非激活行=NULL，配合 `(provider_id, is_active)` 唯一索引实现"至多一个激活"；默认应用层给 NULL） |
| `checked_at` | DateTime | 可空，北京时间（CST）；最近检查时间 |
| `created_at` / `updated_at` | DateTime | 非空，北京时间（CST） |

`provider_activation_audit` 保存校验、激活和回滚的操作者、时间、旧/新版本和脱敏结果，不保存明文凭据。审计表只追加：无 `updated_at` 列，仓储层不提供更新方法（阶段 4 守卫）。

| 字段 | 类型 | 约束与默认值 |
|---|---|---|
| `id` | String(36) | 主键，UUID |
| `provider_id` | String(64) | 非空；索引 |
| `action` | String(20) | 非空；`verify`/`activate`/`rollback` |
| `operator` | String(80) | 非空；操作者 |
| `old_version` / `new_version` | String(64) | 可空；旧/新版本摘要（适配器与能力版本组合） |
| `result_code` | String(64) | 非空；脱敏结果码 |
| `created_at` | DateTime | 非空，北京时间（CST） |

### 3.8 `provider_user_grant`（校级 API 阶段）

仅在学校 API 需要用户委托时保存加密令牌引用、过期时间、授权范围和撤销时间。不得保存校园密码。MVP 只预留迁移：阶段 3 不建表、不生成迁移（集成测试断言其不存在）。

### 3.9 演进登记：生成任务的服务端结构（PRD 3.5/3.6/3.8，已随阶段 4 v2 迁移落地）【3.5/3.6 追加】

生成任务与任务提示词落地的服务端结构演进（已正式登记于 §3.4 字段表；已随阶段 4 Alembic v2 迁移 `0002_remote_task_generation` 落地【3.9 重排，自阶段 6 前移】，§3.1 ER 图已同步补画；两列的写入方随阶段 5/6 鉴权与任务 API 落地）：

- `remote_task.task_type`：任务类型 `form_fill`/`generate`（默认 `form_fill` 兼容既有数据）——LangGraph 工作流按其分叉：生成任务跳过 Form Schema 构建节点、字段决策与人工审核暂停，直接进入"适配 → 单次生成 → Markdown 产物校验"（容量节点已移除，2026-09）；
- `remote_task.prompt_hash`：任务提示词的 SHA-256 指纹（生成任务必填、填表任务有提示词则记录），与 `file_set_hash` 共同构成 Analysis Version 的输入指纹对，用于重试幂等与版本一致性校验。

**服务端不保存提示词原文**：原文唯一来源是客户端 `analysis_version.prompt`，随 `DirectAnalysisInput.prompt` 在分析请求中提交；服务端只留指纹，遵循"正文与凭据不入库"的数据最小化原则（§8）。生成任务的模型结果仍不落库（产物在客户端），服务端只维护状态、检查点与临时文件登记。

## 4. 数据生命周期

### 4.1 创建任务与文件准备

```text
创建 fill_task
→ 复制目标表和来源文件到任务目录
→ 计算 Hash
→ 元数据级校验（类型/大小/数量，不解析内容）
→ 保存 task_file 状态
→ 构建 Form Schema
→ 创建 analysis_version
```

来源文件内容适配在 Flask 任务执行时逐文件调用 MarkItDown 完成；适配结果只用于当前任务调用，不得建立跨任务结构化事实或索引【3.3 变更】。

### 4.2 上下文检查与分析

```text
客户端基于元数据粗估并标记 fits（提示性）
→ Flask 逐文件 MarkItDown 适配
→ 基于适配后内容精确复核 Context Budget【3.3 变更】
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
- 重新执行全部文件准备和直接分析；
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

- 服务端引擎与连接（2026-09-04 裁决，已随迁移批次落地）：MySQL 8.x（InnoDB、utf8mb4、PyMySQL 1.2.0），连接经 `EASYFILL_DATABASE_URL` DSN 注入（本地开发实际库名 `easyfill_rebuild`——用户 MySQL 实例中既存的 `easyfill` 库为原版项目遗留，含旧数据且 schema 不同，本仓库不读写不删除）；开发/测试/生产同引擎（pytest 经 `EASYFILL_TEST_MYSQL_URL` 服务器级 DSN 每用例建/删 `easyfill_test_<uuid>` 独立 schema；E2E 用 `easyfill_e2e_<ts>` 一次性库）；迁移基线已重置（0001 按 MySQL 口径首次发布，含 downgrade 的 DROP TABLE 连带回收索引——MySQL 1553 陷阱）；存量 SQLite 开发库不做数据迁移（无生产数据）。
- 客户端和后端数据库分别维护 Schema Version。
- 应用启动前备份并执行可回滚迁移。
- 外键开启，任务版本和产物写入使用事务。
- 文件路径只保存应用目录相对引用，跨平台禁止硬编码分隔符。
- 时间口径统一中国标准时间（Asia/Shanghai，UTC+8）【2026-09-03 裁决】：服务端时间列存北京墙钟（naive）；客户端时间列存 Unix 毫秒（时区无关的时间 instant，本身无时区归属），仓储读出与 DTO 一律输出 `+08:00` 北京时间 ISO 字符串（契约 `z.string().datetime({ offset: true })`）。
- 空文件口径（阶段 2 统一）：0 字节文件在文件存储层即拒绝（`FILE_EMPTY`，不可重试），任务域与资料库域一致，不进入任何表；`task_file.size_bytes` 的 `>= 0` 与 `library_entry.size_bytes` 的 `> 0` 约束仅为数据库层兜底，正常路径不会触达。
- Analysis Version、文件集合 Hash、Provider Binding 和 Form Schema 必须一致。
- 旧知识库表如已存在，迁移策略必须先备份，再停止业务读写；是否删除由单独代码迁移任务决定，本文不授权直接销毁用户数据。
- 本地存储位置约定（阶段 2 落地）：数据库 `userData/easyfill.db`；任务目录 `userData/tasks/<taskId>/`；资料库副本 `userData/library/<storage_key>`（日期分桶 + UUID 文件名并保留扩展名）。`path_ref`/`storage_key` 一律以 POSIX 风格相对引用入库，Windows 分隔符只在 Main 解析时转换。
- `owner_local_id` 阶段 2 口径：鉴权接入 Flask（阶段 4）之前，该键取客户端会话 `userId`（现阶段单本地用户），`fill_task` 与 `library_entry` 两表同源；引入真实账户时再评估既有数据的归属迁移，不在本阶段处理。

## 6. 安全约束

- 客户端数据库不得保存密码和 Provider Secret。
- Token 优先进入系统安全凭据存储。
- SQL 查询必须参数化；任务级归属校验（`user_id` 所有权）由服务层在调用仓储前执行（backend-structure §4 分层：所有权属 Service 层职责），仓储的任务级方法按 `remote_task_id` 定位；阶段 4 服务层落地时必须补越权守卫测试（未登录/越权/过期 Token 被拒）。
- 调试导出默认脱敏身份证号、手机号和邮箱。
- 普通日志只保存文件 Hash 和任务标识，不保存完整正文。
- Provider 临时文件引用视为敏感标识，不向普通客户端或日志公开。

## 7. MVP 验收

- 一个任务只能存在一个目标表并可以存在多个来源文件。
- 同一任务 Source ID 唯一，来源引用只指向本任务文件。
- Hash 不触发跨任务解析或事实复用。
- Analysis Version 能完整绑定文件集合、Form Schema 和 Provider Binding。
- 【已移除，2026-09】容量门禁退役；文件失败不产生可审核字段结果的原则保留。
- 历史任务可追溯字段、来源、用户操作、校验和产物版本。
- 新任务不自动读取旧任务字段结果。
- 客户端和后端均不存在现行 DocumentUnit、Fact、FTS、Vector 或知识回写表。
- Provider 临时文件能够在完成、取消或删除后进入删除或过期状态。
- 原始目标文件记录不会被输出文件覆盖。

## 8. 两库边界与关联约定（原 er-diagram 并入）

- **职责分离**：客户端 SQLite（`userData/easyfill.db`）承载本地任务历史、恢复与产物版本；
  服务端 MySQL 8（外部实例，`EASYFILL_DATABASE_URL` 注入；2026-09-04 裁决，原 `backend/data/easyfill-server.db` SQLite 随实现批次退役）只承载鉴权、远程任务绑定、工作流检查点、
  Provider 临时文件登记与审计。
- **零共享表、零跨库外键**：两库表名交集为空（15 张客户端表 ∩ 7 张服务端表 = ∅，以测试常量断言），
  任何一库的表结构中不存在指向对方库表的外键定义。
- **逻辑关联仅经标识**：
  - 任务：客户端 `fill_task.remote_task_id` 与服务端 `remote_task.id` 互存对方标识
    （服务端侧为 `remote_task.client_task_id`），均为普通列、无约束依赖；客户端任务删除后可重建
    远程绑定（`(user_id, client_task_id)` 复合索引刻意非唯一）。
  - 用户：鉴权接入 Flask（阶段 4）之前，客户端 `owner_local_id` 取本地会话 `userId`（单本地用户）；
    引入真实账户后再评估归属迁移，当前不做跨库用户外键。
- **正文与凭据不入库清单**：
  - 文件正文、完整 Prompt、DocumentUnit / Fact / FTS / Vector —— 两库均不建、不存；
    检查点 JSON 列只保存最小结构化快照。
  - 明文 Token（`auth_session` 只存 Token 标识）、明文密码（只存强哈希 + 盐）、
    Provider Secret 值（`provider_config` 只存 `secret_ref` 引用）、校园密码。
  - 客户端绝对路径 —— 两库表结构均无 path 类列；客户端 `path_ref` / `storage_key`
    只存应用管理目录内相对引用。
  - 错误正文 —— 服务端只保存脱敏 `error_code` / `result_code`，不保存错误详情与堆栈。

## 单后端公开配置补充（2026-10-28）

复用客户端迁移 003 的 `app_meta(key, value)` 保存专用键下的公开配置 JSON（`flaskBaseUrl`、`autoCheckUpdates`），不新增表或迁移，不影响 `install_id`。Token、密钥与本地路径不写入该设置值。已发布迁移保持不变。旧存储的模式字段只在读取归一时丢弃，IPC 更新输入仍严格拒绝未知键。

新草稿先读取真实 Provider Descriptor，再在同一事务建立任务与初始版本，Provider 四元组保持现有非空约束；不存在可从夹具补齐的默认绑定。历史版本只从对应版本行读回，切换当前模型不能改写历史记录。
