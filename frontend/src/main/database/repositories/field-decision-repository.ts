import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type {
  Candidate,
  FieldDecision,
  SourceLocation,
  SourceReference
} from '@shared/contracts/task'
import { createEasyFillError } from '@shared/errors'
import { nowStoredTime, withTransaction } from '../index'
import { listSourceFileIds } from './task-file-repository'

// field_decision + field_candidate + source_reference 三表仓储：
// 按分析版本批量保存与读取契约 FieldDecision[]（含完整嵌套结构）。
//
// 表职责（DDL 见 migrations/001-initial-schema.ts）：
// - field_decision：同版本内每字段至多一条（UNIQUE(analysis_version_id, field_id)）；
// - field_candidate：决策的候选值列表，sort_order 维持候选顺序；
// - source_reference：decision/candidate 二选一关联（表级 CHECK），记录来源快照。
//
// 嵌套映射决策：
// - candidates → field_candidate 行；候选的 sources → source_reference(candidate_id)；
// - 决策直接来源 sources → source_reference(decision_id 且 candidate_id 为 NULL)；
// - alternatives / selectedAlternativeIndex / inferenceReason 没有独立列，作为
//   "模型原始输出"整体序列化进 model_output_json（读取时容错解析，损坏即视为缺失）；
// - location → location_json 文本列，读取时容错解析；
// - 空数组集合（sources: [] / alternatives: []）不持久化语义，读回时省略键，
//   消费方以 "键不存在" 与 "空数组" 等价处理（契约层面两者语义相同）；
// - source_reference.source_id 只允许指向本任务的来源文件：跨表外键无法表达
//   "属于同一任务" 的语义，写入前由本仓储做应用层断言，越界抛稳定 INVALID_INPUT。

/** model_output_json 中持久化的模型原始输出形状。 */
interface ModelOutputPayload {
  alternatives?: Array<{ value: string; sources: SourceReference[] }>
  selectedAlternativeIndex?: number
  inferenceReason?: string
}

/** field_decision 行形状：列名与 001-initial-schema 完全一致。 */
interface FieldDecisionRow {
  id: string
  field_id: string
  label: string
  required: number
  status: FieldDecision['status']
  proposed_value: string | null
  reason: string | null
  final_value: string | null
  selected_candidate_index: number | null
  user_modified: number
  requires_review: number
  model_output_json: string | null
}

/** field_candidate 行形状。 */
interface FieldCandidateRow {
  id: string
  decision_id: string
  value: string
  confidence: number | null
}

/** source_reference 行形状。 */
interface SourceReferenceRow {
  id: string
  decision_id: string | null
  candidate_id: string | null
  source_id: string
  file_name_snapshot: string
  location_json: string | null
  excerpt: string | null
}

/**
 * 按分析版本批量保存字段决策（单事务：决策、候选、来源引用同批落库）。
 *
 * 写入前的来源断言在事务开始前执行：任何 source_id 不属于当前任务的
 * 来源文件集合（task_file.role = 'source'）即抛 INVALID_INPUT，不会留下半写状态；
 * 同版本重复保存同字段由 UNIQUE(analysis_version_id, field_id) 拒绝并整体回滚。
 */
