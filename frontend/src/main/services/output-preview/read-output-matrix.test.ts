import { join } from 'node:path'
import ExcelJS from 'exceljs'
import { describe, expect, it } from 'vitest'
import {
  OUTPUT_PREVIEW_MAX_COLUMNS,
  OUTPUT_PREVIEW_MAX_ROWS,
  readOutputMatrix
} from './read-output-matrix'

// read-output-matrix 单测【阶段 8 步骤 5】
//
// 覆盖：黄金夹具（场景1目标表，与写入器/识别层同一基线）读回矩阵、单元格
// 字符串化分支（空/数字/布尔/日期 ISO/公式缓存结果/富文本/超链接/错误格/合并从格
// 归一）、200×40 截断与 truncated 如实标注、合并区计数、以及文件级防御路径
//（非 zip 字节、损坏 zip、合法 zip 非 xlsx 内容 → FILE_UNREADABLE 不可重试）。
// 模块零 IPC/文件系统依赖：输入输出都是字节与纯数据（import 纯度由目录隔离保证）。

/** 捕获异步抛出的错误对象（createEasyFillError 产出纯对象，非 Error 实例）。 */
const captureAsyncError = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  return undefined
}

/** 用 exceljs 在内存构造 xlsx 字节（写真实 Date 时 exceljs 会落日期序列）。 */
async function buildBuffer(configure: (sheet: ExcelJS.Worksheet) => void): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('输出表')
  configure(sheet)
  const output = await workbook.xlsx.writeBuffer()
  return Buffer.from(new Uint8Array(output))
}

