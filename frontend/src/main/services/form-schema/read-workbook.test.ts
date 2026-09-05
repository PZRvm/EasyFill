import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ExcelJS from 'exceljs'
import { describe, expect, it } from 'vitest'
import {
  assertXlsxBuffer,
  decodeA1Address,
  decodeA1Range,
  encodeA1Address,
  readWorkbook,
  type ReadWorkbook,
  type ReadWorkbookCell
} from './read-workbook'

// read-workbook 单测【阶段 6 步骤 3】
//
// 覆盖：黄金夹具（场景1目标表，合成表单入库，坐标口径见 testdata/scenario1/
// MANIFEST.md 第⑥节）读回断言、公式/富文本/数字布尔值归一分支、以及文件级
// 防御路径（非 zip 字节、加密 OLE 容器、损坏截断、合法 zip 非 xlsx 内容）。
// 本测试吸收并替代步骤 1 的 exceljs-smoke.test.ts 冒烟覆盖。

// 黄金夹具路径：测试文件与 fixtures/ 同目录，直接基于 import.meta.dirname 解析
const fixturePath = join(import.meta.dirname, 'fixtures', 'scenario1-target.xlsx')
const fixtureBuffer = readFileSync(fixturePath)

/** 按地址取单元格（不存在返回 undefined——空待填位不进入 cells 数组）。 */
const cellOf = (
  workbook: ReadWorkbook,
  sheetName: string,
  address: string
): ReadWorkbookCell | undefined =>
  workbook.sheets
    .find((sheet) => sheet.name === sheetName)
    ?.cells.find((cell) => cell.address === address)

/** 捕获同步抛出的错误对象（createEasyFillError 产出纯对象，非 Error 实例）。 */
const captureSyncError = (fn: () => unknown): unknown => {
  try {
    fn()
  } catch (error) {
    return error
  }
  return undefined
}

/**
 * 手工构造最小合法 zip（stored 单条目，113 字节）：真实加密 xlsx 无法在测试内
 * 生成（OLE 加密容器需要私有密钥派生），本夹具覆盖同一归一路径——合法 zip
 * 但内容不是 xlsx 工作簿（exceljs 读回 0 个 Sheet）。真实加密 OOXML 是 OLE
 * 复合文档（魔数 D0 CF 11 E0），由 assertXlsxBuffer 的 zip 魔数校验拦截。
 */
function buildMinimalZipBuffer(): Buffer {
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

  // Local file header（30 字节固定头 + 文件名）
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

describe('readWorkbook：黄金夹具（场景1目标表）', () => {
  it('读回 Sheet 名、维度与合并区域', async () => {
    const workbook = await readWorkbook(fixtureBuffer, '个人信息与竞赛成果汇总表.xlsx')
    expect(workbook.workbookName).toBe('个人信息与竞赛成果汇总表.xlsx')
    expect(workbook.sheets.map((sheet) => sheet.name)).toEqual(['申请表'])
    const sheet = workbook.sheets[0]!
    expect(sheet.rowCount).toBe(19)
    expect(sheet.columnCount).toBe(6)
    // 合并区精确集合：标题横幅 + 两个 generative 长文本合并区
    expect([...sheet.merges].sort()).toEqual(['B1:F1', 'C11:E14', 'C16:E19'])
  })

  it('读回标签单元格值与已有值，且全表无公式', async () => {
    const workbook = await readWorkbook(fixtureBuffer, '目标表.xlsx')
    expect(cellOf(workbook, '申请表', 'B3')).toMatchObject({
      address: 'B3',
      value: '姓名*',
      isFormula: false,
      isMerged: false
    })
    // 已有值占位：C6 预填「居民身份证」（FRM-005 已有值路径锚点）
    expect(cellOf(workbook, '申请表', 'C6')).toMatchObject({
      value: '居民身份证',
      isFormula: false,
      isMerged: false
    })
    // 合成夹具不含任何公式
    expect(sheetCells(workbook).every((cell) => !cell.isFormula)).toBe(true)
  })

  it('合并区归属标记正确：标题主格有值、从格值归一为空', async () => {
    const workbook = await readWorkbook(fixtureBuffer, '目标表.xlsx')
    // B1 为标题合并区 B1:F1 的主格：保留文本并标记合并
    expect(cellOf(workbook, '申请表', 'B1')).toMatchObject({
      value: '个人信息与竞赛成果汇总表',
      isMerged: true
    })
    // C1 为合并从格：exceljs 会镜像主格值，这里必须归一为空
    expect(cellOf(workbook, '申请表', 'C1')).toMatchObject({ value: '', isMerged: true })
    // C11 为长文本合并区 C11:E14 顶格：空待填位、标记合并
    expect(cellOf(workbook, '申请表', 'C11')).toMatchObject({ value: '', isMerged: true })
    expect(cellOf(workbook, '申请表', 'E14')).toMatchObject({ value: '', isMerged: true })
    // 空待填位（如 C3）从未写入，不出现在 cells 数组中
    expect(cellOf(workbook, '申请表', 'C3')).toBeUndefined()
  })
})

describe('readWorkbook：值归一分支（公式/富文本/数字/布尔）', () => {
  it('公式格取原文加 = 前缀，富文本拼接，数字布尔统一 String()', async () => {
    // 测试内现造最小工作簿覆盖公式分支（黄金夹具为空表、无公式）
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('公式表')
    sheet.getCell('A1').value = 10
    sheet.getCell('A2').value = 32
    sheet.getCell('A3').value = { formula: 'A1+A2' }
    sheet.getCell('B1').value = { richText: [{ text: '富' }, { text: '文本' }] }
    sheet.getCell('C1').value = true
    sheet.getCell('D1').value = 3.5
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer())

    const read = await readWorkbook(buffer, '公式表.xlsx')
    expect(cellOf(read, '公式表', 'A1')).toMatchObject({ value: '10', isFormula: false })
    expect(cellOf(read, '公式表', 'A3')).toMatchObject({ value: '=A1+A2', isFormula: true })
    expect(cellOf(read, '公式表', 'B1')).toMatchObject({ value: '富文本', isFormula: false })
    expect(cellOf(read, '公式表', 'C1')).toMatchObject({ value: 'true', isFormula: false })
    expect(cellOf(read, '公式表', 'D1')).toMatchObject({ value: '3.5', isFormula: false })
  })
})

