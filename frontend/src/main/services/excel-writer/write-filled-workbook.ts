import ExcelJS from 'exceljs'
import { createEasyFillError, type EasyFillError } from '@shared/errors'
import { ISO_DATE_PATTERN } from '../form-schema/build-form-schema'
import {
  decodeA1Address,
  decodeA1Range,
  encodeA1Address,
  loadWorkbookFromBytes,
  type A1Range
} from '../form-schema/read-workbook'

// Excel 写入器模块【阶段 7 步骤 2】
//
// 职责：把人工审核冻结后的字段终值写入目标工作簿——输入原件副本字节与字段清单，
// exceljs load → 白名单复核 → 逐字段写目标区域左上格 → writeBuffer() 返回新字节。
// 接口纯函数化：只接受字节、只返回新字节，无路径写权限、无 IPC 与服务装配层依赖，
// 结构上不存在覆盖原件的路径（OUT-002 原件不可变）。
//
// 白名单口径（OUT-001/FRM-004）：fields 的 (sheet, targetRange) 集合即白名单本体，
// 由调用方按 Form Schema 组装；写入只发生在每个 targetRange 的左上格（合并区只写
// master 格），绝不动任何其他单元格。A1 编解码复用 form-schema/read-workbook 导出
// 的 decodeA1Address/decodeA1Range/encodeA1Address，日期形态复用 build-form-schema
// 导出的 ISO_DATE_PATTERN（只读依赖，不修改该模块）。
//
// 两阶段时序（拒绝整次、零写入副作用）：先对全部字段完成位置复核与类型转换，
// 全部通过后才写任何单元格——任一字段失败即抛错、不产出输出字节，不会出现
// "写了一半"的产物。
//
// 防御矩阵：
// - 文件级（EXCEL_WRITE_FAILED，retryable=true）：非 zip 字节（含加密 OOXML 的
//   OLE 复合文档魔数）、损坏/截断 zip、合法 zip 但 0 个 Sheet、writeBuffer 失败；
// - 位置级（WRITE_RANGE_FORBIDDEN，retryable=false，白名单不变量破坏的显式暴露）：
//   sheet 不存在、targetRange 无法解析、超出该 Sheet 实际使用范围（行列越界）、
//   目标位置是合并区的非左上格（写从格会丢值，拒绝）；
// - 值级（EXCEL_WRITE_FAILED，retryable=true，文案指明字段标签/ID 供回审核页修正）：
//   类型转换失败——number 按 Number()+isFinite（与 build-form-schema 的 dataType
//   推断判定式同源）、boolean ∈ {true,false}（大小写不敏感）、date 限 ISO/YYYY-MM-DD
//   形态解析为 Date 对象、string 直写。
//
// 已知语义（frontend-structure.md 登记）：空值/keep_empty 字段完全不触碰目标格；
// 公式格被选为目标格时以值覆盖公式（识别层本不产出该形态，防御性登记）；
// exceljs round-trip 对图表/图片等不支持元素不承诺保留（表单类目标表不涉及）。
//
// 共享导出【阶段 8】：parseFinalValue 是 dataType 解析的共享底层——本模块
// convertFinalValue 与 fill-validator 的 format 规则引用同一实现（同源不复制口径）。

/** 文件级写入失败固定文案（脱敏：不随底层异常内容变化，不含路径与字段值）。 */
const WRITE_LOAD_FAILED_MESSAGE =
  'Excel 写入失败：目标文件可能已损坏、已加密或不是有效的 xlsx 工作簿，请重试或重新准备目标表'
const WRITE_BUFFER_FAILED_MESSAGE = 'Excel 写入失败：无法生成填写后的工作簿，请重试'
/** 白名单违规固定文案前缀（拒绝整次写入，提示检查目标表）。 */
const RANGE_FORBIDDEN_PREFIX = '写入位置不在允许范围内'

/** 写入字段的 dataType 口径（与 formFieldSchema.dataType 同集合；独立声明避免反向耦合契约层）。 */
export type FilledFieldDataType = 'string' | 'number' | 'date' | 'boolean'

