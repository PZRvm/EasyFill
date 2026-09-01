import type Database from 'better-sqlite3'
import type { Migration } from './migrator'

// 初始 Schema（版本 1）：任务域 12 张表 + 资料库域 3 张表，共 15 张业务表。
// 字段与约束的权威来源是 docs/architecture/database-design.md（§2.2—§2.12），
// 仓储不得自建表；后续结构演进必须新增编号迁移文件，禁止修改本文件已发布内容。
//
// 约定：
// - 所有时间列统一为 INTEGER，存储 UTC Unix 毫秒（转换助手见 database/index.ts）；
// - 布尔语义列用 INTEGER 0/1 并配 CHECK，避免存入其他整数；
// - 任务表与资料库表之间零外键、零 Join（storage_key/source_id 命名空间互不引用）；
// - path_ref/storage_key 一律为应用管理目录内的 POSIX 风格相对引用，不含绝对路径。

const FILL_TASK_STATUSES = `
    'draft', 'preparing_files', 'checking_context', 'analyzing',
    'awaiting_user_input', 'awaiting_confirmation', 'filling',
    'validating', 'completed', 'failed', 'cancelled'`

const INITIAL_SCHEMA_DDL = `
-- 任务主表：本地任务 UUID 与本地用户空间隔离键（owner_local_id 阶段 2 取会话 userId）。
CREATE TABLE fill_task (
  id                      TEXT PRIMARY KEY,
  owner_local_id          TEXT NOT NULL,
  remote_task_id          TEXT,
  name                    TEXT NOT NULL,
  status                  TEXT NOT NULL CHECK (status IN (${FILL_TASK_STATUSES})),
  active_analysis_version INTEGER,
  created_at              INTEGER NOT NULL,
  updated_at              INTEGER NOT NULL,
  completed_at            INTEGER,
  error_code              TEXT,
  error_message           TEXT,
  -- 展示进度快照（JSON 文本列）：只允许存 { progress, steps }，其余展示态字段一律
  -- 由任务聚合仓储在 load 时从库内事实派生，禁止把整份 FillTaskState 塞进本列。
  presentation_json       TEXT
);

-- 任务文件表：目标表与来源文件的受控副本记录，path_ref 是应用目录内相对引用。
CREATE TABLE task_file (
  id                     TEXT PRIMARY KEY,
  task_id                TEXT NOT NULL REFERENCES fill_task(id) ON DELETE CASCADE,
  role                   TEXT NOT NULL CHECK (role IN ('target_workbook', 'source')),
  source_id              TEXT,
  name                   TEXT NOT NULL,
  extension              TEXT NOT NULL,
  mime_type              TEXT NOT NULL,
  size_bytes             INTEGER NOT NULL CHECK (size_bytes >= 0),
  content_hash           TEXT NOT NULL,
  path_ref               TEXT NOT NULL,
  status                 TEXT NOT NULL CHECK (status IN ('pending', 'reading', 'ready', 'failed')),
  adapter_id             TEXT,
  adapter_version        TEXT,
  estimated_input_units  INTEGER,
  error_code             TEXT,
  error_message          TEXT,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  -- 角色与 source_id 一致性：目标表必须无 source_id，来源文件必须有任务内稳定 source_id。
  CHECK (
    (role = 'target_workbook' AND source_id IS NULL)
    OR (role = 'source' AND source_id IS NOT NULL)
  )
);
-- 每任务单目标表：由部分唯一索引在数据库层强制，而非应用层预检查。
CREATE UNIQUE INDEX idx_task_file_single_target
  ON task_file (task_id) WHERE role = 'target_workbook';
-- source_id 任务内唯一：目标表 source_id 为 NULL（SQLite 唯一索引视 NULL 互不相等），
-- 因此只对非 NULL 行建部分唯一索引。
CREATE UNIQUE INDEX idx_task_file_task_source
  ON task_file (task_id, source_id) WHERE source_id IS NOT NULL;
-- 按任务列出全部文件的常规查询索引。
CREATE INDEX idx_task_file_task ON task_file (task_id);

-- 分析版本表：版本不可变，文件集合/Form Schema/Provider Binding 变化必须新建版本。
CREATE TABLE analysis_version (
  id                   TEXT PRIMARY KEY,
  task_id              TEXT NOT NULL REFERENCES fill_task(id) ON DELETE CASCADE,
  version              INTEGER NOT NULL CHECK (version >= 1),
  file_set_hash        TEXT NOT NULL,
  provider_id          TEXT NOT NULL,
  model_id             TEXT NOT NULL,
  adapter_version      TEXT NOT NULL,
  capability_version   TEXT NOT NULL,
  context_limit        INTEGER NOT NULL CHECK (context_limit >= 0),
  estimated_input      INTEGER NOT NULL CHECK (estimated_input >= 0),
  reserved_output      INTEGER NOT NULL CHECK (reserved_output >= 0),
  safety_margin        INTEGER NOT NULL CHECK (safety_margin >= 0),
  budget_status        TEXT NOT NULL CHECK (budget_status IN ('checking', 'fits', 'exceeded', 'unknown')),
  -- 容量检查上下文（JSON 文本列）：只允许存 { checkedAt, blockingReasons }；
  -- 数值部分（上限/估算/预留/余量/状态）已由上方独立列承载，本列仅补齐契约
  -- ContextBudget 中的检查时间与阻断原因，缺失（NULL）表示该版本尚未完成容量检查。
  budget_context_json  TEXT,
  output_schema_version TEXT NOT NULL,
  request_id           TEXT,
  started_at           INTEGER,
  finished_at          INTEGER,
  status               TEXT NOT NULL CHECK (
    status IN ('prepared', 'analyzing', 'succeeded', 'failed', 'cancelled')
  ),
  created_at           INTEGER NOT NULL,
  UNIQUE (task_id, version)
);

-- Form Schema 表：目标工作簿结构快照，每个分析版本至多一份（部分唯一由 UNIQUE 保证）。
CREATE TABLE form_schema (
  id                     TEXT PRIMARY KEY,
  analysis_version_id    TEXT NOT NULL REFERENCES analysis_version(id) ON DELETE CASCADE,
  workbook_name          TEXT NOT NULL,
  schema_version         TEXT NOT NULL,
  unrecognized_regions_json TEXT NOT NULL DEFAULT '[]',
  created_at             INTEGER NOT NULL,
  UNIQUE (analysis_version_id)
);

-- 表单字段表：字段写入白名单位置与约束，sort_order 维持稳定顺序。
CREATE TABLE form_field (
  id              TEXT PRIMARY KEY,
  form_schema_id  TEXT NOT NULL REFERENCES form_schema(id) ON DELETE CASCADE,
  label           TEXT NOT NULL,
  semantic_type   TEXT,
  sheet           TEXT NOT NULL,
  target_range    TEXT NOT NULL,
  data_type       TEXT NOT NULL CHECK (data_type IN ('string', 'number', 'date', 'boolean')),
  required        INTEGER NOT NULL CHECK (required IN (0, 1)),
  max_length      INTEGER,
  format          TEXT,
  existing_value  TEXT,
  generative      INTEGER NOT NULL CHECK (generative IN (0, 1)),
  sort_order      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_form_field_schema_order ON form_field (form_schema_id, sort_order);

-- 字段决策表：同一分析版本内每个字段至多一条决策结果。
CREATE TABLE field_decision (
  id                     TEXT PRIMARY KEY,
  analysis_version_id    TEXT NOT NULL REFERENCES analysis_version(id) ON DELETE CASCADE,
  field_id               TEXT NOT NULL,
  label                  TEXT NOT NULL,
  required               INTEGER NOT NULL CHECK (required IN (0, 1)),
  status                 TEXT NOT NULL CHECK (
    status IN ('Confirmed', 'Inferred', 'Missing', 'Conflict')
  ),
  proposed_value         TEXT,
  reason                 TEXT,
  final_value            TEXT,
  selected_candidate_index INTEGER,
  user_modified          INTEGER NOT NULL CHECK (user_modified IN (0, 1)) DEFAULT 0,
  requires_review        INTEGER NOT NULL CHECK (requires_review IN (0, 1)),
  model_output_json      TEXT,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  UNIQUE (analysis_version_id, field_id)
);

-- 冲突候选值表：某条字段决策的候选列表，sort_order 维持稳定顺序。
CREATE TABLE field_candidate (
  id          TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL REFERENCES field_decision(id) ON DELETE CASCADE,
  value       TEXT NOT NULL,
  confidence  REAL,
  sort_order  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_field_candidate_decision ON field_candidate (decision_id, sort_order);

-- 来源引用表：decision/candidate 二选一关联；source_id 只允许指向本任务来源文件，
-- 跨表外键无法表达"同任务"语义，由仓储层做应用断言（步骤 5）。
CREATE TABLE source_reference (
  id                  TEXT PRIMARY KEY,
  decision_id         TEXT REFERENCES field_decision(id) ON DELETE CASCADE,
  candidate_id        TEXT REFERENCES field_candidate(id) ON DELETE CASCADE,
  source_id           TEXT NOT NULL,
  file_name_snapshot  TEXT NOT NULL,
  location_json       TEXT,
  excerpt             TEXT,
  created_at          INTEGER NOT NULL,
  CHECK (
    (decision_id IS NULL AND candidate_id IS NOT NULL)
    OR (decision_id IS NOT NULL AND candidate_id IS NULL)
  )
);
CREATE INDEX idx_source_reference_decision ON source_reference (decision_id);
CREATE INDEX idx_source_reference_candidate ON source_reference (candidate_id);

-- 用户操作表：动作枚举由服务层对齐契约定义，此处不设 CHECK 以免锁死扩展；
-- 安全规则：本表与其 JSON 列不得写入任何凭据字段（Token/密码/Secret）。
CREATE TABLE user_action (
  id                   TEXT PRIMARY KEY,
  task_id              TEXT NOT NULL REFERENCES fill_task(id) ON DELETE CASCADE,
  analysis_version_id  TEXT REFERENCES analysis_version(id) ON DELETE CASCADE,
  field_id             TEXT,
  action               TEXT NOT NULL,
  detail_json          TEXT,
  created_at           INTEGER NOT NULL
);
CREATE INDEX idx_user_action_task_time ON user_action (task_id, created_at);

-- 校验问题表：类型与严重级别枚举对齐 validationIssue 契约。
CREATE TABLE validation_issue (
  id                   TEXT PRIMARY KEY,
  task_id              TEXT NOT NULL REFERENCES fill_task(id) ON DELETE CASCADE,
  analysis_version_id  TEXT REFERENCES analysis_version(id) ON DELETE CASCADE,
  field_id             TEXT,
  type                 TEXT NOT NULL CHECK (
    type IN ('required', 'format', 'length', 'logic', 'write_consistency')
  ),
  severity             TEXT NOT NULL CHECK (severity IN ('warning', 'error')),
  message              TEXT NOT NULL,
  artifact_version     INTEGER,
  created_at           INTEGER NOT NULL
);
CREATE INDEX idx_validation_issue_task ON validation_issue (task_id, created_at);

-- 任务产物表：原始目标文件记录不可被输出文件替换（类型 + 版本唯一，
-- 不可变性由仓储层保证，步骤 5 测试覆盖）。
CREATE TABLE task_artifact (
  id                   TEXT PRIMARY KEY,
  task_id              TEXT NOT NULL REFERENCES fill_task(id) ON DELETE CASCADE,
  analysis_version_id  TEXT NOT NULL REFERENCES analysis_version(id) ON DELETE CASCADE,
  artifact_type        TEXT NOT NULL CHECK (
    artifact_type IN ('original_excel', 'output_excel', 'report', 'preview')
  ),
  artifact_version     INTEGER NOT NULL CHECK (artifact_version >= 1),
  file_name            TEXT NOT NULL,
  path_ref             TEXT NOT NULL,
  content_hash         TEXT NOT NULL,
  created_at           INTEGER NOT NULL,
  UNIQUE (task_id, artifact_type, artifact_version)
);
CREATE INDEX idx_task_artifact_task ON task_artifact (task_id, created_at);

-- 任务事件表：只记录状态、错误码、耗时与用量摘要，不记录完整正文。
CREATE TABLE task_event (
  id           TEXT PRIMARY KEY,
  task_id      TEXT NOT NULL REFERENCES fill_task(id) ON DELETE CASCADE,
  event_type   TEXT NOT NULL,
  status       TEXT,
  error_code   TEXT,
  duration_ms  INTEGER,
  usage_json   TEXT,
  detail_json  TEXT,
  created_at   INTEGER NOT NULL
);
CREATE INDEX idx_task_event_task_time ON task_event (task_id, created_at);

-- 资料库条目表：与任务表完全隔离，无外键无 Join；storage_key 永不进入 Renderer DTO；
-- content_hash 仅用于完整性与重复提示查询，不设唯一约束（同 owner 重复以查询发现）。
CREATE TABLE library_entry (
  id             TEXT PRIMARY KEY,
  owner_local_id TEXT NOT NULL,
  name           TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  description    TEXT CHECK (description IS NULL OR length(description) <= 500),
  file_name      TEXT NOT NULL,
  extension      TEXT NOT NULL,
  mime_type      TEXT NOT NULL,
  size_bytes     INTEGER NOT NULL CHECK (size_bytes > 0),
  content_hash   TEXT NOT NULL,
  storage_key    TEXT NOT NULL UNIQUE,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX idx_library_entry_owner_hash ON library_entry (owner_local_id, content_hash);
CREATE INDEX idx_library_entry_owner_updated ON library_entry (owner_local_id, updated_at);

-- 资料库标签表：同一用户空间内标签名唯一。
CREATE TABLE library_tag (
  id             TEXT PRIMARY KEY,
  owner_local_id TEXT NOT NULL,
  name           TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 24),
  created_at     INTEGER NOT NULL,
  UNIQUE (owner_local_id, name)
);

-- 条目-标签关联表：复合主键即 UNIQUE(entry_id, tag_id)；
-- 单条目标签数 ≤20 的上限由服务层在步骤 7 实现（SQLite 无法用约束表达）。
CREATE TABLE library_entry_tag (
  entry_id    TEXT NOT NULL REFERENCES library_entry(id) ON DELETE CASCADE,
  tag_id      TEXT NOT NULL REFERENCES library_tag(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (entry_id, tag_id)
);
CREATE INDEX idx_library_entry_tag_tag ON library_entry_tag (tag_id);
`

/** 版本 1：建立现行 15 张业务表与全部索引/约束。 */
export const initialSchemaMigration: Migration = {
  version: 1,
  name: 'initial-schema',
  up: (db: Database.Database) => {
    db.exec(INITIAL_SCHEMA_DDL)
  }
}
