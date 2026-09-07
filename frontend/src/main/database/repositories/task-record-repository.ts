import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { TaskActivity, TaskArtifact } from '@shared/contracts/task'
import type { ValidationIssue } from '@shared/contracts/report'
import { createEasyFillError } from '@shared/errors'
import { fromStoredTime, nowStoredTime, toStoredTime } from '../index'

// task-record 仓储：user_action + validation_issue + task_artifact + task_event 四张
// 任务过程记录表的追加与读取（DDL 见 migrations/001-initial-schema.ts）。
//
// 映射决策与安全规则：
// - user_action ↔ 契约 TaskActivity：写入固定只触碰 USER_ACTION_COLUMN_WHITELIST
//   列，summary 存入 detail_json（JSON 文本列）且不落任何凭据类字段；
//   analysis_version_id 契约不携带，固定写 NULL；契约外审计动作（如
//   overwrite_confirmed）经 appendAuditAction 写入（detail 形态由调用方定义），
//   读侧 listTaskActivities 只映射契约动作闭集——映射不了的行在映射层排除，
//   审计事实原样保留在表内；
// - validation_issue ↔ 契约 ValidationIssue（report.ts）：analysis_version_id 与
//   artifact_version 契约不携带，固定写 NULL，id 由仓储生成；
// - task_artifact ↔ 契约 TaskArtifact + Main 内部超集 StoredTaskArtifact：
//   path_ref/artifact_type/analysis_version_id/content_hash 只存在于 Main，
//   产物行只增不改——不提供任何 UPDATE 方法，同 (task_id, artifact_type,
//   artifact_version) 重复插入被数据库唯一约束拒绝，原始产物因此不可能被输出产物替换；
// - task_event：追加与按任务时间序读取，事件只记录状态、错误码、耗时与用量摘要。
//
// 顺序语义：四张表读取一律 ORDER BY created_at ASC, rowid ASC——同毫秒写入按
// 插入顺序稳定返回，保证测试与服务层的时间线重组结果可预期。

/** user_action 列白名单：仓储写入固定只触碰这些列；新增列必须同步本清单与测试。 */
export const USER_ACTION_COLUMN_WHITELIST = [
  'id',
  'task_id',
  'analysis_version_id',
  'field_id',
  'action',
  'detail_json',
  'created_at'
] as const

/**
 * 契约活动动作闭集（taskActivitySchema 的 action 字面量集合）。
 * user_action 表的 action 列无 CHECK 约束，允许更宽的审计动作（如
 * overwrite_confirmed）；listTaskActivities 是 user_action ↔ 契约 TaskActivity
 * 的映射层，映射不了契约形状的动作行在读侧排除（审计事实仍完整保留在表内）。
 */
const CONTRACT_ACTIVITY_ACTIONS: ReadonlySet<string> = new Set([
  'review_saved',
  'review_reopened',
  'result_generated',
  'exported'
])

/** 产物类型枚举，与 DDL CHECK 约束一致（002 起 markdown 用于生成任务产物）。 */
export type TaskArtifactType = 'original_excel' | 'output_excel' | 'report' | 'preview' | 'markdown'

/**
 * Main 内部产物超集：契约 TaskArtifact（不含存储信息）叠加持久化事实列。
 * analysis_version_id 与 content_hash 在 DDL 中均为 NOT NULL，因此此处不为可空。
 */
export type StoredTaskArtifact = TaskArtifact & {
  pathRef: string
  artifactType: TaskArtifactType
  analysisVersionId: string
  contentHash: string
}

/** 追加任务事件的输入：usage/detail 为可序列化对象摘要。 */
export type NewTaskEvent = {
  taskId: string
  eventType: string
  status?: string
  errorCode?: string
  durationMs?: number
  usage?: Record<string, unknown>
  detail?: Record<string, unknown>
}