describe('readOutputMatrix：输出产物预览矩阵', () => {
  it('黄金夹具读回：场景1目标表字节可解析为矩阵，首表名称与合并区计数如实', async () => {
    // 场景1夹具由脚本生成（合成表单入库），不含真实个人信息；坐标口径与
    // read-workbook / write-filled-workbook 测试共享同一基线（19 行 × 6 列、
    // 三个合并区 B1:F1 / C11:E14 / C16:E19）。
    const { readFileSync } = await import('node:fs')
    const fixtureBuffer = readFileSync(
      join(import.meta.dirname, '..', 'form-schema', 'fixtures', 'scenario1-target.xlsx')
    )

    const matrix = await readOutputMatrix(fixtureBuffer)

    expect(matrix.sheetName).toBe('申请表')
    expect(matrix.truncated).toBe(false)
    expect(matrix.mergedRegionCount).toBe(3)
    // 场景1首表 19 行 × 6 列，远低于 200×40 上限，矩阵完整读出
    expect(matrix.rows).toHaveLength(19)
    expect(matrix.rows[0]).toHaveLength(6)
    // 标题合并区主格 B1 保留值、从格 C1 归一为空串（矩阵按 1 起始下标换算）
    expect(matrix.rows[0]![1]).toBe('个人信息与竞赛成果汇总表')
    expect(matrix.rows[0]![2]).toBe('')
    // 矩阵内全部为字符串（契约 rows: string[][]）。
    for (const row of matrix.rows) {
      for (const cell of row) expect(typeof cell).toBe('string')
    }
  })

  it('单元格字符串化：空格为空串、数字/布尔转字符串、日期转 ISO 日期串', async () => {
    const buffer = await buildBuffer((sheet) => {
      sheet.getCell('A1').value = null
      sheet.getCell('B1').value = 42
      sheet.getCell('C1').value = true
      // 写入 Date 对象：exceljs 读回为 Date 实例（UTC 坐标），预览转 ISO 串
      sheet.getCell('D1').value = new Date(Date.UTC(2026, 8, 1))
      sheet.getCell('E1').value = '文本值'
    })

    const matrix = await readOutputMatrix(buffer)

    expect(matrix.rows[0]).toEqual(['', '42', 'true', '2026-09-01T00:00:00.000Z', '文本值'])
  })

  it('公式格优先显示缓存计算结果，无缓存结果时显示公式原文', async () => {
    const buffer = await buildBuffer((sheet) => {
      sheet.getCell('A1').value = 5
      // 有缓存结果的公式：exceljs 读回 { formula, result }
      sheet.getCell('B1').value = { formula: 'A1*2', result: 10 }
      // 无缓存结果的公式（读回时 result 缺省）：显示 '=公式原文'
      const raw = sheet.getCell('C1') as unknown as { value: unknown }
      raw.value = { formula: 'A1+100' }
    })

    const matrix = await readOutputMatrix(buffer)

    expect(matrix.rows[0]![1]).toBe('10')
    expect(matrix.rows[0]![2]).toBe('=A1+100')
  })

  it('合并区域从格归一为空串，主格保留值；合并区计数只统计实际区域', async () => {
    const buffer = await buildBuffer((sheet) => {
      sheet.mergeCells('A1:C1')
      sheet.getCell('A1').value = '标题'
      sheet.mergeCells('A3:A4')
      sheet.getCell('A3').value = '组别'
    })

    const matrix = await readOutputMatrix(buffer)

    expect(matrix.mergedRegionCount).toBe(2)
    expect(matrix.rows[0]![0]).toBe('标题')
    // 合并从格（B1/C1/A4）镜像主格值，必须归一为空串
    expect(matrix.rows[0]![1]).toBe('')
    expect(matrix.rows[0]![2]).toBe('')
    expect(matrix.rows[3]![0]).toBe('')
  })

  it('富文本拼接各段文本、超链接取显示文本、错误格保留字面值', async () => {
    const buffer = await buildBuffer((sheet) => {
      sheet.getCell('A1').value = {
        richText: [
          { font: { bold: true }, text: '加粗' },
          { font: {}, text: '普通' }
        ]
      } as unknown as ExcelJS.CellValue
      sheet.getCell('B1').value = {
        text: '官网',
        hyperlink: 'https://example.com'
      }
      sheet.getCell('C1').value = { error: '#N/A' } as unknown as ExcelJS.CellValue
    })

    const matrix = await readOutputMatrix(buffer)

    expect(matrix.rows[0]![0]).toBe('加粗普通')
    expect(matrix.rows[0]![1]).toBe('官网')
    expect(matrix.rows[0]![2]).toBe('#N/A')
  })

  it('行列超过 200×40 上限时截断并置 truncated=true；未超时 truncated=false', async () => {
    // 超行：构造 201 行 × 1 列（最后一行携带标记值，截断后不得出现）
    const overRows = await buildBuffer((sheet) => {
      for (let row = 1; row <= OUTPUT_PREVIEW_MAX_ROWS + 1; row += 1) {
        sheet.getCell(`A${row}`).value = row === OUTPUT_PREVIEW_MAX_ROWS + 1 ? '越界行' : `行${row}`
      }
    })
    const truncatedByRows = await readOutputMatrix(overRows)
    expect(truncatedByRows.truncated).toBe(true)
    expect(truncatedByRows.rows).toHaveLength(OUTPUT_PREVIEW_MAX_ROWS)
    expect(truncatedByRows.rows.flat()).not.toContain('越界行')

    // 超列：构造 1 行 × 41 列（最后一列携带标记值，截断后不得出现）
    const overColumns = await buildBuffer((sheet) => {
      const row = sheet.getRow(1)
      for (let column = 1; column <= OUTPUT_PREVIEW_MAX_COLUMNS + 1; column += 1) {
        row.getCell(column).value =
          column === OUTPUT_PREVIEW_MAX_COLUMNS + 1 ? '越界列' : `列${column}`
      }
    })
    const truncatedByColumns = await readOutputMatrix(overColumns)
    expect(truncatedByColumns.truncated).toBe(true)
    expect(truncatedByColumns.rows[0]).toHaveLength(OUTPUT_PREVIEW_MAX_COLUMNS)
    expect(truncatedByColumns.rows[0]).not.toContain('越界列')

    // 恰好等于上限（200×40）不算截断
    const exact = await buildBuffer((sheet) => {
      for (let row = 1; row <= OUTPUT_PREVIEW_MAX_ROWS; row += 1) {
        for (let column = 1; column <= OUTPUT_PREVIEW_MAX_COLUMNS; column += 1) {
          sheet.getRow(row).getCell(column).value = 'x'
        }
      }
    })
    const notTruncated = await readOutputMatrix(exact)
    expect(notTruncated.truncated).toBe(false)
    expect(notTruncated.rows).toHaveLength(OUTPUT_PREVIEW_MAX_ROWS)
    expect(notTruncated.rows[0]).toHaveLength(OUTPUT_PREVIEW_MAX_COLUMNS)
  })

  it('区间空洞（中间空行/空列）按空串补齐，矩阵保持矩形', async () => {
    const buffer = await buildBuffer((sheet) => {
      sheet.getCell('A1').value = '首格'
      sheet.getCell('D3').value = '远端格'
    })

    const matrix = await readOutputMatrix(buffer)

    expect(matrix.rows).toHaveLength(3)
    expect(matrix.rows[0]).toHaveLength(4)
    expect(matrix.rows[0]![0]).toBe('首格')
    expect(matrix.rows[0]![1]).toBe('')
    expect(matrix.rows[2]![3]).toBe('远端格')
  })

  it('非 zip 字节（含加密 OOXML 的 OLE 魔数）统一拒绝为 FILE_UNREADABLE 且不可重试', async () => {
    const notZip = Buffer.from('plain text is not a workbook')
    const error = await captureAsyncError(readOutputMatrix(notZip))
    expect(error).toMatchObject({ code: 'FILE_UNREADABLE', retryable: false })

    // 真实加密 OOXML 是 OLE 复合文档容器（D0 CF 11 E0 魔数），同路径拦截
    const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
    const oleError = await captureAsyncError(readOutputMatrix(ole))
    expect(oleError).toMatchObject({ code: 'FILE_UNREADABLE', retryable: false })
  })

  it('损坏 zip 字节（PK 魔数但内容截断）解析失败统一 FILE_UNREADABLE', async () => {
    const valid = await buildBuffer((sheet) => {
      sheet.getCell('A1').value = '完整文件'
    })
    const corrupted = valid.subarray(0, Math.floor(valid.length / 2))
    const error = await captureAsyncError(readOutputMatrix(corrupted))
    expect(error).toMatchObject({ code: 'FILE_UNREADABLE', retryable: false })
  })

  it('合法 zip 但 0 个 Sheet（非 xlsx 内容）同口径拒绝', async () => {
    // 手工构造最小合法 zip（stored 单条目）：与 read-workbook 测试同法，覆盖
    // "合法 zip 但内容不是 xlsx 工作簿"（exceljs 读回 0 个 Sheet）的归一路径。
    const zip = Buffer.from(buildMinimalZipBuffer())
    const error = await captureAsyncError(readOutputMatrix(zip))
    expect(error).toMatchObject({ code: 'FILE_UNREADABLE', retryable: false })
  })
})

