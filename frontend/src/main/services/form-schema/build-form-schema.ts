import type { z } from 'zod'
import { formSchemaSchema } from '@shared/contracts/task'
import { createEasyFillError } from '@shared/errors'
import {
  decodeA1Address,
  decodeA1Range,
  encodeA1Address,
  type A1Range,
  type ReadWorkbook,
  type ReadWorkbookCell,
  type ReadWorkbookSheet
} from './read-workbook'

// Form Schema 构建模块【阶段 6 步骤 3】
//
// 职责：对 readWorkbook 产出的纯数据快照做确定性识别（不读时钟、不掺随机），
// 产出可直接通过 formSchemaSchema.parse 的 Form Schema——fields 即写入白名单，
// 无法安全识别的区域如实进 unrecognizedRegions（宁缺勿猜，FRM-006）。
//
// 识别规则表（每 Sheet 独立执行，行列序扫描保证字段顺序与输出确定）：
// 1. 标签格 = 非空文本 + 非公式 + 不属于任何合并区（合并区是横幅/标题形态，
//    不是单格标签）；已被配对为待填位的格不再作为标签（值格回灌防线）。
// 2. 待填位配对优先级：
//    ① 正右方：空位、合并区顶格、或带已有值的格（FRM-005 已有值路径——预填表单
//       的待填位天然带值，快照进 existingValue）；合并从格与公式格不可配对。
//    ② 正下方：仅空位或合并区顶格空位可配对（竖排布局；已有值不参与下方配对）。
//    ③ 两者皆不可配对 → 内容格，不构成字段，也不虚构不可识别原因。
// 3. 属性初判：
//    - required：标签含半角/全角星号或「必填」关键词；
//    - maxLength：标签中「（≤N位）/（N位）/（≤N字）/（不超过N字）」形态取数字；
//    - dataType：已有值 ∈ true/false → boolean；ISO 日期形态 → date；
//      可 parseFloat → number；其余与空待填位 → string；
//    - generative：待填位为跨行合并区（≥2 行，如 C11:E14）→ true（长文本生成位）；
//    - targetRange：待填位地址（合并区取顶格地址）；fieldId = field-{sheet}-{标签address}。
// 4. unrecognizedRegions：单行横向大合并区（跨度 ≥3 列）且含文本、未与任何待填位
//    配对（典型如标题行 B1:F1）→ reason 固定为「标题合并区，无可识别待填位」；
//    其余识别不了的非空内容格不强行归类（复杂排版/宏区在 .xlsx 内无独立标记，不猜测）。
// 5. 记录表抑制【用户实测反馈 2026-09-06】：同 Sheet 内 ≥2 个「纯整数标签」草案分布
//    在不同行（如序号列 1/2/…）→ 该区域是"表头 + 多行同构记录"的数据表，不是表单；
//    抑制带内全部字段草案（含其上方紧邻的表头行标签），改登记单条 unrecognizedRegion
//    （reason「数据记录表…」）。预填数据表按表单识别会把数据值当标签、把已填答案当
//    待填位（如标签"男"/number），模型必然给不出合法值——宁缺勿猜（FRM-006）。
//
// 契约对齐说明：formSchemaSchema 为 strict 冻结契约（taskId/workbookName/fields/
// unrecognizedRegions），不含 schemaVersion 字段（存储版本由 form-schema-repository
// 内部常量承担），故本模块输出不携带 schemaVersion，以 parse 通过为最终口径。
// 零字段识别 → FORM_SCHEMA_INVALID（提示更换目标表），不产出空白名单。

/** 契约 FormSchema DTO（契约文件未单独导出该类型，这里由 Schema 推导）。 */
export type FormSchema = z.infer<typeof formSchemaSchema>

type FormField = FormSchema['fields'][number]
type DataType = FormField['dataType']

/** 识别中间产物：可选属性仅在可判定时写入，再映射为契约字段。 */
interface FieldDraft {
  id: string
  label: string
  /** 标签格地址（内部用：记录表带的范围计算；不进契约）。 */
  labelAddress: string
  sheet: string
  targetRange: string
  dataType: DataType
  required: boolean
  maxLength?: number
  existingValue?: string
  generative: boolean
}

/** Sheet 识别上下文：地址索引、合并区映射与待填位归属登记。 */
interface SheetContext {
  name: string
  cellsByAddress: Map<string, ReadWorkbookCell>
  regions: A1Range[]
  regionByAddress: Map<string, A1Range>
  /** 已配对为待填位的地址集合（含合并区全部覆盖格），防止重复配对与值格回灌。 */
  targetAddresses: Set<string>
}

