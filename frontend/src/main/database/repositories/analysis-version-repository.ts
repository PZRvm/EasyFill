import type Database from 'better-sqlite3'
import { fromStoredTime, nowStoredTime, toStoredTime } from '../index'

// analysis_version 表仓储：分析版本记录的创建与查询。
//
// 表职责（DDL 见 migrations/001-initial-schema.ts 与 002-task-type-prompt.ts）：
// 版本不可变——文件集合、Form Schema、Provider Binding 或提示词变化必须创建
// 新版本行，绝不原地覆盖旧行，因此本仓储只提供插入与查询，不提供任何
// UPDATE/DELETE 方法。file_set_hash 由调用方（任务聚合/服务层）计算后传入，
// 仓储不做哈希推导。
//
// 映射决策：
// - created_at 由仓储打点（版本记录无契约 DTO，时间戳无需调用方控制）；
// - started_at/finished_at/request_id 为可空事实列，调用方可选传入，读回为 null 或 ISO 串；
// - prompt（002 起可空列）为版本身份的一部分：插入时可选携带、读回 null 表示
//   该版本未填写提示词，调用方（聚合层）据此映射为契约的可选键；
// - reason（004 起可空列）为版本的产生原因说明：插入时可选携带、读回 null 表示
//   无说明（004 前的旧行），调用方（聚合层）据此映射为契约的可选键；
// - fill_task.active_analysis_version 存的是版本号而非版本行 id，
//   getActiveAnalysisVersion 据此 JOIN 定位当前版本行。

/** 版本状态枚举，与 DDL CHECK 约束一致。 */
export type AnalysisVersionStatus = 'prepared' | 'analyzing' | 'succeeded' | 'failed' | 'cancelled'

/** 创建新版本的输入：id 由调用方生成（决策、产物、事件都以版本行 id 建立关联）。 */
export type NewAnalysisVersion = {
  id: string
  taskId: string
  version: number
  fileSetHash: string
  providerId: string
  modelId: string
  adapterVersion: string
  capabilityVersion: string
  contextLimit: number
  estimatedInput: number
  reservedOutput: number
  safetyMargin: number
  /** 容量事实列已退役（2026-09）：保留列与读取，类型降为字符串。 */
  budgetStatus: string
  /** 任务提示词（002 起可空列）：生成任务必填、填表任务选填，修改即新版本。 */
  prompt?: string
  /** 版本说明（004 起可空列）：产生该版本的输入变化描述（服务层生成口径），缺省 NULL。 */
  reason?: string
  outputSchemaVersion: string
  requestId?: string
  startedAt?: string
  finishedAt?: string
  status: AnalysisVersionStatus
}

/** 版本行的完整读回形状：可空列读回为 null（不伪装成 undefined，Main 内部记录无契约约束）。 */
export type AnalysisVersionRecord = {
  id: string
  taskId: string
  version: number
  fileSetHash: string
  providerId: string
  modelId: string
  adapterVersion: string
  capabilityVersion: string
  contextLimit: number
  estimatedInput: number
  reservedOutput: number
  safetyMargin: number
  /** 容量事实列已退役（2026-09）：保留列与读取，类型降为字符串。 */
  budgetStatus: string
  /** 任务提示词：未填写时为 null（版本行创建时落库，之后随版本不可变）。 */
  prompt: string | null
  /** 版本说明：迁移 004 前的旧行或未携带时为 null（随版本不可变）。 */
  reason: string | null
  outputSchemaVersion: string
  requestId: string | null
  startedAt: string | null
  finishedAt: string | null
  status: AnalysisVersionStatus
  createdAt: string
}

/** 版本行形状：列名与迁移后的现行 Schema 完全一致（prompt 列见 002 迁移）。 */
interface AnalysisVersionRow {
  id: string
  task_id: string
  version: number
  file_set_hash: string
  provider_id: string
  model_id: string
  adapter_version: string
  capability_version: string
  context_limit: number
  estimated_input: number
  reserved_output: number
  safety_margin: number
  budget_status: string
  prompt: string | null
  reason: string | null
  output_schema_version: string
  request_id: string | null
  started_at: number | null
  finished_at: number | null
  status: AnalysisVersionStatus
  created_at: number
}

/** 查询列清单：显式列出，保证列漂移在类型层暴露。 */
const ANALYSIS_VERSION_COLUMNS = `id, task_id, version, file_set_hash, provider_id, model_id,
  adapter_version, capability_version, context_limit, estimated_input, reserved_output,
  safety_margin, budget_status, prompt, reason, output_schema_version, request_id, started_at,
  finished_at, status, created_at`