/** 构造最小合法 zip（stored 单条目 a.txt）：PK 魔数、CRC 与 central directory 齐备。 */
function buildMinimalZipBuffer(): Uint8Array {
  const name = Buffer.from('a.txt')
  const data = Buffer.from('hello')
  // CRC32 查表计算（zip 规范要求，构造合法 central directory 校验和）
  let crc = 0xffffffff
  const table: number[] = []
  for (let n = 0; n < 256; n += 1) {
    let value = n
    for (let k = 0; k < 8; k += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[n] = value >>> 0
  }
  for (const byte of data) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  crc = (crc ^ 0xffffffff) >>> 0

  // Local file header（30 字节固定头 + 文件名 + 数据）
  const localHeader = Buffer.alloc(30)
  localHeader.writeUInt32LE(0x04034b50, 0)
  localHeader.writeUInt16LE(20, 4)
  localHeader.writeUInt32LE(crc, 14)
  localHeader.writeUInt32LE(data.length, 18)
  localHeader.writeUInt32LE(data.length, 22)
  localHeader.writeUInt16LE(name.length, 26)
  const entry = Buffer.concat([localHeader, name, data])

  // Central directory 记录（46 字节固定头 + 文件名）
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(name.length, 28)
  const centralEntry = Buffer.concat([central, name])

  // End of central directory（22 字节）
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(centralEntry.length, 12)
  eocd.writeUInt32LE(entry.length, 16)
  eocd.writeUInt16LE(1, 20)
  return Buffer.concat([entry, centralEntry, eocd])
}
