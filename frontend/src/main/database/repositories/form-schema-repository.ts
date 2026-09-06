import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import type Database from 'better-sqlite3'
import { formSchemaSchema } from '@shared/contracts/task'
import { createEasyFillError } from '@shared/errors'
import { nowStoredTime, withTransaction } from '../index'

// form_schema + form_field 两表仓储：目标工作簿结构快照按分析版本整体保存与读取。
//
// 表职责（DDL 见 migrations/001-initial-schema.ts）：
// - form_schema 每个分析版本至多一份（UNIQUE(analysis_version_id)），form_field
//   以 sort_order 维持字段稳定顺序，随 schema 行级联删除；
// - 版本快照不可变：同一版本重复保存触发唯一约束错误原样抛出，不提供覆盖语义，
//   Form Schema 变化必须创建新分析版本（与版本不可变原则一致）。
//
// 映射决策：
// - 契约 FormSchema 不含存储格式版本，schema_version 列使用下方 Main 内部常量，
//   未来快照格式演进时递增以便识别旧格式行；
// - form_field.id 直接使用契约字段 id（字段 id 是跨表关联键，必须由调用方决定）；
// - unrecognizedRegions 以 JSON 文本列存储，读取时容错解析：损坏或形状不符时
//   降级为空数组，不因快照损坏导致整个表单结构不可读。

/** 契约 FormSchema DTO（契约文件未单独导出该类型，这里由 Schema 推导）。 */
export type FormSchema = z.infer<typeof formSchemaSchema>

/** 快照存储格式版本：仅存于 Main 内部，不进入契约。 */
export const FORM_SCHEMA_STORAGE_VERSION = '1'

/** 保存时入参用到的字段/区域形状。 */
type FormFieldRow = z.infer<typeof formSchemaSchema>['fields'][number]
type UnrecognizedRegion = z.infer<typeof formSchemaSchema>['unrecognizedRegions'][number]

/** form_field 行形状：列名与 001-initial-schema 完全一致。 */
interface FormFieldColumns {
  id: string
  label: string
  semantic_type: string | null
  sheet: string
  target_range: string
  data_type: FormFieldRow['dataType']
  required: number
  max_length: number | null
  format: string | null
  existing_value: string | null
  generative: number
  sort_order: number
}

/**
 * 按分析版本整体保存表单结构（schema 行 + 全部字段行，单事务）。
 *
 * 写入前校验 analysisVersionId 确实属于 taskId 且 schema.taskId 与之一致，
 * 防止把快照挂到其他任务的版本上（错挂抛稳定 INVALID_INPUT）；
 * 版本已有快照时由 UNIQUE(analysis_version_id) 拒绝并整体回滚。
 */
