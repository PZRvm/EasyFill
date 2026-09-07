import ExcelJS from 'exceljs'
import { createEasyFillError } from '@shared/errors'
// 只读复用 form-schema 的既有导出（计划 §4：复用 read-workbook，零改动）：
// zip 魔数校验与 A1 地址/区域编解码与目标表读取同一套口径，避免两份实现漂移。
import { assertXlsxBuffer, decodeA1Range, encodeA1Address } from '../form-schema/read-workbook'

// 输出产物预览矩阵模块【阶段 8 步骤 5】
//
// 职责：把输出 .xlsx 产物字节读回为可序列化的行列矩阵（rows: string[][]），
// 供 IPC 通道 tasks:read-output-preview 返回给 Renderer 渲染真实输出表格。
// 本模块是纯函数（输入字节 → 输出矩阵），零 IPC、零文件系统访问、零路径权限，
// 物理读取与产物归属校验由 easyfill-service.readOutputPreview 负责。
//
// 截断口径（契约 outputPreviewSchema）：行列上限 200 行 × 40 列；超出任一上限时
// 只保留前 200 行与前 40 列并置 truncated=true（如实标注，不谎报完整）。
//
// 单元格字符串化口径：
// - 空单元格（null/undefined）→ ''；
// - 日期对象 → ISO 日期串（toISOString，保留完整时间信息不丢失）；
// - 数字/布尔 → String()；
// - 公式格优先显示缓存计算结果（Excel 中用户看到的就是计算值），无缓存结果时
//   显示 '=公式原文'（与 read-workbook 的公式口径一致）；
// - 富文本拼接各段文本；超链接取显示文本；错误格保留 '#N/A' 等字面值；
// - 合并区域的从格归一为 ''（exceljs 读回时从格镜像主格值，直接展示会出现重复值，
//   与 Excel 实际显示语义不符）。
//
// 防御口径（不崩溃、不猜测、统一 FILE_UNREADABLE，不可重试）：
// - 非 zip 字节（含加密 OOXML 的 OLE 容器）→ assertXlsxBuffer 拦截；
// - zip 解析失败（损坏/截断）→ exceljs 抛错统一 catch 归一；
// - 合法 zip 但 0 个 Sheet → 同口径拒绝。

/** 预览矩阵行数上限（契约冻结：200 行）。 */
export const OUTPUT_PREVIEW_MAX_ROWS = 200
/** 预览矩阵列数上限（契约冻结：40 列）。 */
export const OUTPUT_PREVIEW_MAX_COLUMNS = 40

/** 读回的输出矩阵（fileName 由调用方从产物行注入，xlsx 字节内无原始文件名）。 */
export interface OutputMatrix {
  sheetName: string
  rows: string[][]
  truncated: boolean
  mergedRegionCount: number
}

/** 文件级固定文案：不随底层异常内容变化（脱敏，不泄露内部细节、不猜测原因）。 */
const UNREADABLE_MESSAGE = '输出文件无法读取：文件可能已损坏、已加密或不是有效的 xlsx 工作簿'

// exceljs 类型声明自带模块内 Buffer 接口（extends ArrayBuffer），与 Node Buffer
// 泛型不兼容；运行时 load 接受任意 Buffer 字节，用参数类型提取做受控收窄
//（read-workbook / write-filled-workbook 同法）。
type XlsxLoadInput = Parameters<ExcelJS.Xlsx['load']>[0]

/**
 * 读取输出产物的预览矩阵：取第一个工作表（表单类输出主数据在首表，与识别链路
 * 一致），按 200×40 上限截断。任何解析失败统一 FILE_UNREADABLE（不可重试），
 * 由调用方决定"文件可能被移动"等场景文案。
 */
