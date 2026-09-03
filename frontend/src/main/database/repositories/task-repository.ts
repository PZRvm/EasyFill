import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type {
  AnalysisStep,
  ContextBudget,
  FieldDecision,
  FillReport,
  FillTaskState,
  TaskArtifact,
  TaskFile,
  TaskStatus,
  TaskType
} from '@shared/contracts/task'
import type { ValidationIssue } from '@shared/contracts/report'
import { createEasyFillError } from '@shared/errors'
import type { EasyFillError } from '@shared/errors'
import { fromStoredTime, nowStoredTime, toStoredTime, withTransaction } from '../index'
import {
  getActiveAnalysisVersion,
  insertAnalysisVersion,
  listAnalysisVersions
} from './analysis-version-repository'
import type { AnalysisVersionRecord, AnalysisVersionStatus } from './analysis-version-repository'
import { getFormSchema, saveFormSchema } from './form-schema-repository'
import type { FormSchema } from './form-schema-repository'
import { getFieldDecisions, saveFieldDecisions } from './field-decision-repository'
import {
  deleteTaskFile,
  getTaskFiles,
  insertTaskFile,
  updateTaskFile
} from './task-file-repository'
import {
  appendTaskActivity,
  appendTaskEvent,
  appendValidationIssue,
  insertTaskArtifact,
  listTaskActivities,
  listTaskArtifacts,
  listValidationIssues
} from './task-record-repository'
import type { StoredTaskArtifact, TaskArtifactType, NewTaskEvent } from './task-record-repository'

// 任务聚合仓储：fill_task 行级 CRUD + FillTaskState 聚合的单事务保存与完整重组。
// 本模块是 FillTaskState 读写唯一入口：组合五个叶子仓储，不重复实现它们的 SQL；
// 仅有的直接 SQL 是 fill_task 行（本模块自有表）与三处叶子仓储未提供、但聚合语义
// 必需的语句——活动版本容量列刷新、活动版本 form_schema/field_decision 全量替换、
// validation_issue 先删后插（见 saveAggregate 内注释）。
//
// ===== 聚合字段映射政策 =====
//
// 持久化域（表列）：
// - fill_task：身份与状态（owner/status/name/error/completed_at/active_analysis_version）
//   + task_type（任务类型，创建后不可更改——只经创建路径写入，更新路径不触碰）
//   + presentation_json（只存 { progress, steps }，DDL 注释已约束）；
// - task_file / analysis_version / form_schema / field_decision / validation_issue /
//   task_artifact / user_action / task_event：全部经叶子仓储读写。
//
// 派生域（不持久化，load 时重组，派生函数全部导出供测试与服务层复用）：
// - originalFileName ← 目标 task_file 的 name（无目标表时回落占位文案，对齐 Mock）；
// - providerBinding ← 活动 analysis_version 行（providerId/modelId/adapterVersion/
//   capabilityVersion）；
// - contextBudget ← 活动版本行数值列（providerLimit/estimatedInput/reservedOutput/
//   safetyMargin/status）+ budget_context_json（checkedAt/blockingReasons）；
//   budget_context_json 缺失或损坏时整字段按"未完成容量检查"处理（省略键）；
// - report / outputFileRef / reportRef / outputFileName ← 由 decisions +
//   validationIssues + artifacts 在 load 时派生；"结果已生成"的判据是存在挂在
//   当前活动版本行上的 output_excel 产物（版本 +1 后旧产物仅作历史保留，
//   结果域四键随之消失，对齐 Mock 的 markFileCollectionChanged 语义）；
// - error 的 retryable 读回固定 false（fill_task 只有 code/message 两列，
//   与 task-file-repository 同一保真度取舍）。
//
// ===== saveAggregate 语义（单事务，中途失败整体回滚）=====
//
// 1. fill_task 行 upsert：存在则仅更新聚合拥有的可变列（name/status/error/
//    active_analysis_version/updated_at/presentation_json），不存在则插入完整行；
//    remote_task_id 与 completed_at 不在契约 DTO 中，更新路径不触碰、插入路径置 NULL，
//    由服务层经 updateTaskCore 维护；owner 与已有行不一致视为输入错误。
// 2. 文件集合以入参为准做 diff：新 id 插入（insertTaskFile）、已有 id 仅在状态/
//    适配器/错误列变化时走 updateTaskFile、库内多余行删除（deleteTaskFile）。
// 3. 版本行 insert-if-absent：id 用 randomUUID()，fileSetHash 由调用方经 options 传入
//    （聚合不推导哈希）；版本行已存在时保持身份事实不可变（provider/model/adapter/
//    capability/file_set_hash/output_schema_version 一律不动），仅当本次携带
//    contextBudget 时刷新容量事实列——Mock 语义中容量检查不产生新版本号，若不刷新，
//    同版本稍后完成的容量检查将无法持久化。
// 4. form_schema 与 field_decision 挂到该版本：新版本直接保存；版本行已存在时按
//    "先删后插"全量替换（审核流程在版本号不变的情况下修改决策，写一次语义会让
//    submitReview 无法落库）。旧版本行及其 form_schema/decisions 一律不动（版本不可变）。
// 5. validationIssues 全量同步（先删后插）；artifacts/activities 只增不删（append，
//    跳过已存在 id）；新产物必须经 options.artifactFacts 提供 pathRef/artifactType/
//    contentHash（契约 DTO 不携带存储事实），analysisVersionId 缺省挂到活动版本行。
// 6. 每次成功保存追加一条 task_event（aggregate_saved）审计事件，随事务一并回滚。
//
// saveAggregate 要求 state.analysisVersion 必填：providerBinding 是契约必填字段，
// 而它只能从版本行派生，无版本号的聚合无法满足"保存完成即可完整恢复"。

