import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ExcelJS from 'exceljs'
import { describe, expect, it } from 'vitest'
import { compareCellValue } from './compare-cell-value'
import { writeFilledWorkbook, type FilledFieldWrite } from './write-filled-workbook'

// 值语义等价判定单测【阶段 8 步骤 2】
//
// 覆盖口径：四类 dataType 的等价/不等价/边界 + keep_empty 空值语义 + 真实
// exceljs 读回形态的 round-trip 集成（writeFilledWorkbook 写入 → 原生 exceljs
// 读回 → compareCellValue 核对），锚定"写入器转换口径"的等价语义不漂移。
// 另含模块纯度断言（零 IPC/服务装配/文件系统依赖）。

// exceljs 类型声明自带模块内 Buffer 接口，与 Node Buffer 泛型不兼容；受控收窄（同法）。
type XlsxLoadInput = Parameters<ExcelJS.Xlsx['load']>[0]

describe('compareCellValue：number 语义等价', () => {
  it("'42.50' 与数值 42.5 等价（Number 语义，非字符串逐字比较）", () => {
    expect(compareCellValue('number', '42.50', 42.5)).toBe(true)
  })

  it("期望值带空白与字符串形态的实际值等价（' 42.50 ' 对 '42.5'）", () => {
    expect(compareCellValue('number', ' 42.50 ', '42.5')).toBe(true)
  })

  it('数值不等 / 实际值不可解析 / 期望值违反解析口径 均不等价', () => {
    expect(compareCellValue('number', '42.50', 42.6)).toBe(false)
    expect(compareCellValue('number', '42.50', '四十二')).toBe(false)
    expect(compareCellValue('number', '三十七元', 37)).toBe(false)
  })
})

describe('compareCellValue：date 语义等价', () => {
  it("'2026-09-01' 与 exceljs 读回的 UTC 零点 Date 等价（ISO 解析时间戳比较）", () => {
    expect(compareCellValue('date', '2026-09-01', new Date('2026-09-01T00:00:00.000Z'))).toBe(true)
  })

  it('实际值为等义 ISO 字串时等价；日期不同或方言形态（2026/9/1）不等价', () => {
    expect(compareCellValue('date', '2026-09-01', '2026-09-01')).toBe(true)
    expect(compareCellValue('date', '2026-09-01', new Date('2026-09-02T00:00:00.000Z'))).toBe(false)
    expect(compareCellValue('date', '2026-09-01', '2026/9/1')).toBe(false)
  })

  it('期望值违反 ISO 口径（2026/09/01）恒不等价（防御分支，真实链路写入器先拒绝）', () => {
    expect(compareCellValue('date', '2026/09/01', new Date('2026-09-01T00:00:00.000Z'))).toBe(false)
  })
})

describe('compareCellValue：boolean 语义等价', () => {
  it("'TRUE'（大写）与布尔 true 等价（大小写不敏感）", () => {
    expect(compareCellValue('boolean', 'TRUE', true)).toBe(true)
    expect(compareCellValue('boolean', 'false', false)).toBe(true)
  })

  it('布尔不同侧不等价；非法期望值（yes）恒不等价', () => {
    expect(compareCellValue('boolean', 'true', false)).toBe(false)
    expect(compareCellValue('boolean', 'yes', true)).toBe(false)
  })
})

describe('compareCellValue：string 语义等价', () => {
  it("trim 后相等：' 张三 ' 与 '张三' 等价", () => {
    expect(compareCellValue('string', ' 张三 ', '张三')).toBe(true)
  })

  it('内容不同 / 实际值为空或对象形态（富文本）不等价', () => {
    expect(compareCellValue('string', '张三', '李四')).toBe(false)
    expect(compareCellValue('string', '张三', null)).toBe(false)
    expect(compareCellValue('string', '张三', { richText: [{ text: '张三' }] })).toBe(false)
  })
})

describe('compareCellValue：keep_empty 空值语义', () => {
  it('期望值为空（null/undefined/空白串）恒等价：写入器未触碰目标格，无核对面', () => {
    expect(compareCellValue('string', null, null)).toBe(true)
    expect(compareCellValue('number', undefined, 42)).toBe(true)
    expect(compareCellValue('string', '   ', '任意残留值')).toBe(true)
  })
})

describe('compareCellValue：真实读回形态集成（写入 → exceljs 读回 → 核对）', () => {
  it('四类 dataType 经 writeFilledWorkbook 写入并读回后全部判等价；篡改后判不等价', async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('表')
    sheet.getCell('B1').value = '姓名'
    sheet.getCell('B2').value = '金额'
    sheet.getCell('B3').value = '是否在校'
    sheet.getCell('B4').value = '入学日期'
    // 目标格预置旧值：保证 C 列进入 Sheet 实际使用范围（写入器越界复核的前提）
    sheet.getCell('C1').value = '旧值1'
    sheet.getCell('C2').value = '旧值2'
    sheet.getCell('C3').value = '旧值3'
    sheet.getCell('C4').value = '旧值4'
    const original = Buffer.from(new Uint8Array(await workbook.xlsx.writeBuffer()))

    const fields: FilledFieldWrite[] = [
      {
        fieldId: 'f-name',
        label: '姓名',
        sheet: '表',
        targetRange: 'C1',
        dataType: 'string',
        finalValue: '张三'
      },
      {
        fieldId: 'f-amount',
        label: '金额',
        sheet: '表',
        targetRange: 'C2',
        dataType: 'number',
        finalValue: ' 42.50 '
      },
      {
        fieldId: 'f-flag',
        label: '是否在校',
        sheet: '表',
        targetRange: 'C3',
        dataType: 'boolean',
        finalValue: 'TRUE'
      },
      {
        fieldId: 'f-date',
        label: '入学日期',
        sheet: '表',
        targetRange: 'C4',
        dataType: 'date',
        finalValue: '2026-09-01'
      }
    ]
    const output = await writeFilledWorkbook({ originalBuffer: original, fields })

    // 原生 exceljs 读回（write_consistency 的实际取值路径同构）
    const reloaded = new ExcelJS.Workbook()
    await reloaded.xlsx.load(output as unknown as XlsxLoadInput)
    const readBack = reloaded.getWorksheet('表')!
    for (const field of fields) {
      const actual = readBack.getCell(field.targetRange).value
      expect(compareCellValue(field.dataType, field.finalValue, actual)).toBe(true)
    }

    // 篡改数值格后不等价（write_consistency 检出面）
    readBack.getCell('C2').value = 43
    expect(compareCellValue('number', ' 42.50 ', readBack.getCell('C2').value)).toBe(false)
  })
})

describe('compareCellValue：模块纯度', () => {
  it('源码 import 不含 electron/IPC/服务装配/文件系统依赖（零写路径）', () => {
    const source = readFileSync(join(import.meta.dirname, 'compare-cell-value.ts'), 'utf8')
    const importLines = source
      .split('\n')
      .filter((line) => line.trimStart().startsWith('import'))
      .join('\n')
    expect(importLines).not.toMatch(/electron/i)
    expect(importLines).not.toMatch(/\bipc\b/i)
    expect(importLines).not.toMatch(/easyfill-service|analysis-mock-engine|apis\//)
    expect(importLines).not.toMatch(/node:fs|\bfs\b/)
  })
})