export function saveFormSchema(
  db: Database.Database,
  taskId: string,
  analysisVersionId: string,
  schema: FormSchema
): void {
  if (schema.taskId !== taskId) {
    throw createEasyFillError(
      'INVALID_INPUT',
      `表单结构所属任务与目标任务不一致：${schema.taskId} / ${taskId}`
    )
  }
  const owner = db
    .prepare('SELECT task_id FROM analysis_version WHERE id = ?')
    .get(analysisVersionId) as { task_id: string } | undefined
  if (!owner || owner.task_id !== taskId) {
    throw createEasyFillError(
      'INVALID_INPUT',
      `分析版本不属于当前任务，无法保存表单结构：${taskId} / ${analysisVersionId}`
    )
  }
  // 存储前缀契约的显式化（审查 L2 修复）：读回按首个 '::' 剥离前缀还原逻辑 id，
  // 因此逻辑 id 本身不得包含 '::'——违例在写入侧拒绝，把隐式不变量变为显式契约
  //（build-form-schema 生成的 id 形如 field-申请表-B3，天然满足）。
  const offender = schema.fields.find((field) => field.id.includes('::'))
  if (offender) {
    throw createEasyFillError(
      'INVALID_INPUT',
      `字段 id 不允许包含 '::'（存储前缀分隔符）：${offender.id}`
    )
  }

  withTransaction(db, () => {
    const schemaId = randomUUID()
    db.prepare(
      `INSERT INTO form_schema (
         id, analysis_version_id, workbook_name, schema_version,
         unrecognized_regions_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      schemaId,
      analysisVersionId,
      schema.workbookName,
      FORM_SCHEMA_STORAGE_VERSION,
      JSON.stringify(schema.unrecognizedRegions),
      nowStoredTime()
    )

    // sort_order 使用数组下标：读取时按 sort_order 还原字段顺序，与契约数组语义一致。
    // 存储行 id 加 schema 前缀（阶段 7 冒烟修复）：form_field.id 是全局主键，而
    // 逻辑字段 id 由标签+单元格确定性派生（如 field-申请表-B3）——同一客户端库内
    // 两个任务使用同一张目标表时逻辑 id 必然相同，直接落库会撞唯一键（第二个任务
    // 在分析落库时 INTERNAL_ERROR）。前缀化后存储键全局唯一，读回剥离前缀还原
    // 逻辑 id（决策/UI/resume 全链路只消费逻辑 id，不受存储形态影响）。
    const insertField = db.prepare(
      `INSERT INTO form_field (
         id, form_schema_id, label, semantic_type, sheet, target_range, data_type, required,
         max_length, format, existing_value, generative, sort_order
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    schema.fields.forEach((field, index) => {
      insertField.run(
        `${schemaId}::${field.id}`,
        schemaId,
        field.label,
        field.semanticType ?? null,
        field.sheet,
        field.targetRange,
        field.dataType,
        field.required ? 1 : 0,
        field.maxLength ?? null,
        field.format ?? null,
        field.existingValue ?? null,
        field.generative ? 1 : 0,
        index
      )
    })
  })
}

/**
 * 读取分析版本的表单结构；无快照或版本不存在时返回 null。
 * taskId 取自 analysis_version 行（快照行本身不冗余存任务 id）。
 */
export function getFormSchema(db: Database.Database, analysisVersionId: string): FormSchema | null {
  const schemaRow = db
    .prepare(
      `SELECT fs.id, fs.workbook_name, fs.unrecognized_regions_json, av.task_id
       FROM form_schema AS fs
       INNER JOIN analysis_version AS av ON av.id = fs.analysis_version_id
       WHERE fs.analysis_version_id = ?`
    )
    .get(analysisVersionId) as
    | { id: string; workbook_name: string; unrecognized_regions_json: string; task_id: string }
    | undefined
  if (!schemaRow) return null

  const fieldRows = db
    .prepare(
      `SELECT id, label, semantic_type, sheet, target_range, data_type, required, max_length,
         format, existing_value, generative
       FROM form_field WHERE form_schema_id = ? ORDER BY sort_order ASC, rowid ASC`
    )
    .all(schemaRow.id) as FormFieldColumns[]

  const fields: FormSchema['fields'] = fieldRows.map((row) => {
    const field: FormFieldRow = {
      // 剥离存储前缀还原逻辑字段 id（保存侧 `${schemaId}::` 前缀化；不带前缀的
      // 旧行原样返回，兼容修复前的存量数据）。
      id: row.id.includes('::') ? row.id.slice(row.id.indexOf('::') + 2) : row.id,
      label: row.label,
      sheet: row.sheet,
      targetRange: row.target_range,
      dataType: row.data_type,
      required: row.required === 1,
      generative: row.generative === 1
    }
    // 可选字段仅在列非空时写入键，保证读回形状与契约缺省一致。
    if (row.semantic_type !== null) field.semanticType = row.semantic_type
    if (row.max_length !== null) field.maxLength = row.max_length
    if (row.format !== null) field.format = row.format
    if (row.existing_value !== null) field.existingValue = row.existing_value
    return field
  })

  return {
    taskId: schemaRow.task_id,
    workbookName: schemaRow.workbook_name,
    fields,
    unrecognizedRegions: parseUnrecognizedRegions(schemaRow.unrecognized_regions_json)
  }
}

/** 容错解析未识别区域 JSON 列：非数组、非法 JSON 或条目形状不符时降级为空数组。 */
function parseUnrecognizedRegions(raw: string): UnrecognizedRegion[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  return parsed.filter(
    (item): item is UnrecognizedRegion =>
      typeof item === 'object' &&
      item !== null &&
      typeof (item as Record<string, unknown>).sheet === 'string' &&
      typeof (item as Record<string, unknown>).range === 'string' &&
      typeof (item as Record<string, unknown>).reason === 'string'
  )
}