/** 聚合保存时版本行默认使用的输出 Schema 版本（契约 DTO 不携带，Main 内部常量）。 */
export const AGGREGATE_OUTPUT_SCHEMA_VERSION = 'direct-v1'

/** 每次聚合保存追加的审计事件类型（task_event 只记录摘要，不进契约 DTO）。 */
export const AGGREGATE_SAVED_EVENT_TYPE = 'aggregate_saved'

/** 无目标表任务 originalFileName 的占位文案（对齐 Mock 语义）。 */
export const MISSING_TARGET_FILE_NAME = '尚未选择目标工作簿'

/** fill_task 行的读回形状（Main 内部记录，不含 presentation_json 等快照列）。 */
export interface TaskRecord {
  id: string
  ownerLocalId: string
  remoteTaskId: string | null
  name: string
  /** 任务类型：创建后不可更改（002 迁移列，读出缺省回 form_fill 防御历史异常行）。 */
  taskType: TaskType
  status: TaskStatus
  activeAnalysisVersion: number | null
  completedAt: string | null
  errorCode: string | null
  errorMessage: string | null
  createdAt: string
  updatedAt: string
}

/** createTask 输入：任务 id 与归属由调用方（服务层）决定；taskType 缺省填表任务。 */
export interface NewTaskInput {
  taskId: string
  ownerLocalId: string
  name: string
  taskType?: TaskType
}

/**
 * updateTaskCore 可更新列（fill_task 可变列，不含 updated_at——由本函数统一打点）。
 * 显式传 null 表示清空该列；undefined 表示不触碰。
 */
export interface TaskCorePatch {
  status?: TaskStatus
  errorCode?: string | null
  errorMessage?: string | null
  completedAt?: string | null
  activeAnalysisVersion?: number | null
  remoteTaskId?: string | null
  name?: string
}

/** 新产物的存储事实：契约 TaskArtifact 不携带的持久化列，由登记物理文件的服务层提供。 */
export interface ArtifactStorageFact {
  artifactId: string
  pathRef: string
  artifactType: TaskArtifactType
  contentHash: string
  /** 缺省挂到当前活动版本行。 */
  analysisVersionId?: string
}

/** saveAggregate 的可选项：新版本必需 fileSetHash，其余为缺省值兜底。 */
export interface SaveAggregateOptions {
  /** 新建版本行必需（版本行已存在时不使用）：文件集合哈希由调用方（文件存储层）计算。 */
  fileSetHash?: string
  /** 新建版本行的输出 Schema 版本，缺省 AGGREGATE_OUTPUT_SCHEMA_VERSION。 */
  outputSchemaVersion?: string
  /** 新增产物的存储事实；集合中出现库内尚不存在的 artifactId 时必须提供。 */
  artifactFacts?: readonly ArtifactStorageFact[]
  /** 与聚合同一事务追加的任务事件（如资料库来源回链）：聚合与事件要么同时落库、
   *  要么同时回滚，消除"文件行存在而回链事件缺失"的崩溃窗口（审查 L6 收口）。 */
  taskEvents?: readonly NewTaskEvent[]
}

/** fill_task 行形状：列名与迁移后的现行 Schema 完全一致（task_type/prompt 见 002）。 */
interface FillTaskRow {
  id: string
  owner_local_id: string
  remote_task_id: string | null
  name: string
  task_type: TaskType
  status: TaskStatus
  active_analysis_version: number | null
  created_at: number
  updated_at: number
  completed_at: number | null
  error_code: string | null
  error_message: string | null
  presentation_json: string | null
}

/** 查询列清单：显式列出而非 SELECT *，避免列漂移时静默读到 undefined。 */
const FILL_TASK_COLUMNS = `id, owner_local_id, remote_task_id, name, task_type, status,
  active_analysis_version, created_at, updated_at, completed_at, error_code,
  error_message, presentation_json`

function toTaskRecord(row: Omit<FillTaskRow, 'presentation_json'>): TaskRecord {
  return {
    id: row.id,
    ownerLocalId: row.owner_local_id,
    remoteTaskId: row.remote_task_id,
    name: row.name,
    // 列为 NOT NULL DEFAULT 'form_fill'（002），空值仅可能来自异常写入，缺省回填表任务。
    taskType: row.task_type ?? 'form_fill',
    status: row.status,
    activeAnalysisVersion: row.active_analysis_version,
    completedAt: fromStoredTime(row.completed_at),
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: fromStoredTime(row.created_at) as string,
    updatedAt: fromStoredTime(row.updated_at) as string
  }
}

