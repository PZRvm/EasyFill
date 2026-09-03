import type Database from 'better-sqlite3'
import type { Migration } from './migrator'

// 版本 2：任务类型与提示词结构演进（依据 docs/architecture/database-design.md
// §2.2/§2.4/§2.10/§2.13，阶段 4 落地）。生成任务复用现有 15 表，只做三处变更：
//
// 1. fill_task.task_type：任务类型 form_fill/generate，CHECK 约束 +
//    DEFAULT 'form_fill' 兼容既有数据，创建后不可更改（只经创建路径写入）。
//    SQLite 的 ALTER TABLE 无法调整列序，按 §2.2 的列序要求采用
//    "建新表 → INSERT SELECT 回填 → DROP 旧表 → 改名"重建；
// 2. analysis_version.prompt：任务提示词（生成任务必填、填表任务选填），
//    可空列，随版本进入模型上下文、修改即新版本，直接 ADD COLUMN 落地；
// 3. task_artifact.artifact_type 的 CHECK 扩展 'markdown' 枚举值（生成任务的
//    Markdown 产物），同样以表重建落地，保留 UNIQUE(task_id, artifact_type,
//    artifact_version) 与 idx_task_artifact_task 索引。
//
// 安全规则：fill_task 是被 task_file/analysis_version/task_artifact 等 6 张子表
// 引用的父表，重建必须运行在迁移器的外键窗口内（foreign_keys 关闭，见
// migrator.ts 模块头注释）——否则 DROP 父表会级联清空全部子表数据。重建完成后
// 以 PRAGMA foreign_key_check 空结果断言引用完整性（对齐 SQLite 官方表重建流程），
// 失败即抛错让迁移器回滚整个版本。
//
// 数据原则：v1 既有行一字不丢——task_type 回填 'form_fill'、prompt 保持 NULL。

/** 任务状态枚举，与 001-initial-schema 的 fill_task.status CHECK 完全一致。 */
const FILL_TASK_STATUSES = `
    'draft', 'preparing_files', 'checking_context', 'analyzing',
    'awaiting_user_input', 'awaiting_confirmation', 'filling',
    'validating', 'completed', 'failed', 'cancelled'`

/** fill_task v2 DDL：v1 全部列原样保留，仅在 name 后新增 task_type（§2.2 列序）。 */
const FILL_TASK_V2_DDL = `
CREATE TABLE fill_task_v2 (
  id                      TEXT PRIMARY KEY,
  owner_local_id          TEXT NOT NULL,
  remote_task_id          TEXT,
  name                    TEXT NOT NULL,
  -- 任务类型（§2.13）：默认 form_fill 兼容 v1 既有数据；创建后不可更改，
  -- 由行级仓储只经创建路径写入，本迁移的回填是唯一的历史数据写入方。
  task_type               TEXT NOT NULL DEFAULT 'form_fill' CHECK (
    task_type IN ('form_fill', 'generate')
  ),
  status                  TEXT NOT NULL CHECK (status IN (${FILL_TASK_STATUSES})),
  active_analysis_version INTEGER,
  created_at              INTEGER NOT NULL,
  updated_at              INTEGER NOT NULL,
  completed_at            INTEGER,
  error_code              TEXT,
  error_message           TEXT,
  -- 展示进度快照（JSON 文本列）：只允许存 { progress, steps }，语义与 001 一致。
  presentation_json       TEXT
);`

/** fill_task 回填语句：显式列出全部列，task_type 以常量 'form_fill' 补齐。 */
const FILL_TASK_BACKFILL_SQL = `
INSERT INTO fill_task_v2 (
  id, owner_local_id, remote_task_id, name, task_type, status, active_analysis_version,
  created_at, updated_at, completed_at, error_code, error_message, presentation_json
)
SELECT
  id, owner_local_id, remote_task_id, name, 'form_fill', status, active_analysis_version,
  created_at, updated_at, completed_at, error_code, error_message, presentation_json
FROM fill_task`

/** task_artifact v2 DDL：列与约束照抄 001，仅 artifact_type CHECK 增补 'markdown'。 */
const TASK_ARTIFACT_V2_DDL = `
CREATE TABLE task_artifact_v2 (
  id                   TEXT PRIMARY KEY,
  task_id              TEXT NOT NULL REFERENCES fill_task(id) ON DELETE CASCADE,
  analysis_version_id  TEXT NOT NULL REFERENCES analysis_version(id) ON DELETE CASCADE,
  -- 产物类型（§2.13）：markdown 为生成任务的 Markdown 输出，与 Excel/报告产物
  -- 共用登记链路与唯一约束。
  artifact_type        TEXT NOT NULL CHECK (
    artifact_type IN ('original_excel', 'output_excel', 'report', 'preview', 'markdown')
  ),
  artifact_version     INTEGER NOT NULL CHECK (artifact_version >= 1),
  file_name            TEXT NOT NULL,
  path_ref             TEXT NOT NULL,
  content_hash         TEXT NOT NULL,
  created_at           INTEGER NOT NULL,
  UNIQUE (task_id, artifact_type, artifact_version)
);`

/** task_artifact 回填语句：v1 枚举值全部合法，逐列原样搬运。 */
const TASK_ARTIFACT_BACKFILL_SQL = `
INSERT INTO task_artifact_v2 (
  id, task_id, analysis_version_id, artifact_type, artifact_version, file_name, path_ref,
  content_hash, created_at
)
SELECT
  id, task_id, analysis_version_id, artifact_type, artifact_version, file_name, path_ref,
  content_hash, created_at
FROM task_artifact`

/** 版本 2：任务类型 + 提示词列 + markdown 产物枚举（详细说明见模块头注释）。 */
export const taskTypePromptMigration: Migration = {
  version: 2,
  name: 'task-type-prompt',
  up: (db: Database.Database) => {
    // 1. fill_task 重建：外键窗口内 DROP 被引用的父表不会级联清空子表。
    db.exec(FILL_TASK_V2_DDL)
    db.exec(FILL_TASK_BACKFILL_SQL)
    db.exec('DROP TABLE fill_task')
    db.exec('ALTER TABLE fill_task_v2 RENAME TO fill_task')

    // 2. analysis_version 增可空提示词列（列追加无需重建，NULL 即"未填写"）。
    db.exec('ALTER TABLE analysis_version ADD COLUMN prompt TEXT')

    // 3. task_artifact 重建扩展 CHECK：v1 无索引以外的依赖，重建后补回常规索引。
    db.exec(TASK_ARTIFACT_V2_DDL)
    db.exec(TASK_ARTIFACT_BACKFILL_SQL)
    db.exec('DROP TABLE task_artifact')
    db.exec('ALTER TABLE task_artifact_v2 RENAME TO task_artifact')
    db.exec('CREATE INDEX idx_task_artifact_task ON task_artifact (task_id, created_at)')

    // 4. 引用完整性断言：重建重排了父表身份，必须证明全部子表外键仍指向有效行；
    //    任何违规都让本迁移抛错回滚，绝不带着断链外键提交（库另有迁移前字节级备份兜底）。
    const violations = db.pragma('foreign_key_check') as { table: string }[]
    if (violations.length > 0) {
      throw new Error(`迁移 002 后外键完整性检查失败：${JSON.stringify(violations)}`)
    }
  }
}
