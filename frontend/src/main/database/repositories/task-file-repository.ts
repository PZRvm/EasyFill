import type Database from 'better-sqlite3'
import type { TaskFile, TaskFileRole, TaskFileStatus } from '@shared/contracts/task'
import { nowStoredTime } from '../index'

// task_file 表行级仓储：任务目标表与来源文件受控副本记录的写入/更新/删除/读取。
//
// 表职责（DDL 见 migrations/001-initial-schema.ts）：
// - 每任务至多一个 target_workbook，由部分唯一索引 idx_task_file_single_target 在
//   数据库层强制；source_id 任务内唯一（idx_task_file_task_source），目标表行
//   source_id 必须为 NULL、来源行必须非 NULL（表级 CHECK）。
// - path_ref 是应用管理目录内的相对引用，只存在于 Main 内部模型，永不进入契约 DTO。
//
// 映射决策：
// - 契约 TaskFile 不携带时间戳，created_at/updated_at 由仓储插入时打点、更新时刷新；
// - error 对象 ↔ error_code/error_message 两列：读回的统一错误对象 retryable 固定为
//   false，requestId/details 不持久化（DDL 无对应列，属有意的保真度取舍）；
// - 角色/source_id 一致性与唯一性冲突不做应用层预检查，违反时数据库约束错误原样抛出；
// - 本仓储不提供修改 role/source_id/path_ref 等拷贝期事实的方法，文件身份一经写入不变。

/** task_file 行形状：列名与 001-initial-schema 完全一致，仅作仓储内部映射用。 */
interface TaskFileRow {
  id: string
  task_id: string
  role: TaskFileRole
  source_id: string | null
  name: string
  extension: string
  mime_type: string
  size_bytes: number
  content_hash: string
  path_ref: string
  status: TaskFileStatus
  adapter_id: string | null
  adapter_version: string | null
  estimated_input_units: number | null
  error_code: string | null
  error_message: string | null
  created_at: number
  updated_at: number
}

/** 查询列清单：显式列出而非 SELECT *，避免列漂移时静默读到 undefined。 */
const TASK_FILE_COLUMNS = `id, task_id, role, source_id, name, extension, mime_type, size_bytes,
  content_hash, path_ref, status, adapter_id, adapter_version, estimated_input_units,
  error_code, error_message, created_at, updated_at`

/** 行 → 契约 TaskFile DTO；可选字段仅在列非空时写入键，保证读回形状与契约缺省一致。 */
function toTaskFile(row: TaskFileRow): TaskFile {
  const file: TaskFile = {
    id: row.id,
    taskId: row.task_id,
    role: row.role,
    fileName: row.name,
    extension: row.extension,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    contentHash: row.content_hash,
    status: row.status
  }
  if (row.source_id !== null) file.sourceId = row.source_id
  if (row.adapter_id !== null) file.adapterId = row.adapter_id
  if (row.adapter_version !== null) file.adapterVersion = row.adapter_version
  if (row.estimated_input_units !== null) file.estimatedInputUnits = row.estimated_input_units
  // 读取失败信息只保留 code/message；retryable 的原始取值无法从两列还原（见模块头注释）。
  if (row.error_code !== null) {
    file.error = { code: row.error_code, message: row.error_message ?? '', retryable: false }
  }
  return file
}

/**
 * 写入一条任务文件记录（目标表或来源文件）。
 *
 * pathRef 由调用方（task-file-store 复制流程）提供，是应用目录内相对引用，
 * 与契约 TaskFile 分开传参以保证 Renderer 形状的 DTO 不混入存储细节。
 * 角色约束、source_id 唯一性、任务外键等冲突由数据库约束原样抛出。
 */