export async function readOutputMatrix(buffer: Buffer): Promise<OutputMatrix> {
  assertXlsxBuffer(buffer)

  const workbook = new ExcelJS.Workbook()
  let loaded: ExcelJS.Workbook
  try {
    loaded = await workbook.xlsx.load(buffer as unknown as XlsxLoadInput)
  } catch {
    throw createEasyFillError('FILE_UNREADABLE', UNREADABLE_MESSAGE, false)
  }
  // 合法 zip 但 0 个 Sheet：内容不是 xlsx 工作簿（加密包等异常形态），同口径拒绝
  if (loaded.worksheets.length === 0) {
    throw createEasyFillError('FILE_UNREADABLE', UNREADABLE_MESSAGE, false)
  }

  const sheet = loaded.worksheets[0]!
  const merges = ((sheet.model?.merges ?? []) as unknown[]).filter(
    (range): range is string => typeof range === 'string' && range !== ''
  )
  // 合并从格归一集合：区域覆盖的全部地址中非左上角格都视为"从格"
  const mergedSlaveAddresses = new Set<string>()
  for (const range of merges) {
    const region = decodeA1Range(range)
    for (let row = region.startRow; row <= region.endRow; row += 1) {
      for (let column = region.startColumn; column <= region.endColumn; column += 1) {
        if (row === region.startRow && column === region.startColumn) continue
        mergedSlaveAddresses.add(encodeA1Address(row, column))
      }
    }
  }

  // 截断口径：行列上限独立截断，超出任一上限即 truncated=true（如实标注）
  const rowLimit = Math.min(sheet.rowCount, OUTPUT_PREVIEW_MAX_ROWS)
  const columnLimit = Math.min(sheet.columnCount, OUTPUT_PREVIEW_MAX_COLUMNS)
  const truncated = sheet.rowCount > rowLimit || sheet.columnCount > columnLimit

  const rows: string[][] = []
  for (let rowNumber = 1; rowNumber <= rowLimit; rowNumber += 1) {
    const row = sheet.getRow(rowNumber)
    const cells: string[] = []
    for (let columnNumber = 1; columnNumber <= columnLimit; columnNumber += 1) {
      const cell = row.getCell(columnNumber)
      // 合并从格镜像主格值，归一为空（Excel 实际只在主格显示内容）
      cells.push(mergedSlaveAddresses.has(cell.address) ? '' : previewCellValue(cell.value))
    }
    rows.push(cells)
  }

  return { sheetName: sheet.name, rows, truncated, mergedRegionCount: merges.length }
}

/**
 * 单元格值统一字符串化（预览展示口径）。
 * 日期转 ISO 日期串；公式优先取缓存计算结果（无缓存回落公式原文）；其余与
 * read-workbook.normalizeCellValue 同族语义，但不需要公式标记位。
 */
function previewCellValue(rawValue: unknown): string {
  if (rawValue === null || rawValue === undefined) return ''
  if (rawValue instanceof Date) return rawValue.toISOString()
  if (typeof rawValue === 'object') {
    const cellObject = rawValue as Record<string, unknown>
    // 公式格：优先展示缓存计算结果（Excel 中用户看到的就是计算值）
    if (typeof cellObject.formula === 'string' || typeof cellObject.sharedFormula === 'string') {
      const cached = cellObject.result
      if (cached !== null && cached !== undefined) {
        return cached instanceof Date ? cached.toISOString() : String(cached)
      }
      const formula =
        typeof cellObject.formula === 'string' ? cellObject.formula : cellObject.sharedFormula
      return `=${formula}`
    }
    // 富文本格：拼接各段纯文本
    if (Array.isArray(cellObject.richText)) {
      return cellObject.richText
        .map((part) => {
          if (part === null || typeof part !== 'object') return ''
          const text = (part as Record<string, unknown>).text
          return typeof text === 'string' ? text : ''
        })
        .join('')
    }
    // 超链接格：取显示文本（链接地址对预览无意义）
    if (typeof cellObject.hyperlink === 'string') {
      return String(cellObject.text ?? '')
    }
    // 错误格（#N/A 等）：保留错误字面值
    if (typeof cellObject.error === 'string') {
      return cellObject.error
    }
  }
  // 数字/布尔/字符串统一 String()（契约口径）
  return String(rawValue)
}