/** 行 → 版本记录；时间列经 fromStoredTime 还原为 UTC ISO 字符串。 */
function toAnalysisVersionRecord(row: AnalysisVersionRow): AnalysisVersionRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    version: row.version,
    fileSetHash: row.file_set_hash,
    providerId: row.provider_id,
    modelId: row.model_id,
    adapterVersion: row.adapter_version,
    capabilityVersion: row.capability_version,
    contextLimit: row.context_limit,
    estimatedInput: row.estimated_input,
    reservedOutput: row.reserved_output,
    safetyMargin: row.safety_margin,
    budgetStatus: row.budget_status,
    prompt: row.prompt,
    reason: row.reason,
    outputSchemaVersion: row.output_schema_version,
    requestId: row.request_id,
    startedAt: fromStoredTime(row.started_at),
    finishedAt: fromStoredTime(row.finished_at),
    status: row.status,
    createdAt: fromStoredTime(row.created_at) as string
  }
}

/**
 * 创建新分析版本（只增不改）。重复版本号被 UNIQUE(task_id, version) 拒绝、
 * 任务不存在被外键拒绝，均原样抛出数据库错误；created_at 由本函数打点。
 */
export function insertAnalysisVersion(db: Database.Database, input: NewAnalysisVersion): void {
  db.prepare(
    `INSERT INTO analysis_version (
       id, task_id, version, file_set_hash, provider_id, model_id, adapter_version,
       capability_version, context_limit, estimated_input, reserved_output, safety_margin,
       budget_status, prompt, reason, output_schema_version, request_id, started_at, finished_at,
       status, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    input.id,
    input.taskId,
    input.version,
    input.fileSetHash,
    input.providerId,
    input.modelId,
    input.adapterVersion,
    input.capabilityVersion,
    input.contextLimit,
    input.estimatedInput,
    input.reservedOutput,
    input.safetyMargin,
    input.budgetStatus,
    // 提示词未携带时落 NULL（列可空），读回 null 由聚合层映射为省略键。
    input.prompt ?? null,
    // 版本说明未携带时落 NULL（004 起可空列），读回 null 由摘要层省略展示。
    input.reason ?? null,
    input.outputSchemaVersion,
    input.requestId ?? null,
    input.startedAt !== undefined ? toStoredTime(input.startedAt) : null,
    input.finishedAt !== undefined ? toStoredTime(input.finishedAt) : null,
    input.status,
    nowStoredTime()
  )
}

/** 读取任务全部版本（时间序：创建时间优先，版本号兜底）；无版本时返回空数组。 */
export function listAnalysisVersions(
  db: Database.Database,
  taskId: string
): AnalysisVersionRecord[] {
  const rows = db
    .prepare(
      `SELECT ${ANALYSIS_VERSION_COLUMNS} FROM analysis_version
       WHERE task_id = ? ORDER BY created_at ASC, version ASC`
    )
    .all(taskId) as AnalysisVersionRow[]
  return rows.map(toAnalysisVersionRecord)
}

/**
 * 按版本号读取任务的指定版本行（只读查询【阶段 8 步骤 6】）。
 *
 * 版本行不存在（任务没有该版本号）时返回 null，由调用方决定错误语义：
 * 聚合层（task-repository.loadTaskVersionDetail）映射为 TASK_NOT_FOUND 上抛。
 * 与 getActiveAnalysisVersion 的区别：不经过 fill_task.active_analysis_version，
 * 直接以 (task_id, version) 定位任意历史版本行。
 */
export function getAnalysisVersionByNumber(
  db: Database.Database,
  taskId: string,
  version: number
): AnalysisVersionRecord | null {
  const row = db
    .prepare(
      `SELECT ${ANALYSIS_VERSION_COLUMNS} FROM analysis_version
       WHERE task_id = ? AND version = ?`
    )
    .get(taskId, version) as AnalysisVersionRow | undefined
  return row ? toAnalysisVersionRecord(row) : null
}

/**
 * 读取任务当前生效的版本行（fill_task.active_analysis_version 指向的版本）。
 *
 * 任务不存在或尚未设置活动版本时返回 null；指向的版本行缺失（理论上不应发生，
 * 该列无外键约束）时防御性返回 null，由调用方决定是否按数据损坏处理。
 */
export function getActiveAnalysisVersion(
  db: Database.Database,
  taskId: string
): AnalysisVersionRecord | null {
  const task = db
    .prepare('SELECT active_analysis_version FROM fill_task WHERE id = ?')
    .get(taskId) as { active_analysis_version: number | null } | undefined
  if (!task || task.active_analysis_version === null) return null

  const row = db
    .prepare(
      `SELECT ${ANALYSIS_VERSION_COLUMNS} FROM analysis_version
       WHERE task_id = ? AND version = ?`
    )
    .get(taskId, task.active_analysis_version) as AnalysisVersionRow | undefined
  return row ? toAnalysisVersionRecord(row) : null
}