/** 行不存在时抛统一的 TASK_NOT_FOUND（对齐 Mock 服务的任务缺失语义）。 */
function taskNotFoundError(taskId: string): EasyFillError {
  return createEasyFillError('TASK_NOT_FOUND', `未找到指定任务：${taskId}`, false)
}

// ===== fill_task 行级 CRUD =====

/** 创建任务行（status=draft，无活动版本）；聚合内容随后由 saveAggregate 落库。 */
export function createTask(db: Database.Database, input: NewTaskInput): void {
  const now = nowStoredTime()
  // task_type 只在创建时写入（创建后不可更改）；缺省落列默认值同义的 form_fill。
  db.prepare(
    `INSERT INTO fill_task (id, owner_local_id, name, task_type, status,
       active_analysis_version, created_at, updated_at, completed_at, error_code,
       error_message, presentation_json)
     VALUES (?, ?, ?, ?, 'draft', NULL, ?, ?, NULL, NULL, NULL, NULL)`
  ).run(input.taskId, input.ownerLocalId, input.name, input.taskType ?? 'form_fill', now, now)
}

/**
 * 仅更新 fill_task 的可变列；updated_at 统一打点。
 * 任务不存在抛 TASK_NOT_FOUND；presentation_json 属聚合快照，不在此更新。
 */
export function updateTaskCore(db: Database.Database, taskId: string, patch: TaskCorePatch): void {
  const sets: string[] = []
  const values: Array<string | number | null> = []
  // undefined = 不触碰；显式 null = 清空列。
  if (patch.status !== undefined) {
    sets.push('status = ?')
    values.push(patch.status)
  }
  if (patch.errorCode !== undefined) {
    sets.push('error_code = ?')
    values.push(patch.errorCode)
  }
  if (patch.errorMessage !== undefined) {
    sets.push('error_message = ?')
    values.push(patch.errorMessage)
  }
  if (patch.completedAt !== undefined) {
    sets.push('completed_at = ?')
    values.push(patch.completedAt === null ? null : toStoredTime(patch.completedAt))
  }
  if (patch.activeAnalysisVersion !== undefined) {
    sets.push('active_analysis_version = ?')
    values.push(patch.activeAnalysisVersion)
  }
  if (patch.remoteTaskId !== undefined) {
    sets.push('remote_task_id = ?')
    values.push(patch.remoteTaskId)
  }
  if (patch.name !== undefined) {
    sets.push('name = ?')
    values.push(patch.name)
  }
  sets.push('updated_at = ?')
  values.push(nowStoredTime(), taskId)

  const result = db.prepare(`UPDATE fill_task SET ${sets.join(', ')} WHERE id = ?`).run(...values)
  if (result.changes === 0) throw taskNotFoundError(taskId)
}

/** 读取任务行；不存在抛 TASK_NOT_FOUND。 */
export function getTaskById(db: Database.Database, taskId: string): TaskRecord {
  const row = db
    .prepare(
      `SELECT id, owner_local_id, remote_task_id, name, task_type, status,
         active_analysis_version, created_at, updated_at, completed_at, error_code,
         error_message
       FROM fill_task WHERE id = ?`
    )
    .get(taskId) as Omit<FillTaskRow, 'presentation_json'> | undefined
  if (!row) throw taskNotFoundError(taskId)
  return toTaskRecord(row)
}

/** 按归属列出任务行（最新在前，对齐 Mock 任务列表顺序）；无任务返回空数组。 */
export function listTasksByOwner(db: Database.Database, ownerLocalId: string): TaskRecord[] {
  const rows = db
    .prepare(
      `SELECT id, owner_local_id, remote_task_id, name, task_type, status,
         active_analysis_version, created_at, updated_at, completed_at, error_code,
         error_message
       FROM fill_task WHERE owner_local_id = ? ORDER BY created_at DESC, rowid DESC`
    )
    .all(ownerLocalId) as Omit<FillTaskRow, 'presentation_json'>[]
  return rows.map(toTaskRecord)
}

/** 服务端分页查询：statuses 为 null/空数组表示无状态约束（'all' 筛选）。 */
export interface TaskPageQuery {
  statuses?: readonly TaskStatus[] | null
  page: number
  pageSize: number
}

/** 分页列表返回形状：items 为当前页任务行，total 为满足筛选的总数（供页码钳制）。 */
export interface TaskPageResult {
  items: TaskRecord[]
  total: number
}

/**
 * 按归属分页列出任务行（步骤 8 服务端分页）：
 * - statuses 非空时以 `status IN (...)` 参数化过滤（筛选值 → 状态集合由服务层映射），
 *   null/空数组跳过状态条件（等价 'all'）；
 * - LIMIT/OFFSET 分页 + COUNT 总数，排序与 listTasksByOwner 完全一致（最新在前）。
 *
 * 返回行级 TaskRecord 而非 FillTaskState 聚合：纯草稿无版本行，loadAggregate 返回 null，
 * 草稿派生（deriveDraftTaskState）属服务层引擎职责；聚合组装唯一入口保持在服务层
 * （loadAggregate / 草稿派生按页逐个执行）。本地单用户规模下每页 ≤20 条的逐个组装
 * 代价可接受，避免为分页引入跨表 join 重组聚合的第二条 SQL 路径。
 */