// 长度提示模式：全/半角括号 + 可选 ≤（或「不超过」）+ 数字 + 位/字
const MAX_LENGTH_PATTERN = /[（(]\s*(?:≤|<=|不超过)?\s*(\d+)\s*(?:位|字)\s*[)）]/
// ISO 日期形态：YYYY-MM-DD，可选时间部分（识别口径与后端 float/ISO 解析一致）。
// 导出供 excel-writer 的 date 类型校验复用（写入与识别必须同源，防止两处正则漂移）。
export const ISO_DATE_PATTERN =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/
// 不可识别大合并区固定原因（标题横幅形态；不虚构其他原因）
const TITLE_REGION_REASON = '标题合并区，无可识别待填位'
// 记录表抑制的固定原因（规则 5；如实描述为何不产出字段）
const RECORDS_TABLE_REASON = '数据记录表（多行同构记录），无法映射为单值填写字段'
// 纯整数标签：记录表的行号列特征（常规表单字段标签不会是纯数字）
const NUMERIC_LABEL_PATTERN = /^\d+$/
// 空表固定文案：零字段识别时提示更换目标表
const EMPTY_SCHEMA_MESSAGE = '未能在目标表中识别出任何可填写字段，请更换目标表'

/**
 * 构建目标表的 Form Schema（写入白名单）。
 * 纯函数：相同 (taskId, ReadWorkbook) 恒产生相同输出；零字段识别抛 FORM_SCHEMA_INVALID。
 */
export function buildFormSchema(taskId: string, workbook: ReadWorkbook): FormSchema {
  // taskId 直接进入契约（min(1)），空值前置拦截为入参错误
  if (typeof taskId !== 'string' || taskId === '') {
    throw createEasyFillError('INVALID_INPUT', '任务 ID 不能为空', false)
  }

  const drafts: FieldDraft[] = []
  const unrecognizedRegions: FormSchema['unrecognizedRegions'] = []
  for (const sheet of workbook.sheets) {
    // 无名 Sheet 无法进入契约（sheet min(1)），如实跳过该表内容
    if (sheet.name === '') continue
    const context = buildSheetContext(sheet)
    // 记录表抑制先于区域收集：被抑制的草案不占用待填位语义，区域登记一次成形
    const keptDrafts = suppressRecordsTableBand(
      context,
      recognizeFields(context),
      unrecognizedRegions
    )
    drafts.push(...keptDrafts)
    // 不可识别区域在字段识别完成后收集：需以完整待填位归属做排除复核
    unrecognizedRegions.push(...collectUnrecognizedRegions(context))
  }

  if (drafts.length === 0) {
    throw createEasyFillError('FORM_SCHEMA_INVALID', EMPTY_SCHEMA_MESSAGE, false)
  }

  return {
    taskId,
    workbookName: workbook.workbookName,
    fields: drafts.map(toContractField),
    unrecognizedRegions
  }
}

/** 构建 Sheet 识别上下文：地址索引与合并区覆盖映射。 */
function buildSheetContext(sheet: ReadWorkbookSheet): SheetContext {
  const cellsByAddress = new Map(sheet.cells.map((cell) => [cell.address, cell]))
  const regions = sheet.merges.map(decodeA1Range)
  const regionByAddress = new Map<string, A1Range>()
  for (const region of regions) {
    for (let row = region.startRow; row <= region.endRow; row += 1) {
      for (let column = region.startColumn; column <= region.endColumn; column += 1) {
        const address = encodeA1Address(row, column)
        if (!regionByAddress.has(address)) regionByAddress.set(address, region)
      }
    }
  }
  return {
    name: sheet.name,
    cellsByAddress,
    regions,
    regionByAddress,
    targetAddresses: new Set<string>()
  }
}