/**
 * 单个待写入字段：sheet/targetRange 即白名单本体；fieldId 与 label 不参与写入定位，
 * 仅供错误文案指明是哪个字段（至少提供一个，否则回落到位置描述）。
 */
export interface FilledFieldWrite {
  fieldId?: string
  label?: string
  sheet: string
  targetRange: string
  dataType: FilledFieldDataType
  /** 审核冻结的最终值；null/undefined/空白字符串表示 keep_empty，跳过不写。 */
  finalValue: string | null
}

/** 写入器输入：原件副本字节 + 字段终值清单（纯数据，无路径）。 */
export interface WriteFilledWorkbookInput {
  originalBuffer: Buffer
  fields: FilledFieldWrite[]
}

/** 目标位置（1 起始行列，含端点；单地址形态起止相同）。 */
interface TargetPosition {
  startRow: number
  startColumn: number
  endRow: number
  endColumn: number
}

/** 复核完成的写入项：value 为 null 表示空值跳过（不触碰目标格）。 */
interface PreparedWrite {
  sheet: ExcelJS.Worksheet
  row: number
  column: number
  value: string | number | boolean | Date | null
  /** 原字段声明（fieldId 用于同格查重的定位提示，可选）。 */
  field: FilledFieldWrite
}

/**
 * 空终值谓词【审查 D2 收敛点】：null/undefined/纯空白 = keep_empty（写入器
 * 跳过不写）。写入器、fill-validator、compare-cell-value、easyfill-service
 * 此前各自内联同一判定（三处），现统一消费本导出——空值口径单一来源。
 */
export function isEmptyFinalValue(
  value: string | null | undefined
): value is '' | null | undefined {
  return value === null || value === undefined || value.trim() === ''
}

/**
 * 写入器同源 ISO 日期解析【审查 D2 收敛点】：非法形态返回 null。parseFinalValue
 * 的 date 分支、fill-validator 的 parseIsoDateOrNull、compare-cell-value 的
 * dateSemanticallyEquals 此前两份实现（判定式逐字一致），现收敛为这一份。
 */