export function listTasksByOwnerPage(
  db: Database.Database,
  ownerLocalId: string,
  query: TaskPageQuery
): TaskPageResult {
  const { statuses, page, pageSize } = query
  // 分页参数属内部约定（IPC 层已按契约校验）：page 从 1 起、pageSize 至少 1，
  // 直接调用（绕过 IPC）时按调用错误抛出，与 library-repository 同口径。
  if (!Number.isInteger(page) || page < 1) {
    throw new Error(`非法分页页码：${page}`)
  }
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new Error(`非法分页大小：${pageSize}`)
  }

  // 状态集合为空数组同样按无约束处理：taskStatusesForFilter 对 'all' 返回 null，
  // 空数组只可能来自调用方失误，绝不能拼出非法的 `IN ()` SQL。
  const statusList = statuses ?? []
  const hasStatusFilter = statusList.length > 0
  const where = hasStatusFilter
    ? `WHERE owner_local_id = ? AND status IN (${statusList.map(() => '?').join(', ')})`
    : 'WHERE owner_local_id = ?'
  const params: Array<string | number> = [ownerLocalId, ...statusList]

  const total = (
    db.prepare(`SELECT COUNT(*) AS count FROM fill_task ${where}`).get(...params) as {
      count: number
    }
  ).count
  const rows = db
    .prepare(
      `SELECT id, owner_local_id, remote_task_id, name, task_type, status,
         active_analysis_version, created_at, updated_at, completed_at, error_code,
         error_message
       FROM fill_task ${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`
    )
    .all(...params, pageSize, (page - 1) * pageSize) as Omit<FillTaskRow, 'presentation_json'>[]

  return { items: rows.map(toTaskRecord), total }
}

/**
 * 删除任务行（返回是否确实删除）。子表行由外键级联清理；任务目录与产物物理文件
 * 的删除清理由服务层负责（文件系统不属于仓储边界）。
 */
export function deleteTaskById(db: Database.Database, taskId: string): boolean {
  const result = db.prepare('DELETE FROM fill_task WHERE id = ?').run(taskId)
  return result.changes > 0
}

// ===== 派生函数（load 重组与测试夹具共用的唯一真相）=====

/** originalFileName ← 目标表文件名；无目标表回落占位文案（对齐 Mock）。 */
export function deriveOriginalFileName(targetFile: TaskFile | undefined): string {
  return targetFile ? targetFile.fileName : MISSING_TARGET_FILE_NAME
}

/**
 * 派生函数所需的产物最小视图：DTO 视图 + 存储类型与所属版本
 * （StoredTaskArtifact 结构兼容）。所属版本用于判定"当前结果域"。
 */
export interface ArtifactView {
  artifactId: string
  version: number
  fileName: string
  artifactType: TaskArtifactType
  /** 所属分析版本行 id；与活动版本一致的产物才构成当前结果域。 */
  analysisVersionId: string
}

/**
 * 取活动版本的最新输出产物（版本号最大者）。结果域存在性判据：
 * Mock 语义中文件集合变化（版本 +1）会清空 report/输出引用但保留历史产物行，
 * 因此只有挂在"当前活动版本"上的输出产物才代表结果已生成。
 */
function latestOutputArtifact(
  artifacts: readonly ArtifactView[],
  activeAnalysisVersionId: string | null
): ArtifactView | undefined {
  const outputs = artifacts.filter(
    (artifact) =>
      artifact.artifactType === 'output_excel' &&
      artifact.analysisVersionId === activeAnalysisVersionId
  )
  if (outputs.length === 0) return undefined
  return outputs.reduce((latest, current) => (current.version > latest.version ? current : latest))
}

/** outputFileName ← 活动版本最新输出产物文件名；无则返回 undefined。 */
export function deriveOutputFileName(
  artifacts: readonly ArtifactView[],
  activeAnalysisVersionId: string | null
): string | undefined {
  return latestOutputArtifact(artifacts, activeAnalysisVersionId)?.fileName
}

/** outputFileRef ← 活动版本最新输出产物 id 的 artifact:// 引用（形态对齐 Mock 夹具）。 */
export function deriveOutputFileRef(
  artifacts: readonly ArtifactView[],
  activeAnalysisVersionId: string | null
): string | undefined {
  const latest = latestOutputArtifact(artifacts, activeAnalysisVersionId)
  return latest ? `artifact://${latest.artifactId}` : undefined
}

/** reportRef ← 任务 id + 活动版本输出产物版本的 report:// 引用（形态对齐 Mock 夹具）。 */
export function deriveReportRef(
  taskId: string,
  artifacts: readonly ArtifactView[],
  activeAnalysisVersionId: string | null
): string | undefined {
  const latest = latestOutputArtifact(artifacts, activeAnalysisVersionId)
  return latest ? `report://${taskId}-v${latest.version}` : undefined
}