export function saveFieldDecisions(
  db: Database.Database,
  taskId: string,
  analysisVersionId: string,
  decisions: readonly FieldDecision[]
): void {
  // 应用层断言：来源命名空间以任务为单位，引用其他任务的 source_id 视为输入错误。
  const knownSourceIds = new Set(listSourceFileIds(db, taskId))
  const offending = collectReferencedSourceIds(decisions).filter(
    (sourceId) => !knownSourceIds.has(sourceId)
  )
  if (offending.length > 0) {
    const unique = [...new Set(offending)]
    throw createEasyFillError(
      'INVALID_INPUT',
      `来源引用指向不属于当前任务的来源文件：${unique.join(', ')}`,
      false,
      { sourceIds: unique.join(',') }
    )
  }

  withTransaction(db, () => {
    const now = nowStoredTime()
    const insertDecision = db.prepare(
      `INSERT INTO field_decision (
         id, analysis_version_id, field_id, label, required, status, proposed_value, reason,
         final_value, selected_candidate_index, user_modified, requires_review,
         model_output_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    const insertCandidate = db.prepare(
      `INSERT INTO field_candidate (id, decision_id, value, confidence, sort_order)
       VALUES (?, ?, ?, ?, ?)`
    )
    const insertReference = db.prepare(
      `INSERT INTO source_reference (
         id, decision_id, candidate_id, source_id, file_name_snapshot, location_json, excerpt,
         created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )

    for (const decision of decisions) {
      const decisionId = randomUUID()
      insertDecision.run(
        decisionId,
        analysisVersionId,
        decision.fieldId,
        decision.label,
        decision.required ? 1 : 0,
        decision.status,
        decision.proposedValue ?? null,
        decision.reason ?? null,
        decision.finalValue ?? null,
        decision.selectedCandidateIndex ?? null,
        decision.userModified ? 1 : 0,
        decision.requiresReview ? 1 : 0,
        serializeModelOutput(decision),
        now,
        now
      )

      decision.candidates.forEach((candidate, candidateIndex) => {
        const candidateId = randomUUID()
        insertCandidate.run(
          candidateId,
          decisionId,
          candidate.value,
          candidate.confidence ?? null,
          candidateIndex
        )
        for (const reference of candidate.sources) {
          insertReference.run(
            randomUUID(),
            null,
            candidateId,
            reference.sourceId,
            reference.fileName,
            serializeLocation(reference),
            reference.excerpt ?? null,
            now
          )
        }
      })

      for (const reference of decision.sources ?? []) {
        insertReference.run(
          randomUUID(),
          decisionId,
          null,
          reference.sourceId,
          reference.fileName,
          serializeLocation(reference),
          reference.excerpt ?? null,
          now
        )
      }
    }
  })
}

/**
 * 按分析版本读取全部字段决策（写入顺序稳定返回），重建完整嵌套结构；
 * 无决策时返回空数组。JSON 列（model_output_json / location_json）损坏时
 * 容错降级：对应可选字段按缺失处理，不抛错不丢整条决策。
 */
export function getFieldDecisions(
  db: Database.Database,
  analysisVersionId: string
): FieldDecision[] {
  const decisionRows = db
    .prepare(
      `SELECT id, field_id, label, required, status, proposed_value, reason, final_value,
         selected_candidate_index, user_modified, requires_review, model_output_json
       FROM field_decision WHERE analysis_version_id = ? ORDER BY created_at ASC, rowid ASC`
    )
    .all(analysisVersionId) as FieldDecisionRow[]
  if (decisionRows.length === 0) return []

  // 候选行一次取回，按 decision_id 分组；sort_order 仅在决策内有效（每条决策从 0 起），
  // 因此分组后组内按 sort_order 排序，不能依赖全局排序跨决策对齐。
  const candidateRows = db
    .prepare(
      `SELECT fc.id, fc.decision_id, fc.value, fc.confidence
       FROM field_candidate AS fc
       INNER JOIN field_decision AS fd ON fd.id = fc.decision_id
       WHERE fd.analysis_version_id = ?
       ORDER BY fd.created_at ASC, fd.rowid ASC, fc.sort_order ASC, fc.rowid ASC`
    )
    .all(analysisVersionId) as FieldCandidateRow[]
  const candidateRowGroups = new Map<string, FieldCandidateRow[]>()
  for (const row of candidateRows) {
    const list = candidateRowGroups.get(row.decision_id) ?? []
    list.push(row)
    candidateRowGroups.set(row.decision_id, list)
  }

  // 来源引用一次取回：决策直接引用与候选引用两类，分别建索引。
  const referenceRows = db
    .prepare(
      `SELECT id, decision_id, candidate_id, source_id, file_name_snapshot, location_json, excerpt
       FROM source_reference
       WHERE decision_id IN (SELECT id FROM field_decision WHERE analysis_version_id = ?)
          OR candidate_id IN (
            SELECT fc.id FROM field_candidate AS fc
            INNER JOIN field_decision AS fd ON fd.id = fc.decision_id
            WHERE fd.analysis_version_id = ?
          )`
    )
    .all(analysisVersionId, analysisVersionId) as SourceReferenceRow[]
  const directReferences = new Map<string, SourceReference[]>()
  const candidateReferences = new Map<string, SourceReference[]>()
  for (const row of referenceRows) {
    const reference = toSourceReference(row)
    if (row.decision_id !== null) {
      const list = directReferences.get(row.decision_id) ?? []
      list.push(reference)
      directReferences.set(row.decision_id, list)
    } else if (row.candidate_id !== null) {
      const list = candidateReferences.get(row.candidate_id) ?? []
      list.push(reference)
      candidateReferences.set(row.candidate_id, list)
    }
  }

  // 按决策行逐一重组：候选（含各自来源）、直接来源、模型输出三部分拼装。
  return decisionRows.map((row) => {
    const candidates: Candidate[] = (candidateRowGroups.get(row.id) ?? []).map((candidateRow) => {
      const candidate: Candidate = { value: candidateRow.value, sources: [] }
      if (candidateRow.confidence !== null) candidate.confidence = candidateRow.confidence
      const references = candidateReferences.get(candidateRow.id)
      if (references) candidate.sources = references
      return candidate
    })

    const sources = directReferences.get(row.id)
    const modelOutput = parseModelOutput(row.model_output_json)
    const decision: FieldDecision = {
      fieldId: row.field_id,
      label: row.label,
      required: row.required === 1,
      status: row.status,
      candidates,
      userModified: row.user_modified === 1,
      requiresReview: row.requires_review === 1
    }
    // 可选字段仅在列非空/集合非空时写入键，保证读回形状与契约缺省一致。
    if (row.proposed_value !== null) decision.proposedValue = row.proposed_value
    if (sources && sources.length > 0) decision.sources = sources
    if (row.reason !== null) decision.reason = row.reason
    if (row.final_value !== null) decision.finalValue = row.final_value
    if (row.selected_candidate_index !== null) {
      decision.selectedCandidateIndex = row.selected_candidate_index
    }
    if (modelOutput.alternatives !== undefined) decision.alternatives = modelOutput.alternatives
    if (modelOutput.selectedAlternativeIndex !== undefined) {
      decision.selectedAlternativeIndex = modelOutput.selectedAlternativeIndex
    }
    if (modelOutput.inferenceReason !== undefined)
      decision.inferenceReason = modelOutput.inferenceReason
    return decision
  })
}

/** 汇总决策树中全部被引用的 source_id（直接来源、候选来源、备选来源三层）。 */
function collectReferencedSourceIds(decisions: readonly FieldDecision[]): string[] {
  const ids: string[] = []
  for (const decision of decisions) {
    for (const reference of decision.sources ?? []) ids.push(reference.sourceId)
    for (const candidate of decision.candidates) {
      for (const reference of candidate.sources) ids.push(reference.sourceId)
    }
    for (const alternative of decision.alternatives ?? []) {
      for (const reference of alternative.sources) ids.push(reference.sourceId)
    }
  }
  return ids
}

/** 序列化模型原始输出：三项全缺省时存 NULL，避免为空决策留下无意义的 JSON 行。 */
function serializeModelOutput(decision: FieldDecision): string | null {
  const payload: ModelOutputPayload = {}
  // 空数组与缺省等价（读回一律省略键），这里保持同一规范化，避免写入无意义条目。
  if (decision.alternatives !== undefined && decision.alternatives.length > 0) {
    payload.alternatives = decision.alternatives
  }
  if (decision.selectedAlternativeIndex !== undefined) {
    payload.selectedAlternativeIndex = decision.selectedAlternativeIndex
  }
  if (decision.inferenceReason !== undefined) payload.inferenceReason = decision.inferenceReason
  return Object.keys(payload).length > 0 ? JSON.stringify(payload) : null
}

/** 容错解析 model_output_json：非法 JSON 或形状不符时按"无模型输出"处理。 */
function parseModelOutput(raw: string | null): ModelOutputPayload {
  if (raw === null) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (typeof parsed !== 'object' || parsed === null) return {}
  const record = parsed as Record<string, unknown>
  const output: ModelOutputPayload = {}
  if (Array.isArray(record.alternatives)) {
    const alternatives = record.alternatives.filter(
      (item): item is { value: string; sources: SourceReference[] } =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as Record<string, unknown>).value === 'string' &&
        Array.isArray((item as Record<string, unknown>).sources)
    )
    // 空数组按缺省处理，与写入侧的规范化保持一致。
    if (alternatives.length > 0) output.alternatives = alternatives
  }
  if (typeof record.selectedAlternativeIndex === 'number') {
    output.selectedAlternativeIndex = record.selectedAlternativeIndex
  }
  if (typeof record.inferenceReason === 'string') {
    output.inferenceReason = record.inferenceReason
  }
  return output
}

/** location → location_json；缺省 location 存 NULL。 */
function serializeLocation(reference: SourceReference): string | null {
  return reference.location !== undefined ? JSON.stringify(reference.location) : null
}

/** source_reference 行 → 契约 SourceReference；location_json 损坏时省略 location 键。 */
function toSourceReference(row: SourceReferenceRow): SourceReference {
  const reference: SourceReference = {
    sourceId: row.source_id,
    fileName: row.file_name_snapshot
  }
  const location = parseLocation(row.location_json)
  if (location !== undefined) reference.location = location
  if (row.excerpt !== null) reference.excerpt = row.excerpt
  return reference
}

/** 容错解析 location_json：仅接受非数组对象，其余情况视为无位置信息。 */
function parseLocation(raw: string | null): SourceLocation | undefined {
  if (raw === null) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as SourceLocation
    }
    return undefined
  } catch {
    return undefined
  }
}