/** 任务事件读回形状：可空列读回为 null（Main 内部记录，无契约约束）。 */
export type TaskEvent = {
  id: string
  taskId: string
  eventType: string
  status: string | null
  errorCode: string | null
  durationMs: number | null
  usage: Record<string, unknown> | null
  detail: Record<string, unknown> | null
  createdAt: string
}

/** user_action 行形状（读回用）。 */
interface UserActionRow {
  id: string
  field_id: string | null
  // 表值域宽于契约四值（审计动作 overwrite_confirmed 等也落本列，修复轮 D3 口径对齐）；
  // 契约四值收窄发生在 listTaskActivities 的读侧映射（CONTRACT_ACTIVITY_ACTIONS 过滤）。
  action: string
  detail_json: string | null
  created_at: number
}

/** validation_issue 行形状（读回用）。 */
interface ValidationIssueRow {
  id: string
  field_id: string | null
  type: ValidationIssue['type']
  severity: ValidationIssue['severity']
  message: string
  created_at: number
}

/** task_artifact 行形状。 */
interface TaskArtifactRow {
  id: string
  analysis_version_id: string
  artifact_type: TaskArtifactType
  artifact_version: number
  file_name: string
  path_ref: string
  content_hash: string
  created_at: number
}

/** task_event 行形状。 */
interface TaskEventRow {
  id: string
  task_id: string
  event_type: string
  status: string | null
  error_code: string | null
  duration_ms: number | null
  usage_json: string | null
  detail_json: string | null
  created_at: number
}

// 写入语句直接由白名单拼装列名（标识符来自编译期常量，值全部参数化绑定），
// 保证"白名单即实际写入列"，不可能出现白名单外的列被意外写入。
const INSERT_USER_ACTION_SQL = `INSERT INTO user_action (${USER_ACTION_COLUMN_WHITELIST.join(
  ', '
)}) VALUES (?, ?, ?, ?, ?, ?, ?)`

/**
 * 追加一条用户操作记录（活动历史）。
 * activityId 由调用方生成（契约携带）；analysis_version_id 固定 NULL（契约不携带版本）。
 */
export function appendTaskActivity(
  db: Database.Database,
  taskId: string,
  activity: TaskActivity
): void {
  db.prepare(INSERT_USER_ACTION_SQL).run(
    activity.activityId,
    taskId,
    null,
    activity.fieldId ?? null,
    activity.action,
    // detail 只承载 summary 文本，任何凭据类内容都不进入本表（见模块头安全规则）。
    JSON.stringify({ summary: activity.summary }),
    toStoredTime(activity.createdAt)
  )
}

/** 追加一条用户操作记录（活动历史）的输入形态：审计行由仓储生成 UUID id。 */
export type NewAuditAction = {
  /** 关联分析版本行 id；无版本关联时传 null（DDL 允许 NULL）。 */
  analysisVersionId: string | null
  /** 审计动作（契约外字面量，如 overwrite_confirmed；表列无 CHECK 约束）。 */
  action: string
  fieldId?: string
  /** 审计明细（可序列化对象，如 { fields: [...] }）；由仓储统一 JSON 序列化。 */
  detailJson: Record<string, unknown>
  createdAt: string
}

/**
 * 追加一条契约外审计行（如 overwrite_confirmed 覆盖确认留痕）。
 * 与 appendTaskActivity 共用同一条白名单 INSERT 语句（列集合同构，值全部参数化
 * 绑定）；id 由仓储生成 UUID，刻意避开契约活动的 "-activity-N" 序号空间——
 * listTaskActivities 读侧排除契约外动作后，序号推算不因审计行漂移。
 * detailJson 形态由调用方定义（仓储只负责序列化落 detail_json 列）。
 * 运行时防御（修复轮 B2）：动作字面量混入契约四值（如 exported）会被读侧放行、
 * 缺 summary 字段在 IPC 出口打爆 fillTaskStateSchema——append 时即拒绝。
 */