export function insertTaskFile(db: Database.Database, file: TaskFile, pathRef: string): void {
  const now = nowStoredTime()
  db.prepare(
    `INSERT INTO task_file (
       id, task_id, role, source_id, name, extension, mime_type, size_bytes, content_hash,
       path_ref, status, adapter_id, adapter_version, estimated_input_units, error_code,
       error_message, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    file.id,
    file.taskId,
    file.role,
    file.sourceId ?? null,
    file.fileName,
    file.extension,
    file.mimeType,
    file.sizeBytes,
    file.contentHash,
    pathRef,
    file.status,
    file.adapterId ?? null,
    file.adapterVersion ?? null,
    file.estimatedInputUnits ?? null,
    file.error?.code ?? null,
    file.error?.message ?? null,
    now,
    now
  )
}

/**
 * 更新任务文件的可变状态列（读取状态、适配器信息、失败错误）。
 *
 * role/source_id/name/extension/mime_type/size_bytes/content_hash/path_ref 属于
 * 拷贝期事实，不提供更新途径；文件不存在或任务归属不符时直接抛错而非静默跳过。
 */
export function updateTaskFile(db: Database.Database, file: TaskFile): void {
  const result = db
    .prepare(
      `UPDATE task_file SET
         status = ?, adapter_id = ?, adapter_version = ?, estimated_input_units = ?,
         error_code = ?, error_message = ?, updated_at = ?
       WHERE id = ? AND task_id = ?`
    )
    .run(
      file.status,
      file.adapterId ?? null,
      file.adapterVersion ?? null,
      file.estimatedInputUnits ?? null,
      file.error?.code ?? null,
      file.error?.message ?? null,
      nowStoredTime(),
      file.id,
      file.taskId
    )
  if (result.changes === 0) {
    throw new Error(`任务文件不存在或归属不符，无法更新：${file.taskId}/${file.id}`)
  }
}

/** 删除一条任务文件记录（作用域限定在该任务内）；返回是否确实删除了行。 */
export function deleteTaskFile(db: Database.Database, taskId: string, taskFileId: string): boolean {
  const result = db
    .prepare('DELETE FROM task_file WHERE id = ? AND task_id = ?')
    .run(taskFileId, taskId)
  return result.changes > 0
}

/** 读取任务全部文件（目标表 + 来源），按写入时间稳定排序；不存在时返回空数组。 */
export function getTaskFiles(db: Database.Database, taskId: string): TaskFile[] {
  const rows = db
    .prepare(
      `SELECT ${TASK_FILE_COLUMNS} FROM task_file
       WHERE task_id = ? ORDER BY created_at ASC, rowid ASC`
    )
    .all(taskId) as TaskFileRow[]
  return rows.map(toTaskFile)
}

/**
 * 按文件行读取其 path_ref（Main 内部相对引用），供服务层定位待清理的物理副本。
 *
 * 契约 DTO 刻意剥离路径，因此删除单个副本时必须经此只读接口回查存储位置；
 * 不存在或已删除返回 null，调用方据此跳过物理清理（行删除是唯一真相）。
 */
export function getTaskFilePathRef(
  db: Database.Database,
  taskId: string,
  taskFileId: string
): string | null {
  const row = db
    .prepare('SELECT path_ref FROM task_file WHERE id = ? AND task_id = ?')
    .get(taskFileId, taskId) as { path_ref: string } | undefined
  return row?.path_ref ?? null
}

/**
 * 读取任务的来源文件 source_id 集合（role = 'source'）。
 *
 * 该集合是"任务来源文件命名空间"的唯一权威定义，字段决策仓储写入前的
 * source_id 越界断言复用本函数，避免两处对同一语义各写一套 SQL。
 */
export function listSourceFileIds(db: Database.Database, taskId: string): string[] {
  const rows = db
    .prepare(
      `SELECT source_id FROM task_file
       WHERE task_id = ? AND role = 'source' AND source_id IS NOT NULL
       ORDER BY created_at ASC, rowid ASC`
    )
    .all(taskId) as { source_id: string }[]
  return rows.map((row) => row.source_id)
}