describe('readWorkbook：文件级防御路径（FILE_UNREADABLE）', () => {
  it('非 zip 字节（含真实加密 OOXML 的 OLE 容器魔数）被魔数校验拒绝', async () => {
    await expect(readWorkbook(Buffer.from('not a zip'), 'x.xlsx')).rejects.toMatchObject({
      code: 'FILE_UNREADABLE',
      retryable: false,
      message: '目标文件无法读取：不是有效的 xlsx 工作簿'
    })
    // 真实加密 OOXML 为 OLE 复合文档容器（D0 CF 11 E0 A1 B1 1A E1 开头）
    const oleMagic = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0])
    await expect(readWorkbook(oleMagic, '加密.xlsx')).rejects.toMatchObject({
      code: 'FILE_UNREADABLE'
    })
    await expect(readWorkbook(Buffer.alloc(0), '空.xlsx')).rejects.toMatchObject({
      code: 'FILE_UNREADABLE'
    })
  })

  it('损坏/截断的 zip 字节：exceljs 抛错统一归一为 FILE_UNREADABLE', async () => {
    // zip 魔数合法但 central directory 被截断——真实损坏文件形态
    const truncated = fixtureBuffer.subarray(0, 100)
    await expect(readWorkbook(truncated, '损坏.xlsx')).rejects.toMatchObject({
      code: 'FILE_UNREADABLE',
      retryable: false,
      message: '目标文件无法读取：文件可能已损坏、已加密或不是有效的 xlsx 工作簿'
    })
  })

  it('合法 zip 但内容不是 xlsx 工作簿（读回 0 个 Sheet）被拒绝', async () => {
    // 见 buildMinimalZipBuffer 注释：真实加密文件无法在测试内生成，本夹具覆盖
    // 同一归一路径（合法 zip、非工作簿内容 → 0 Sheet → FILE_UNREADABLE，不猜测）
    const minimalZip = buildMinimalZipBuffer()
    await expect(readWorkbook(minimalZip, '伪装.xlsx')).rejects.toMatchObject({
      code: 'FILE_UNREADABLE',
      retryable: false
    })
  })

  it('空工作簿名作为入参错误拒绝（名称将进入 Form Schema 契约）', async () => {
    await expect(readWorkbook(fixtureBuffer, '')).rejects.toMatchObject({
      code: 'INVALID_INPUT'
    })
  })
})

describe('assertXlsxBuffer：zip 魔数校验', () => {
  it('通过合法 xlsx 字节，拒绝非 zip 字节与加密容器字节', () => {
    expect(() => assertXlsxBuffer(fixtureBuffer)).not.toThrow()
    const notZip = captureSyncError(() => assertXlsxBuffer(Buffer.from('not a zip')))
    expect(notZip).toMatchObject({ code: 'FILE_UNREADABLE', retryable: false })
    const encrypted = captureSyncError(() =>
      assertXlsxBuffer(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))
    )
    expect(encrypted).toMatchObject({ code: 'FILE_UNREADABLE', retryable: false })
  })
})

describe('A1 地址编解码', () => {
  it('地址与区域往返编解码（含多字母列）', () => {
    expect(encodeA1Address(3, 2)).toBe('B3')
    expect(decodeA1Address('B3')).toEqual({ row: 3, column: 2 })
    // 多字母列：AA=27、AB=28
    expect(encodeA1Address(1, 27)).toBe('AA1')
    expect(decodeA1Address('AB12')).toEqual({ row: 12, column: 28 })
    expect(decodeA1Range('B1:F1')).toEqual({
      range: 'B1:F1',
      startRow: 1,
      startColumn: 2,
      endRow: 1,
      endColumn: 6
    })
  })
})

/** 取申请表全部单元格（公式存在性总检用）。 */
function sheetCells(workbook: ReadWorkbook): ReadWorkbookCell[] {
  const sheet = workbook.sheets.find((item) => item.name === '申请表')
  expect(sheet).toBeDefined()
  return sheet!.cells
}