export function appendAuditAction(
  db: Database.Database,
  taskId: string,
  audit: NewAuditAction
): void {
  if (CONTRACT_ACTIVITY_ACTIONS.has(audit.action)) {
    throw createEasyFillError(
      'INVALID_INPUT',
      `审计动作不得使用契约活动字面量：${audit.action}`,
      false
    )
  }
  db.prepare(INSERT_USER_ACTION_SQL).run(
    randomUUID(),
    taskId,
    audit.analysisVersionId,
    audit.fieldId ?? null,
    audit.action,
    JSON.stringify(audit.detailJson),
    toStoredTime(audit.createdAt)
  )
}

/**
 * 按任务时间序读取活动历史；detail_json 损坏时 summary 降级为空串而非抛错。
 * 契约外动作行（如审计动作）在映射层排除：taskActivitySchema 的 action 是四值
 * 枚举，映射不了的行不进入契约形状（原始行仍保留在 user_action 表内）。
 */
export function listTaskActivities(db: Database.Database, taskId: string): TaskActivity[] {
  const rows = db
    .prepare(
      `SELECT id, field_id, action, detail_json, created_at FROM user_action
       WHERE task_id = ? ORDER BY created_at ASC, rowid ASC`
    )
    .all(taskId) as UserActionRow[]
  // 契约外动作在映射层排除（类型谓词收窄 action 为契约四值）；原始行仍保留在
  // user_action 表内，审计完整性不受读侧过滤影响。
  const isContractAction = (
    row: UserActionRow
  ): row is UserActionRow & { action: TaskActivity['action'] } =>
    CONTRACT_ACTIVITY_ACTIONS.has(row.action)
  return rows.filter(isContractAction).map((row) => {
    const activity: TaskActivity = {
      activityId: row.id,
      action: row.action,
      summary: readSummary(row.detail_json),
      createdAt: fromStoredTime(row.created_at) as string
    }
    if (row.field_id !== null) activity.fieldId = row.field_id
    return activity
  })
}