/**
 * 由决策与校验问题计算报告摘要并组装 FillReport（语义逐条对齐 Mock 的 createReport）：
 * - recognized=决策总数；confirmed/inferred 按状态计数；userConfirmed 按 userModified 计数；
 * - missing=无有效 finalValue 的决策数；risks=Conflict|Missing 状态计数；
 * - completionRate / sourceCoverageRate 按 Mock 的 toFixed(1) 取整方式计算，
 *   空决策集合时两个比率均为 100；
 * - sourceCoverageRate 只统计 SourceReference 来源：直接来源、带来源候选且已有终值、
 *   或 Conflict 决策已选择的备选带来源，三层任一命中即计入。
 */
export function deriveFillReport(
  taskId: string,
  decisions: readonly FieldDecision[],
  issues: readonly ValidationIssue[]
): FillReport {
  const total = decisions.length
  const missing = decisions.filter((decision) => !decision.finalValue?.trim()).length
  const sourced = decisions.filter(
    (decision) =>
      (decision.sources?.length ?? 0) > 0 ||
      (decision.candidates.some((candidate) => candidate.sources.length > 0) &&
        !!decision.finalValue?.trim()) ||
      (decision.status === 'Conflict' &&
        decision.selectedAlternativeIndex !== undefined &&
        (decision.alternatives?.[decision.selectedAlternativeIndex]?.sources.length ?? 0) > 0)
  ).length
  return {
    taskId,
    recognized: total,
    confirmed: decisions.filter((decision) => decision.status === 'Confirmed').length,
    userConfirmed: decisions.filter((decision) => decision.userModified).length,
    inferred: decisions.filter((decision) => decision.status === 'Inferred').length,
    missing,
    risks: decisions.filter((decision) => ['Conflict', 'Missing'].includes(decision.status)).length,
    completionRate: total === 0 ? 100 : Number((((total - missing) / total) * 100).toFixed(1)),
    sourceCoverageRate: total === 0 ? 100 : Number(((sourced / total) * 100).toFixed(1)),
    fields: structuredClone(decisions as FieldDecision[]),
    issues: structuredClone(issues as ValidationIssue[])
  }
}

// ===== saveAggregate =====

/** 任务状态 → 新建版本行的初始状态（版本行 status 列的取值口径）。 */
function mapTaskStatusToVersionStatus(status: TaskStatus): AnalysisVersionStatus {
  if (status === 'analyzing') return 'analyzing'
  if (status === 'completed') return 'succeeded'
  if (status === 'failed') return 'failed'
  if (status === 'cancelled') return 'cancelled'
  return 'prepared'
}

/** presentation_json 容错解析：损坏或形状不符时降级为 { progress: 0, steps: [] }。 */
function parsePresentationJson(raw: string | null): { progress: number; steps: AnalysisStep[] } {
  if (raw === null) return { progress: 0, steps: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { progress: 0, steps: [] }
  }
  if (typeof parsed !== 'object' || parsed === null) return { progress: 0, steps: [] }
  const record = parsed as Record<string, unknown>
  const progress = typeof record.progress === 'number' ? record.progress : 0
  const steps = Array.isArray(record.steps)
    ? record.steps.filter(
        (step): step is AnalysisStep =>
          typeof step === 'object' &&
          step !== null &&
          typeof (step as Record<string, unknown>).id === 'string' &&
          typeof (step as Record<string, unknown>).label === 'string' &&
          typeof (step as Record<string, unknown>).status === 'string'
      )
    : []
  return { progress, steps }
}

/** budget_context_json 容错解析：无 checkedAt 即视为该版本未完成容量检查。 */
function parseBudgetContext(
  raw: string | null
): { checkedAt: string; blockingReasons: string[] } | undefined {
  if (raw === null) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const record = parsed as Record<string, unknown>
    if (typeof record.checkedAt !== 'string') return undefined
    const blockingReasons = Array.isArray(record.blockingReasons)
      ? record.blockingReasons.filter((reason): reason is string => typeof reason === 'string')
      : []
    return { checkedAt: record.checkedAt, blockingReasons }
  } catch {
    return undefined
  }
}

/** 判断文件可变列（状态/适配器/错误）是否变化，变化才走 updateTaskFile。 */
function fileStatusChanged(existing: TaskFile, incoming: TaskFile): boolean {
  return (
    existing.status !== incoming.status ||
    existing.adapterId !== incoming.adapterId ||
    existing.adapterVersion !== incoming.adapterVersion ||
    existing.estimatedInputUnits !== incoming.estimatedInputUnits ||
    existing.error?.code !== incoming.error?.code ||
    existing.error?.message !== incoming.error?.message
  )
}

/**
 * 单事务保存完整 FillTaskState（语义总览见模块头注释）。
 *
 * files 是聚合的文件集合（目标表 + 来源），pathRef 由文件存储层复制时产出；
 * options 携带新版本必需的 fileSetHash 与新产物的存储事实。
 */