/** 行列序扫描识别标签-待填位配对，产出字段草案（顺序 = 标签出现顺序）。 */
function recognizeFields(context: SheetContext): FieldDraft[] {
  const drafts: FieldDraft[] = []
  const sortedCells = [...context.cellsByAddress.values()].sort((left, right) => {
    const leftPos = decodeA1Address(left.address)
    const rightPos = decodeA1Address(right.address)
    return leftPos.row - rightPos.row || leftPos.column - rightPos.column
  })

  for (const cell of sortedCells) {
    // 标签格 = 非空文本 + 非公式 + 非合并区；已被配对为待填位的值格不再
    // 作为标签（值格回灌防线：否则已有值格会被二次识别成字段标签）
    if (cell.value === '' || cell.isFormula) continue
    if (context.regionByAddress.has(cell.address)) continue
    if (context.targetAddresses.has(cell.address)) continue

    const { row, column } = decodeA1Address(cell.address)
    // ① 正右方：空位/合并顶格/已有值预填位均可配对（FRM-005 已有值路径）
    const rightAddress = encodeA1Address(row, column + 1)
    if (isPairableTarget(context, rightAddress, true)) {
      drafts.push(buildFieldDraft(context, cell, rightAddress))
      continue
    }
    // ② 正下方：仅空位或合并顶格空位可配对（竖排布局）
    const belowAddress = encodeA1Address(row + 1, column)
    if (isPairableTarget(context, belowAddress, false)) {
      drafts.push(buildFieldDraft(context, cell, belowAddress))
    }
    // ③ 两者皆不可配对 → 内容格：不构成字段，也不虚构不可识别原因（宁缺勿猜）
  }
  return drafts
}

/**
 * 记录表带抑制（规则 5）：同 Sheet 内 ≥2 个纯整数标签草案分布在不同行 → 判定为
 * "表头 + 多行同构记录"的数据表。抑制带内（数值行及其上方紧邻一行表头）全部草案，
 * 登记单条 unrecognizedRegion 覆盖带内全部草案的标签/待填位范围。返回保留草案。
 */
function suppressRecordsTableBand(
  context: SheetContext,
  drafts: FieldDraft[],
  unrecognizedRegions: FormSchema['unrecognizedRegions']
): FieldDraft[] {
  const numericRows = new Set(
    drafts
      .filter((draft) => NUMERIC_LABEL_PATTERN.test(draft.label.trim()))
      .map((draft) => decodeA1Address(draft.labelAddress).row)
  )
  // 少于 2 行整数标签 → 常规表单，不做任何抑制
  if (numericRows.size < 2) return drafts

  const bandStart = Math.max(1, Math.min(...numericRows) - 1)
  const bandEnd = Math.max(...numericRows)
  const inBand = drafts.filter(
    (draft) =>
      decodeA1Address(draft.labelAddress).row >= bandStart &&
      decodeA1Address(draft.labelAddress).row <= bandEnd
  )
  if (inBand.length === 0) return drafts

  // 带范围 = 带内草案的标签格与待填位格的行列包络
  let minRow = Number.POSITIVE_INFINITY
  let maxRow = 0
  let minColumn = Number.POSITIVE_INFINITY
  let maxColumn = 0
  for (const draft of inBand) {
    for (const address of [draft.labelAddress, draft.targetRange]) {
      const position = decodeA1Address(address)
      minRow = Math.min(minRow, position.row)
      maxRow = Math.max(maxRow, position.row)
      minColumn = Math.min(minColumn, position.column)
      maxColumn = Math.max(maxColumn, position.column)
    }
  }
  unrecognizedRegions.push({
    sheet: context.name,
    range: `${encodeA1Address(minRow, minColumn)}:${encodeA1Address(maxRow, maxColumn)}`,
    reason: RECORDS_TABLE_REASON
  })
  const suppressedIds = new Set(inBand.map((draft) => draft.id))
  return drafts.filter((draft) => !suppressedIds.has(draft.id))
}

/** 判定地址能否作为待填位：未被占用、非公式、非合并从格；下方配对额外要求为空。 */
function isPairableTarget(
  context: SheetContext,
  address: string,
  allowExistingValue: boolean
): boolean {
  // 待填位唯一归属：已被配对（含合并区覆盖格）或作为值格登记过的位置不可复用
  if (context.targetAddresses.has(address)) return false
  // 公式位不可写入，也不猜测其值来源
  const targetCell = context.cellsByAddress.get(address)
  if (targetCell?.isFormula) return false
  const region = context.regionByAddress.get(address)
  if (region) {
    // 合并区仅顶格（左上）可作为待填位锚点；从格归属别处的区域，不猜测
    if (encodeA1Address(region.startRow, region.startColumn) !== address) return false
  }
  // 竖排下方配对只接受空位（规则表第 2.② 条），已有值仅参与右方配对
  if (!allowExistingValue && (targetCell?.value ?? '') !== '') return false
  return true
}