/** 追加一条校验问题记录；id 由仓储生成，type/severity 非法值由 DDL CHECK 拒绝。 */
export function appendValidationIssue(
  db: Database.Database,
  taskId: string,
  issue: ValidationIssue
): void {
  db.prepare(
    `INSERT INTO validation_issue (
       id, task_id, analysis_version_id, field_id, type, severity, message, artifact_version,
       created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    randomUUID(),
    taskId,
    null,
    issue.fieldId ?? null,
    issue.type,
    issue.severity,
    issue.message,
    null,
    nowStoredTime()
  )
}

/** 按任务时间序读取校验问题；fieldId 仅在列非空时写入键。 */
export function listValidationIssues(db: Database.Database, taskId: string): ValidationIssue[] {
  const rows = db
    .prepare(
      `SELECT id, field_id, type, severity, message, created_at FROM validation_issue
       WHERE task_id = ? ORDER BY created_at ASC, rowid ASC`
    )
    .all(taskId) as ValidationIssueRow[]
  return rows.map((row) => {
    const issue: ValidationIssue = {
      type: row.type,
      severity: row.severity,
      message: row.message
    }
    if (row.field_id !== null) issue.fieldId = row.field_id
    return issue
  })
}

/**
 * 登记一条任务产物（只增不改）。重复登记同 (task_id, artifact_type, artifact_version)
 * 被数据库唯一约束原样拒绝——原始产物行不可能被输出产物顶替，也没有任何更新
 * path_ref/artifact_type 的方法暴露给调用方。
 */
export function insertTaskArtifact(
  db: Database.Database,
  taskId: string,
  artifact: StoredTaskArtifact
): void {
  db.prepare(
    `INSERT INTO task_artifact (
       id, task_id, analysis_version_id, artifact_type, artifact_version, file_name, path_ref,
       content_hash, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    artifact.artifactId,
    taskId,
    artifact.analysisVersionId,
    artifact.artifactType,
    artifact.version,
    artifact.fileName,
    artifact.pathRef,
    artifact.contentHash,
    toStoredTime(artifact.createdAt)
  )
}

/** 按任务时间序读取产物（Main 内部超集形状）；task_id 作用域外不可见。 */
export function listTaskArtifacts(db: Database.Database, taskId: string): StoredTaskArtifact[] {
  const rows = db
    .prepare(
      `SELECT id, analysis_version_id, artifact_type, artifact_version, file_name, path_ref,
         content_hash, created_at
       FROM task_artifact WHERE task_id = ? ORDER BY created_at ASC, rowid ASC`
    )
    .all(taskId) as TaskArtifactRow[]
  return rows.map((row) => ({
    artifactId: row.id,
    version: row.artifact_version,
    fileName: row.file_name,
    createdAt: fromStoredTime(row.created_at) as string,
    pathRef: row.path_ref,
    artifactType: row.artifact_type,
    analysisVersionId: row.analysis_version_id,
    contentHash: row.content_hash
  }))
}

/**
 * 取产物的存储相对引用，供导出流程定位物理文件。
 * 产物不存在或不属于该任务时返回 null，由调用方决定错误处理。
 */
export function getArtifactPathRef(
  db: Database.Database,
  taskId: string,
  artifactId: string
): string | null {
  const row = db
    .prepare('SELECT path_ref FROM task_artifact WHERE id = ? AND task_id = ?')
    .get(artifactId, taskId) as { path_ref: string } | undefined
  return row ? row.path_ref : null
}

/** 追加一条任务事件并返回完整读回形状（含仓储生成的 id 与打点时间）。 */
export function appendTaskEvent(db: Database.Database, event: NewTaskEvent): TaskEvent {
  const id = randomUUID()
  const createdAt = nowStoredTime()
  db.prepare(
    `INSERT INTO task_event (
       id, task_id, event_type, status, error_code, duration_ms, usage_json, detail_json,
       created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    event.taskId,
    event.eventType,
    event.status ?? null,
    event.errorCode ?? null,
    event.durationMs ?? null,
    event.usage !== undefined ? JSON.stringify(event.usage) : null,
    event.detail !== undefined ? JSON.stringify(event.detail) : null,
    createdAt
  )
  return {
    id,
    taskId: event.taskId,
    eventType: event.eventType,
    status: event.status ?? null,
    errorCode: event.errorCode ?? null,
    durationMs: event.durationMs ?? null,
    usage: event.usage !== undefined ? event.usage : null,
    detail: event.detail !== undefined ? event.detail : null,
    createdAt: fromStoredTime(createdAt) as string
  }
}

/** 按任务时间序读取事件；usage/detail JSON 列损坏时降级为 null。 */
export function listTaskEvents(db: Database.Database, taskId: string): TaskEvent[] {
  const rows = db
    .prepare(
      `SELECT id, task_id, event_type, status, error_code, duration_ms, usage_json, detail_json,
         created_at
       FROM task_event WHERE task_id = ? ORDER BY created_at ASC, rowid ASC`
    )
    .all(taskId) as TaskEventRow[]
  return rows.map((row) => ({
    id: row.id,
    taskId: row.task_id,
    eventType: row.event_type,
    status: row.status,
    errorCode: row.error_code,
    durationMs: row.duration_ms,
    usage: parseJsonObject(row.usage_json),
    detail: parseJsonObject(row.detail_json),
    createdAt: fromStoredTime(row.created_at) as string
  }))
}

/** 容错解析 detail_json 中的 summary：损坏或形状不符时返回空串（不抛错）。 */
function readSummary(raw: string | null): string {
  const parsed = parseJsonObject(raw)
  if (parsed !== null && typeof parsed.summary === 'string') return parsed.summary
  return ''
}

/** 容错解析 JSON 对象列：非法 JSON 或非对象时返回 null。 */
function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}