export function saveAggregate(
  db: Database.Database,
  state: FillTaskState,
  files: Array<{ file: TaskFile; pathRef: string }>,
  options?: SaveAggregateOptions
): void {
  // providerBinding 是契约必填字段且只能从版本行派生，无版本号的聚合无法完整恢复。
  // 提前捕获为局部常量：属性收窄不会传入 withTransaction 回调闭包。
  const analysisVersion = state.analysisVersion
  if (analysisVersion === undefined) {
    throw createEasyFillError(
      'INVALID_INPUT',
      'saveAggregate 需要 state.analysisVersion：providerBinding 依赖分析版本行持久化',
      false
    )
  }
  // 防御：文件行归属必须与聚合一致，避免把文件写到其他任务名下。
  const foreignFile = files.find((entry) => entry.file.taskId !== state.taskId)
  if (foreignFile) {
    throw createEasyFillError(
      'INVALID_INPUT',
      `任务文件归属与聚合不一致：${foreignFile.file.taskId} / ${state.taskId}`,
      false
    )
  }

  withTransaction(db, () => {
    // 1. fill_task 行 upsert。
    const existingTask = db
      .prepare('SELECT id, owner_local_id FROM fill_task WHERE id = ?')
      .get(state.taskId) as { id: string; owner_local_id: string } | undefined
    const presentationJson = JSON.stringify({ progress: state.progress, steps: state.steps })
    if (!existingTask) {
      db.prepare(
        `INSERT INTO fill_task (id, owner_local_id, remote_task_id, name, task_type, status,
           active_analysis_version, created_at, updated_at, completed_at, error_code,
           error_message, presentation_json)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`
      ).run(
        state.taskId,
        state.userId,
        state.name,
        // 任务类型只在任务行首次落库时写入，后续更新路径不触碰（创建后不可更改）。
        state.taskType,
        state.status,
        analysisVersion,
        toStoredTime(state.createdAt),
        toStoredTime(state.updatedAt),
        state.error?.code ?? null,
        state.error?.message ?? null,
        presentationJson
      )
    } else {
      // owner 是行的身份事实，聚合保存不允许变更归属。
      if (existingTask.owner_local_id !== state.userId) {
        throw createEasyFillError(
          'INVALID_INPUT',
          `任务归属与已有行不一致：${existingTask.owner_local_id} / ${state.userId}`,
          false
        )
      }
      // remote_task_id / completed_at 不在契约 DTO 中，更新路径不触碰（见模块头注释）。
      db.prepare(
        `UPDATE fill_task SET name = ?, status = ?, active_analysis_version = ?,
           updated_at = ?, error_code = ?, error_message = ?, presentation_json = ?
         WHERE id = ?`
      ).run(
        state.name,
        state.status,
        analysisVersion,
        toStoredTime(state.updatedAt),
        state.error?.code ?? null,
        state.error?.message ?? null,
        presentationJson,
        state.taskId
      )
    }

    // 2. 文件集合 diff：以入参集合为准确立任务文件的最终形态。
    const existingFiles = getTaskFiles(db, state.taskId)
    const existingFileById = new Map(existingFiles.map((file) => [file.id, file]))
    const incomingIds = new Set(files.map((entry) => entry.file.id))
    for (const { file, pathRef } of files) {
      const existing = existingFileById.get(file.id)
      if (!existing) {
        insertTaskFile(db, file, pathRef)
      } else if (fileStatusChanged(existing, file)) {
        updateTaskFile(db, file)
      }
    }
    for (const existing of existingFiles) {
      if (!incomingIds.has(existing.id)) deleteTaskFile(db, state.taskId, existing.id)
    }

    // 3. 版本行 insert-if-absent；已存在时仅刷新容量事实列（不触碰身份事实）。
    const versions = listAnalysisVersions(db, state.taskId)
    const existingVersion = versions.find((row) => row.version === analysisVersion)
    let versionRowId: string
    if (!existingVersion) {
      if (!options?.fileSetHash) {
        throw createEasyFillError(
          'INVALID_INPUT',
          `首次保存分析版本 ${analysisVersion} 必须提供 fileSetHash`,
          false
        )
      }
      versionRowId = randomUUID()
      insertAnalysisVersion(db, {
        id: versionRowId,
        taskId: state.taskId,
        version: analysisVersion,
        fileSetHash: options.fileSetHash,
        providerId: state.providerBinding.providerId,
        modelId: state.providerBinding.modelId,
        adapterVersion: state.providerBinding.adapterVersion,
        // 契约中 capabilityVersion 可选，列上 NOT NULL，缺省以空串占位（读回省略键）。
        capabilityVersion: state.providerBinding.capabilityVersion ?? '',
        // 提示词随版本行落库（§2.4：修改即新版本，版本行存在时此处不再触碰）。
        prompt: state.prompt,
        // 容量未检查时数值列按 0/unknown 落库；budget_context_json 保持 NULL，
        // load 端据此把 contextBudget 派生为缺省，不会读出伪容量。
        contextLimit: state.contextBudget?.providerLimit ?? 0,
        estimatedInput: state.contextBudget?.estimatedInput ?? 0,
        reservedOutput: state.contextBudget?.reservedOutput ?? 0,
        safetyMargin: state.contextBudget?.safetyMargin ?? 0,
        budgetStatus: state.contextBudget?.status ?? 'unknown',
        outputSchemaVersion: options.outputSchemaVersion ?? AGGREGATE_OUTPUT_SCHEMA_VERSION,
        status: mapTaskStatusToVersionStatus(state.status)
      })
      if (state.contextBudget) {
        writeBudgetContextJson(db, versionRowId, state.contextBudget)
      }
    } else {
      versionRowId = existingVersion.id
      if (state.contextBudget) {
        // Mock 语义中容量检查不产生新版本号：同版本稍后完成的容量检查必须能落库，
        // 因此仅刷新容量事实列（版本身份列保持不可变）。
        db.prepare(
          `UPDATE analysis_version SET budget_status = ?, context_limit = ?,
             estimated_input = ?, reserved_output = ?, safety_margin = ?,
             budget_context_json = ?
           WHERE id = ?`
        ).run(
          state.contextBudget.status,
          state.contextBudget.providerLimit,
          state.contextBudget.estimatedInput,
          state.contextBudget.reservedOutput,
          state.contextBudget.safetyMargin,
          JSON.stringify({
            checkedAt: state.contextBudget.checkedAt,
            blockingReasons: state.contextBudget.blockingReasons
          }),
          versionRowId
        )
      }
    }

    // 4. 表单结构与字段决策挂到该版本：版本行已存在时先清后写（审核流程会在
    //    版本号不变的情况下修改决策，纯追加会让同版本二次保存必然撞 UNIQUE）。
    //    只清当前活动版本，旧版本行及其快照一律不动（版本不可变）。
    if (existingVersion) {
      db.prepare('DELETE FROM form_schema WHERE analysis_version_id = ?').run(versionRowId)
      db.prepare('DELETE FROM field_decision WHERE analysis_version_id = ?').run(versionRowId)
    }
    if (state.formSchema) saveFormSchema(db, state.taskId, versionRowId, state.formSchema)
    if (state.decisions.length > 0) {
      saveFieldDecisions(db, state.taskId, versionRowId, state.decisions)
    }

    // 5. 校验问题全量同步（先删后插）：叶子仓储只提供追加，删除由本模块承担。
    db.prepare('DELETE FROM validation_issue WHERE task_id = ?').run(state.taskId)
    for (const issue of state.validationIssues) {
      appendValidationIssue(db, state.taskId, issue)
    }

    // 6. 产物只增不删：新 id 必须携带存储事实（DTO 不含 pathRef 等持久化列）。
    const existingArtifactIds = new Set(
      listTaskArtifacts(db, state.taskId).map((artifact) => artifact.artifactId)
    )
    const artifactFactsById = new Map(
      (options?.artifactFacts ?? []).map((fact) => [fact.artifactId, fact])
    )
    for (const artifact of state.artifacts ?? []) {
      if (existingArtifactIds.has(artifact.artifactId)) continue
      const fact = artifactFactsById.get(artifact.artifactId)
      if (!fact) {
        throw createEasyFillError(
          'INVALID_INPUT',
          `新产物缺少存储事实（pathRef/artifactType/contentHash）：${artifact.artifactId}`,
          false
        )
      }
      insertTaskArtifact(db, state.taskId, {
        artifactId: artifact.artifactId,
        version: artifact.version,
        fileName: artifact.fileName,
        createdAt: artifact.createdAt,
        pathRef: fact.pathRef,
        artifactType: fact.artifactType,
        analysisVersionId: fact.analysisVersionId ?? versionRowId,
        contentHash: fact.contentHash
      })
    }

    // 7. 活动历史只增不删：已登记的 activityId 幂等跳过。
    const existingActivityIds = new Set(
      listTaskActivities(db, state.taskId).map((activity) => activity.activityId)
    )
    for (const activity of state.activities ?? []) {
      if (!existingActivityIds.has(activity.activityId)) {
        appendTaskActivity(db, state.taskId, activity)
      }
    }

    // 8. 调用方要求的领域事件（如资料库来源回链）与聚合同事务追加：
    //    聚合提交成功它们必然存在，聚合失败随事务一起回滚，二者不会失配。
    for (const event of options?.taskEvents ?? []) {
      appendTaskEvent(db, event)
    }

    // 9. 审计事件：每次成功保存一条（失败时随事务回滚，不留"保存成功"的假记录）。
    appendTaskEvent(db, {
      taskId: state.taskId,
      eventType: AGGREGATE_SAVED_EVENT_TYPE,
      status: state.status,
      detail: {
        analysisVersion,
        fileCount: files.length,
        decisionCount: state.decisions.length
      }
    })
  })
}