export function parseIsoDateOrNull(value: string): Date | null {
  const trimmed = value.trim()
  if (!ISO_DATE_PATTERN.test(trimmed)) return null
  const parsed = new Date(trimmed)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

// ISO 日期形态已由 build-form-schema 导出（识别与写入同源，见该常量注释），
// 此处直接复用，不再保留本地副本。

/** 错误文案中的字段定位：优先标签，其次字段 ID，最后仅用位置；不含字段值（敏感值不进错误面板）。 */
function describeField(field: FilledFieldWrite): string {
  const position = `${field.sheet}!${field.targetRange}`
  const label = field.label?.trim()
  const name = label !== undefined && label !== '' ? label : field.fieldId?.trim()
  return name ? `字段“${name}”（${position}）` : `字段（${position}）`
}

/**
 * 取 targetRange 的左上格 A1 单地址（大写归一）。口径：取冒号前段——Form Schema
 * 的 targetRange 恒为单地址（build-form-schema 产 `field-<sheet>-<A1>` 形态，无
 * `$`/空白/冒号；其字段构建处即该不变量的锚点），区域串形态（如 'C11:E14'）的
 * 写入面即起始段左上格；经 decodeA1Address/encodeA1Address 编解码归一为大写
 * A1，与 readWorkbook 读回的单元格 address（exceljs 大写 A1）可直接比对。非法
 * 形态（解码失败）抛 INTERNAL_ERROR，由调用方容错分支按安全默认（覆盖重写）
 * 承接——依赖"writeFilledWorkbook 已先行成功解析同一 range"的前置事实。
 */
export function topLeftAddressOf(range: string): string {
  const cell = decodeA1Address(range.split(':')[0]!)
  return encodeA1Address(cell.row, cell.column)
}

/** 产出 WRITE_RANGE_FORBIDDEN（白名单违规：不可重试，整次拒绝零部分写入）。 */
function rangeForbidden(field: FilledFieldWrite, reason: string): EasyFillError {
  return createEasyFillError(
    'WRITE_RANGE_FORBIDDEN',
    `${RANGE_FORBIDDEN_PREFIX}：${describeField(field)} ${reason}，已取消本次全部写入，请检查目标表`,
    false
  )
}

/** 产出 EXCEL_WRITE_FAILED（写入失败：可重试，保留任务与用户输入）。 */
function writeFailed(message: string): EasyFillError {
  return createEasyFillError('EXCEL_WRITE_FAILED', message, true)
}

/**
 * 写入主流程：load 原件副本 → 全字段复核（位置 + 类型转换，零写入）→ 统一落格
 * → writeBuffer 产出新字节。任一阶段失败即抛错，不返回部分产物。
 */
export async function writeFilledWorkbook(input: WriteFilledWorkbookInput): Promise<Buffer> {
  // 入参形态守卫：非 Buffer/非数组属上层装配缺陷，固定入参错误（不猜测、不降级）
  if (!Buffer.isBuffer(input.originalBuffer)) {
    throw createEasyFillError('INVALID_INPUT', 'originalBuffer 必须是 Buffer 字节', false)
  }
  if (!Array.isArray(input.fields)) {
    throw createEasyFillError('INVALID_INPUT', 'fields 必须是字段数组', false)
  }

  const workbook = await loadWorkbookForWrite(input.originalBuffer)

  // 第一阶段：复核全部字段（sheet 存在性、位置解析、越界、合并从格、类型转换、
  // 目标格查重）。此时尚未写任何单元格，失败即拒绝整次（零写入副作用）。
  const prepared = input.fields.map((field) => prepareField(workbook, field))
  // 同格查重（审查 L5 修复）：白名单不变量是"一字段一位置"，两个字段指向同一
  // 目标格时后写会静默覆盖先写——不变量破坏必须显式暴露，不静默决胜。
  // 登记值是冲突方描述符（fieldId 优先，缺省回退字段标签，修复轮 R3——公共模块
  // 的报错文案不出现 undefined 字面量）。
  const seenCells = new Map<string, string>()
  const describeConflicting = (field: FilledFieldWrite): string =>
    field.fieldId ?? field.label ?? '同格先写字段'
  for (const item of prepared) {
    if (item.value === null) continue
    const cellKey = `${item.sheet.name}!R${item.row}C${item.column}`
    const firstDescriptor = seenCells.get(cellKey)
    if (firstDescriptor !== undefined) {
      throw rangeForbidden(item.field, `与字段 ${firstDescriptor} 指向同一目标格 ${cellKey}`)
    }
    seenCells.set(cellKey, describeConflicting(item.field))
  }

  // 第二阶段：全部通过后统一写左上格（空值项已转为 null，直接跳过不触碰）。
  for (const item of prepared) {
    if (item.value === null) continue
    item.sheet.getCell(item.row, item.column).value = item.value
  }

  try {
    const output = await workbook.xlsx.writeBuffer()
    // exceljs 返回自带的 Buffer（extends ArrayBuffer）视图，复制为独立 Node Buffer
    // 产物，避免与写入器内部状态共享内存。
    return Buffer.from(new Uint8Array(output))
  } catch {
    throw writeFailed(WRITE_BUFFER_FAILED_MESSAGE)
  }
}

/** 加载原件副本：文件级防御统一收敛为 EXCEL_WRITE_FAILED（可重试口径）。 */
async function loadWorkbookForWrite(buffer: Buffer): Promise<ExcelJS.Workbook> {
  // xlsx 必以 zip 魔数 PK\x03\x04 开头；加密 OOXML 是 OLE 复合文档（D0 CF 11 E0），
  // 与非 zip 字节一并按文件级写入失败拒绝。
  const isZipMagic =
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04
  if (!isZipMagic) {
    throw writeFailed(WRITE_LOAD_FAILED_MESSAGE)
  }

  let loaded: ExcelJS.Workbook
  try {
    // 类型收窄与 load 调用统一走 read-workbook 导出（审查 D1 收敛）
    loaded = await loadWorkbookFromBytes(buffer)
  } catch {
    // zip 解析失败（损坏、截断）：统一文件级拒绝，不猜测、不降级
    throw writeFailed(WRITE_LOAD_FAILED_MESSAGE)
  }
  // 合法 zip 但 0 个 Sheet：内容不是 xlsx 工作簿（加密包等异常形态），同口径拒绝
  if (loaded.worksheets.length === 0) {
    throw writeFailed(WRITE_LOAD_FAILED_MESSAGE)
  }
  return loaded
}

/** 单字段复核 + 类型转换：返回待写入项（空值 → value=null）。 */
function prepareField(workbook: ExcelJS.Workbook, field: FilledFieldWrite): PreparedWrite {
  const sheet = workbook.getWorksheet(field.sheet)
  if (!sheet) {
    throw rangeForbidden(field, '所在的工作表在目标文件中不存在')
  }

  const position = parseTargetPosition(field)
  assertWithinSheet(sheet, position, field)
  assertMasterCell(sheet, position, field)

  return {
    sheet,
    row: position.startRow,
    column: position.startColumn,
    value: convertFinalValue(field),
    field
  }
}

/**
 * 解析 targetRange 为左上/右下位置：兼容单地址（'C3'，Form Schema 的常规形态）与
 * 区域串（'C11:E14'，调用方按合并区组装的形态）。无法解析（上层白名单数据失配）
 * 归一为 WRITE_RANGE_FORBIDDEN，而非内部错误。
 */
function parseTargetPosition(field: FilledFieldWrite): TargetPosition {
  try {
    if (field.targetRange.includes(':')) {
      return decodeA1Range(field.targetRange)
    }
    const cell = decodeA1Address(field.targetRange)
    return {
      startRow: cell.row,
      startColumn: cell.column,
      endRow: cell.row,
      endColumn: cell.column
    }
  } catch {
    throw rangeForbidden(field, '的目标区域无法解析')
  }
}

/** 越界复核：声明的整个区域必须落在该 Sheet 实际使用范围内（Form Schema 与目标表不失配）。 */
function assertWithinSheet(
  sheet: ExcelJS.Worksheet,
  position: TargetPosition,
  field: FilledFieldWrite
): void {
  const withinBounds =
    position.startRow >= 1 &&
    position.startColumn >= 1 &&
    position.endRow <= sheet.rowCount &&
    position.endColumn <= sheet.columnCount
  if (!withinBounds) {
    throw rangeForbidden(field, '的目标区域超出工作表实际范围')
  }
}

/**
 * 合并区归属复核：目标左上格若落在某合并区内部但不是该区 master 格 → 拒绝
 * （写从格会丢值，风险表"写非 master 格丢值"的写入器侧冻结规则）。
 */
function assertMasterCell(
  sheet: ExcelJS.Worksheet,
  position: TargetPosition,
  field: FilledFieldWrite
): void {
  const merges = ((sheet.model?.merges ?? []) as unknown[]).filter(
    (range): range is string => typeof range === 'string' && range !== ''
  )
  for (const merge of merges) {
    let region: A1Range
    try {
      region = decodeA1Range(merge)
    } catch {
      // 既有区域串异常属文件数据问题，交由 exceljs 序列化口径，不在写入器防御范围
      continue
    }
    const covered =
      position.startRow >= region.startRow &&
      position.startRow <= region.endRow &&
      position.startColumn >= region.startColumn &&
      position.startColumn <= region.endColumn
    const isMaster =
      position.startRow === region.startRow && position.startColumn === region.startColumn
    if (covered && !isMaster) {
      throw rangeForbidden(field, '的目标位置是合并区的非左上格')
    }
  }
}

/** dataType 解析失败的口径类别（不携带文案——写入器与校验器各自组装场景化提示）。 */
export type FinalValueParseFailureKind = 'number' | 'boolean' | 'date' | 'unsupported'

/**
 * dataType 解析结果【阶段 8 抽出的共享底层】：
 * - ok=true 时 value 为解析后的写入值（null=空值，keep_empty 跳过语义）；
 * - ok=false 时 kind 指明失败口径（unsupported 附带原始类型串）。
 */
export type FinalValueParseResult =
  | { ok: true; value: string | number | boolean | Date | null }
  | { ok: false; kind: FinalValueParseFailureKind; unsupportedType?: string }

/**
 * 按 dataType 解析终值（写入器 convertFinalValue 与 fill-validator format 规则的
 * 同源口径，不复制两套判定）：
 * - 空值（null/undefined/空白）→ null（跳过不写，keep_empty 语义）；
 * - number：Number(trim) 后须 isFinite（与 build-form-schema 的推断判定式一致，
 *   拒绝"3.14abc"等部分数字串）；boolean：trim+小写后 ∈ {true,false}；
 *   date：限 ISO/YYYY-MM-DD 形态并解析为 Date 对象（写入时 exceljs 自动落日期语义，
 *   已有自定义日期格式的目标格保留原格式）；string：原文直写。
 * 纯函数不抛错——失败以结果分支返回，由调用方映射为各自的错误语义（写入器抛
 * EXCEL_WRITE_FAILED，校验器产出 format issue）。
 */
export function parseFinalValue(
  dataType: FilledFieldDataType,
  raw: string | null | undefined
): FinalValueParseResult {
  if (isEmptyFinalValue(raw)) {
    return { ok: true, value: null }
  }

  switch (dataType) {
    case 'string':
      // 直写用户原文（不裁剪空白，保留输入原貌）
      return { ok: true, value: raw }
    case 'number': {
      const parsed = Number(raw.trim())
      if (!Number.isFinite(parsed)) return { ok: false, kind: 'number' }
      return { ok: true, value: parsed }
    }
    case 'boolean': {
      const normalized = raw.trim().toLowerCase()
      if (normalized !== 'true' && normalized !== 'false') {
        return { ok: false, kind: 'boolean' }
      }
      return { ok: true, value: normalized === 'true' }
    }
    case 'date': {
      const parsed = parseIsoDateOrNull(raw)
      if (parsed !== null) return { ok: true, value: parsed }
      return { ok: false, kind: 'date' }
    }
    default: {
      // 契约外数据类型（运行期防御）：不猜测写入形态，交由调用方拒绝
      return { ok: false, kind: 'unsupported', unsupportedType: dataType as string }
    }
  }
}

/**
 * 类型转换（与阶段 6 校验器解析口径同源，判定逻辑收敛在 parseFinalValue）。
 * 转换失败 → EXCEL_WRITE_FAILED，文案指明字段标签/ID 与期望格式，不含字段值。
 */
function convertFinalValue(field: FilledFieldWrite): PreparedWrite['value'] {
  const result = parseFinalValue(field.dataType, field.finalValue)
  if (result.ok) return result.value

  // 失败口径 → 场景化文案（与抽函数前的逐分支文案保持逐字一致，行为零变更）
  switch (result.kind) {
    case 'number':
      throw writeFailed(
        `Excel 写入失败：${describeField(field)} 需要数字，当前填写值无法转换为数字，请返回审核页修改后重试`
      )
    case 'boolean':
      throw writeFailed(
        `Excel 写入失败：${describeField(field)} 需要布尔值（true/false），当前填写值无法识别，请返回审核页修改后重试`
      )
    case 'date':
      throw writeFailed(
        `Excel 写入失败：${describeField(field)} 需要日期（YYYY-MM-DD），当前填写值无法识别，请返回审核页修改后重试`
      )
    default:
      throw writeFailed(
        `Excel 写入失败：${describeField(field)} 的数据类型不受支持（${result.unsupportedType}），请检查审核数据`
      )
  }
}
