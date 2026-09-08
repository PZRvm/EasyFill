import ExcelJS from 'exceljs'
import { createEasyFillError } from '@shared/errors'

// 目标工作簿读取模块【阶段 6 步骤 3】
//
// 职责：用 exceljs 把目标 .xlsx 字节解析为纯数据结构 ReadWorkbook（全部 Sheet、
// 每格值、公式存在性、合并区域与维度），供 build-form-schema 做确定性识别；
// 本模块不触碰 IPC 与 easyfill-service（进程边界由上层装配步骤负责）。
//
// 输出契约（纯数据，不外泄任何 exceljs 类型）：
// - 值统一字符串化：null/undefined → ''；公式格取公式原文并加 '=' 前缀且
//   isFormula=true（sharedFormula 从格同样按公式处理）；富文本拼接各段文本；
//   超链接格取显示文本；数字/布尔/日期对象取 String()。
// - 合并从格（非左上角）的值归一为 ''：exceljs 读回时从格会镜像主格值，
//   若不归一，从格会被识别层误判为内容格。
//
// 防御口径（不崩溃、不猜测、不降级，统一文件级 FILE_UNREADABLE）：
// - 非 zip 字节（含真实加密 OOXML 的 OLE 容器魔数 D0 CF 11 E0）→ assertXlsxBuffer 拦截；
// - zip 解析失败（损坏、截断）→ exceljs 抛错统一 catch 归一；
// - 合法 zip 但内容不是 xlsx 工作簿（读回 0 个 Sheet，如加密包/伪装文件）→ 同口径拒绝。
//
// 说明：xlsx 字节内不含原始文件名，workbookName 无法从字节恢复，由调用方
// （easyfill-service 装配层）以任务文件名注入；exceljs 仅有异步 load 接口，
// 故本函数为 async（计划裁决中的同步签名按此落地）。

/** 文件级固定文案：不随底层异常内容变化（脱敏，不泄露内部细节、不猜测原因）。 */
const NOT_XLSX_MESSAGE = '目标文件无法读取：不是有效的 xlsx 工作簿'
const UNREADABLE_MESSAGE = '目标文件无法读取：文件可能已损坏、已加密或不是有效的 xlsx 工作簿'

// exceljs 的类型声明自带一个模块内的 Buffer 接口（extends ArrayBuffer），
// 与 Node 的 Buffer 泛型不兼容；运行时 load 接受任意 Buffer 字节，这里用
// 参数类型提取做一次受控收窄，避免 as any 扩散。
type XlsxLoadInput = Parameters<ExcelJS.Xlsx['load']>[0]

/**
 * 从字节加载 ExcelJS 工作簿【审查 D1 收敛点】：类型收窄（XlsxLoadInput）与
 * load 调用的唯一实现——excel-writer / fill-validator / output-preview /
 * easyfill-service 此前各自复制同一收窄模式（五处），现统一消费本导出，
 * 单元格语义读回仍走 readWorkbook（本函数只负责"能 load"这一层）。
 */
export async function loadWorkbookFromBytes(buffer: Buffer): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(buffer as unknown as XlsxLoadInput)
  return workbook
}

/** 读回后的单元格：address 为 A1 形态（如 'B3'），value 为统一字符串化结果。 */
export interface ReadWorkbookCell {
  address: string
  value: string
  isFormula: boolean
  isMerged: boolean
}

/** 读回后的 Sheet：merges 为 A1 区域串（如 'B1:F1'）；cells 仅含实际存在的格。 */
export interface ReadWorkbookSheet {
  name: string
  rowCount: number
  columnCount: number
  merges: string[]
  cells: ReadWorkbookCell[]
}

/** 目标工作簿读取结果：跨模块传递的纯数据快照。 */
export interface ReadWorkbook {
  workbookName: string
  sheets: ReadWorkbookSheet[]
}

/** A1 区域结构（行列均为 1 起始，含端点）。 */
export interface A1Range {
  range: string
  startRow: number
  startColumn: number
  endRow: number
  endColumn: number
}

/**
 * 校验字节是否为 zip 容器（xlsx 必以 PK\x03\x04 开头）。
 * 扩展名防御由调用方负责，这里只管字节；真实加密的 OOXML 是 OLE 复合文档
 * 容器（魔数 D0 CF 11 E0），同样在此被拦截并归一为 FILE_UNREADABLE。
 */
export function assertXlsxBuffer(buffer: Buffer): void {
  const isZipMagic =
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04
  if (!isZipMagic) {
    throw createEasyFillError('FILE_UNREADABLE', NOT_XLSX_MESSAGE, false)
  }
}

/**
 * 读取目标工作簿：损坏、加密、非 xlsx 内容统一拒绝为 FILE_UNREADABLE。
 * workbookName 由调用方注入（xlsx 字节内无原始文件名可恢复）。
 */
export async function readWorkbook(buffer: Buffer, workbookName: string): Promise<ReadWorkbook> {
  // 名称将直接进入 Form Schema 契约（min(1)），空名在此前置拦截为入参错误
  if (typeof workbookName !== 'string' || workbookName === '') {
    throw createEasyFillError('INVALID_INPUT', '目标工作簿名称不能为空', false)
  }
  assertXlsxBuffer(buffer)

  let loaded: ExcelJS.Workbook
  try {
    loaded = await loadWorkbookFromBytes(buffer)
  } catch {
    // zip 解析失败（损坏/截断等）：统一文件级拒绝，不猜测、不降级
    throw createEasyFillError('FILE_UNREADABLE', UNREADABLE_MESSAGE, false)
  }
  // 合法 zip 但 0 个 Sheet：内容不是 xlsx 工作簿（加密包等异常形态），同口径拒绝
  if (loaded.worksheets.length === 0) {
    throw createEasyFillError('FILE_UNREADABLE', UNREADABLE_MESSAGE, false)
  }

  return { workbookName, sheets: loaded.worksheets.map(readSheet) }
}