/** 新建版本行后补写 budget_context_json（insertAnalysisVersion 不感知该扩展列）。 */
function writeBudgetContextJson(
  db: Database.Database,
  versionRowId: string,
  budget: ContextBudget
): void {
  db.prepare('UPDATE analysis_version SET budget_context_json = ? WHERE id = ?').run(
    JSON.stringify({ checkedAt: budget.checkedAt, blockingReasons: budget.blockingReasons }),
    versionRowId
  )
}

// ===== loadAggregate =====

/** 活动版本行 + 检查上下文 → 契约 ContextBudget；数值列即容量事实，estimatedTotal 恒等于三项之和。 */
function deriveContextBudget(
  version: AnalysisVersionRecord,
  context: { checkedAt: string; blockingReasons: string[] }
): ContextBudget {
  return {
    providerId: version.providerId,
    modelId: version.modelId,
    capabilityVersion: version.capabilityVersion,
    providerLimit: version.contextLimit,
    estimatedInput: version.estimatedInput,
    reservedOutput: version.reservedOutput,
    safetyMargin: version.safetyMargin,
    estimatedTotal: version.estimatedInput + version.reservedOutput + version.safetyMargin,
    status: version.budgetStatus,
    checkedAt: context.checkedAt,
    blockingReasons: context.blockingReasons
  }
}