/** 由标签格与待填位产出字段草案，并登记待填位归属。 */
function buildFieldDraft(
  context: SheetContext,
  labelCell: ReadWorkbookCell,
  targetAddress: string
): FieldDraft {
  const region = context.regionByAddress.get(targetAddress)
  const existingValue = context.cellsByAddress.get(targetAddress)?.value ?? ''
  // 登记待填位归属：普通格登记自身，合并区登记全部覆盖格（防止区域被二次配对）
  context.targetAddresses.add(targetAddress)
  if (region) {
    for (let row = region.startRow; row <= region.endRow; row += 1) {
      for (let column = region.startColumn; column <= region.endColumn; column += 1) {
        context.targetAddresses.add(encodeA1Address(row, column))
      }
    }
  }

  const draft: FieldDraft = {
    // fieldId 确定性生成：sheet 内地址唯一、Sheet 名工作簿内唯一 → 任务内天然唯一
    id: `field-${context.name}-${labelCell.address}`,
    label: labelCell.value,
    labelAddress: labelCell.address,
    sheet: context.name,
    targetRange: targetAddress,
    dataType: inferDataType(existingValue),
    required: isRequiredLabel(labelCell.value),
    // 跨行合并区（≥2 行）视为长文本生成位
    generative: region !== undefined && region.endRow - region.startRow + 1 >= 2
  }
  const maxLength = extractMaxLength(labelCell.value)
  if (maxLength !== undefined) draft.maxLength = maxLength
  if (existingValue !== '') draft.existingValue = existingValue
  return draft
}

/** dataType 推断：boolean → date → number → string（空待填位默认 string）。 */
function inferDataType(existingValue: string): DataType {
  const trimmed = existingValue.trim()
  if (trimmed === '') return 'string'
  if (trimmed === 'true' || trimmed === 'false') return 'boolean'
  if (ISO_DATE_PATTERN.test(trimmed)) return 'date'
  if (Number.isFinite(Number(trimmed))) return 'number'
  return 'string'
}

/** 必填初判：标签含半角/全角星号或「必填」关键词。 */
function isRequiredLabel(label: string): boolean {
  return label.includes('*') || label.includes('＊') || label.includes('必填')
}

/** 长度上限初判：提取「（≤N位）/（N位）/（≤N字）/（不超过N字）」中的数字。 */
function extractMaxLength(label: string): number | undefined {
  const match = MAX_LENGTH_PATTERN.exec(label)
  if (!match) return undefined
  const parsed = Number.parseInt(match[1] ?? '', 10)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

/** 收集不可识别区域：单行横向大合并区（跨度 ≥3 列）且含文本、未与待填位配对。 */
function collectUnrecognizedRegions(context: SheetContext): FormSchema['unrecognizedRegions'] {
  const regions: FormSchema['unrecognizedRegions'] = []
  for (const region of context.regions) {
    const columnSpan = region.endColumn - region.startColumn + 1
    if (region.endRow !== region.startRow || columnSpan < 3) continue
    const topLeftAddress = encodeA1Address(region.startRow, region.startColumn)
    const topLeftCell = context.cellsByAddress.get(topLeftAddress)
    if (!topLeftCell || topLeftCell.value === '' || topLeftCell.isFormula) continue
    // 已作为待填位配对的合并区不进清单（防御性复核：含文本区域本就不能当空待填位）
    if (isRegionUsedAsTarget(context, region)) continue
    regions.push({ sheet: context.name, range: region.range, reason: TITLE_REGION_REASON })
  }
  return regions
}

/** 区域内任一覆盖格已登记为待填位 → 该区域已被配对。 */
function isRegionUsedAsTarget(context: SheetContext, region: A1Range): boolean {
  for (let row = region.startRow; row <= region.endRow; row += 1) {
    for (let column = region.startColumn; column <= region.endColumn; column += 1) {
      if (context.targetAddresses.has(encodeA1Address(row, column))) return true
    }
  }
  return false
}

/** 草案 → 契约字段：可选键仅在可判定时写入，保证读回形状与契约缺省一致。 */
function toContractField(draft: FieldDraft): FormField {
  const field: FormField = {
    id: draft.id,
    label: draft.label,
    sheet: draft.sheet,
    targetRange: draft.targetRange,
    dataType: draft.dataType,
    required: draft.required,
    generative: draft.generative
  }
  if (draft.maxLength !== undefined) field.maxLength = draft.maxLength
  if (draft.existingValue !== undefined) field.existingValue = draft.existingValue
  return field
}