/** 解析单个 Sheet：归一合并从格值并标记合并归属。 */
function readSheet(sheet: ExcelJS.Worksheet): ReadWorkbookSheet {
  const merges = ((sheet.model?.merges ?? []) as unknown[]).filter(
    (range): range is string => typeof range === 'string' && range !== ''
  )
  const regions = merges.map(decodeA1Range)
  const regionByAddress = new Map<string, A1Range>()
  regions.forEach((region) => addRegionCoverage(region, regionByAddress))

  const cellsByAddress = new Map<string, ReadWorkbookCell>()
  sheet.eachRow({ includeEmpty: true }, (row) => {
    row.eachCell({ includeEmpty: true }, (cell) => {
      const address = cell.address
      // 合并从格在 exceljs 中可能重复出现，首个为准（值最终统一归一）
      if (cellsByAddress.has(address)) return
      const region = regionByAddress.get(address)
      const isTopLeft =
        region === undefined || address === encodeA1Address(region.startRow, region.startColumn)
      const normalized = normalizeCellValue(cell.value)
      cellsByAddress.set(address, {
        address,
        // 从格镜像主格值，归一为空：从格位置没有独立内容，避免识别层重复计数
        value: isTopLeft ? normalized.value : '',
        isFormula: isTopLeft ? normalized.isFormula : false,
        isMerged: region !== undefined
      })
    })
  })

  return {
    name: sheet.name,
    rowCount: sheet.rowCount,
    columnCount: sheet.columnCount,
    merges,
    cells: Array.from(cellsByAddress.values())
  }
}

/** 把区域覆盖的全部地址登记进映射（重叠区域仅保留首个，防御手写输入）。 */
function addRegionCoverage(region: A1Range, regionByAddress: Map<string, A1Range>): void {
  for (let row = region.startRow; row <= region.endRow; row += 1) {
    for (let column = region.startColumn; column <= region.endColumn; column += 1) {
      const address = encodeA1Address(row, column)
      if (!regionByAddress.has(address)) regionByAddress.set(address, region)
    }
  }
}

/**
 * 单元格值统一字符串化（识别层只消费字符串与公式标记）。
 * 公式取原文加 '=' 前缀（如 '=A1+A2'）；缓存结果不读取——识别层不允许写公式位。
 */
function normalizeCellValue(rawValue: unknown): { value: string; isFormula: boolean } {
  if (rawValue === null || rawValue === undefined) return { value: '', isFormula: false }
  if (typeof rawValue === 'object') {
    const cellObject = rawValue as Record<string, unknown>
    // 公式格：formula 主格 / sharedFormula 从格，统一按公式存在性处理
    if (typeof cellObject.formula === 'string') {
      return { value: `=${cellObject.formula}`, isFormula: true }
    }
    if (typeof cellObject.sharedFormula === 'string') {
      return { value: `=${cellObject.sharedFormula}`, isFormula: true }
    }
    // 富文本格：拼接各段纯文本
    if (Array.isArray(cellObject.richText)) {
      return { value: richTextToString(cellObject.richText), isFormula: false }
    }
    // 超链接格：取显示文本（链接地址对表单识别无意义）
    if (typeof cellObject.hyperlink === 'string') {
      return { value: String(cellObject.text ?? ''), isFormula: false }
    }
    // 错误格（#N/A 等）：保留错误字面值
    if (typeof cellObject.error === 'string') {
      return { value: cellObject.error, isFormula: false }
    }
  }
  // 数字/布尔/字符串/日期对象统一 String()（契约口径）
  return { value: String(rawValue), isFormula: false }
}

/** 富文本段拼接：非对象段或无 text 的段按空串处理。 */
function richTextToString(parts: unknown[]): string {
  return parts
    .map((part) => {
      if (part === null || typeof part !== 'object') return ''
      const text = (part as Record<string, unknown>).text
      return typeof text === 'string' ? text : ''
    })
    .join('')
}

/** 解析 A1 地址（如 'B3'）为 1 起始行列；非法输入属上层缺陷，固定内部错误。 */
export function decodeA1Address(address: string): { row: number; column: number } {
  const match = /^([A-Za-z]+)([1-9][0-9]*)$/.exec(address.trim())
  if (!match) {
    throw createEasyFillError('INTERNAL_ERROR', `无法解析的单元格地址：${address}`, false)
  }
  let column = 0
  for (const letter of match[1]!.toUpperCase()) {
    column = column * 26 + (letter.charCodeAt(0) - 64)
  }
  return { row: Number(match[2]), column }
}

/** 构造 A1 地址（如 row=3, column=2 → 'B3'）。 */
export function encodeA1Address(row: number, column: number): string {
  let remaining = column
  let letters = ''
  while (remaining > 0) {
    const remainder = (remaining - 1) % 26
    letters = String.fromCharCode(65 + remainder) + letters
    remaining = Math.floor((remaining - 1) / 26)
  }
  return `${letters}${row}`
}

/** 解析 A1 区域串（如 'B1:F1'）；端点自动归一为左上/右下。 */
export function decodeA1Range(range: string): A1Range {
  const parts = range.split(':')
  if (parts.length !== 2) {
    throw createEasyFillError('INTERNAL_ERROR', `无法解析的合并区域：${range}`, false)
  }
  const start = decodeA1Address(parts[0]!)
  const end = decodeA1Address(parts[1]!)
  return {
    range,
    startRow: Math.min(start.row, end.row),
    startColumn: Math.min(start.column, end.column),
    endRow: Math.max(start.row, end.row),
    endColumn: Math.max(start.column, end.column)
  }
}