/**
 * 读回完整 FillTaskState（派生域重组规则见模块头注释）。
 *
 * 返回 null 的语义：任务行不存在，或任务行存在但从未整体保存过聚合
 * （active_analysis_version 指向的版本行缺失，providerBinding 无从派生）。
 * 前者是"任务不存在"，后者是"聚合不可恢复"；需要区分时先用 getTaskById 探测行。
 */
export function loadAggregate(db: Database.Database, taskId: string): FillTaskState | null {
  const taskRow = db
    .prepare(`SELECT ${FILL_TASK_COLUMNS} FROM fill_task WHERE id = ?`)
    .get(taskId) as FillTaskRow | undefined
  if (!taskRow) return null

  const activeVersion = getActiveAnalysisVersion(db, taskId)
  if (!activeVersion) return null

  // 文件集合：目标表与来源分离；可选键仅在存在/非空时写入，保证与契约缺省形状一致。
  const files = getTaskFiles(db, taskId)
  const targetFile = files.find((file) => file.role === 'target_workbook')
  const sourceFiles = files.filter((file) => file.role === 'source')

  const decisions = getFieldDecisions(db, activeVersion.id)
  const validationIssues = listValidationIssues(db, taskId)
  const storedArtifacts = listTaskArtifacts(db, taskId)
  const activities = listTaskActivities(db, taskId)
  const formSchema: FormSchema | null = getFormSchema(db, activeVersion.id)

  const presentation = parsePresentationJson(taskRow.presentation_json)
  const state: FillTaskState = {
    taskId,
    userId: taskRow.owner_local_id,
    name: taskRow.name,
    // 任务类型来自 fill_task 行（002 起常驻列），空值防御性回落 form_fill。
    taskType: taskRow.task_type ?? 'form_fill',
    status: taskRow.status,
    analysisVersion: taskRow.active_analysis_version ?? undefined,
    providerBinding: {
      providerId: activeVersion.providerId,
      modelId: activeVersion.modelId,
      adapterVersion: activeVersion.adapterVersion,
      // capabilityVersion 契约可选：空串占位（无绑定时）读回省略键。
      ...(activeVersion.capabilityVersion
        ? { capabilityVersion: activeVersion.capabilityVersion }
        : {})
    },
    originalFileName: deriveOriginalFileName(targetFile),
    progress: presentation.progress,
    steps: presentation.steps,
    decisions,
    validationIssues,
    createdAt: fromStoredTime(taskRow.created_at) as string,
    updatedAt: fromStoredTime(taskRow.updated_at) as string
  }
  if (targetFile) state.targetFile = targetFile
  if (sourceFiles.length > 0) state.sourceFiles = sourceFiles

  // 任务提示词挂当前活动版本行（§2.4）：未填写（NULL）时省略键，与契约可选语义一致。
  if (activeVersion.prompt !== null) state.prompt = activeVersion.prompt

  // 容量上下文：budget_context_json 有 checkedAt 才视为已完成容量检查。
  const budgetContext = parseBudgetContext(
    (
      db
        .prepare('SELECT budget_context_json FROM analysis_version WHERE id = ?')
        .get(activeVersion.id) as { budget_context_json: string | null }
    ).budget_context_json
  )
  if (budgetContext) state.contextBudget = deriveContextBudget(activeVersion, budgetContext)

  if (formSchema) state.formSchema = formSchema

  // 结果域四键联动：活动版本存在输出产物 ⇔ report/outputFileRef/reportRef/outputFileName
  // 同时出现（版本 +1 后旧产物保留为历史，结果域随之消失，对齐 Mock 语义）。
  const latestOutput = latestOutputArtifact(storedArtifacts, activeVersion.id)
  if (latestOutput) {
    state.outputFileRef = `artifact://${latestOutput.artifactId}`
    state.reportRef = `report://${taskId}-v${latestOutput.version}`
    state.outputFileName = latestOutput.fileName
    state.report = deriveFillReport(taskId, decisions, validationIssues)
  }

  if (storedArtifacts.length > 0) {
    state.artifacts = storedArtifacts.map((artifact) => toArtifactDto(artifact))
  }
  if (activities.length > 0) state.activities = activities
  if (taskRow.error_code !== null) {
    // retryable 读回固定 false（fill_task 只有 code/message 两列，保真度取舍见模块头）。
    state.error = {
      code: taskRow.error_code,
      message: taskRow.error_message ?? '',
      retryable: false
    }
  }
  return state
}

/** 存储产物超集 → 契约 TaskArtifact DTO 视图（剥离 pathRef 等存储细节）。 */
function toArtifactDto(artifact: StoredTaskArtifact): TaskArtifact {
  return {
    artifactId: artifact.artifactId,
    artifactType: artifact.artifactType,
    version: artifact.version,
    fileName: artifact.fileName,
    createdAt: artifact.createdAt
  }
}
