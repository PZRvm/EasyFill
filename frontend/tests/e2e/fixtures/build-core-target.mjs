import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'

// 核心流程使用真实黄金表扩展日期对，保留格式/长度/时间倒挂三类校验场景。
const workbook = new ExcelJS.Workbook()
await workbook.xlsx.readFile(fileURLToPath(new URL('./scenario1-target.xlsx', import.meta.url)))
const sheet = workbook.worksheets[0]
for (const [row, label, seed] of [
  [22, '开始日期', '2026-03-01'],
  [23, '结束日期', '2026-05-30']
]) {
  sheet.getCell(`B${row}`).value = label
  sheet.mergeCells(`C${row}:E${row}`)
  sheet.getCell(`C${row}`).border = { bottom: { style: 'thin' } }
  // 种子 ISO 日期值：dataType 按已有值形态推断，空值会退化为 string 使
  // 时间倒挂（逻辑）校验永不生效；写入日期形态保证 date 类型被识别。
  sheet.getCell(`C${row}`).value = seed
}
await workbook.xlsx.writeFile(fileURLToPath(new URL('./奖学金申请.xlsx', import.meta.url)))
