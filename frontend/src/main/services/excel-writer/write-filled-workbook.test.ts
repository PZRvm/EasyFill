import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ExcelJS from 'exceljs'
import { beforeAll, describe, expect, it } from 'vitest'
import { buildFormSchema, readWorkbook } from '../form-schema'
import {
  writeFilledWorkbook,
  topLeftAddressOf,
  parseFinalValue,
  type FilledFieldDataType,
  type FilledFieldWrite
} from './write-filled-workbook'
import { captureSyncError } from './test-helpers'

// Excel 写入器单测【阶段 7 步骤 2】
//
// 四组黄金夹具口径：
// ① 内存构造样式丰富工作簿（自定义字体/边框/背景填充/Merge/行高列宽/公式格 + 待填位）
//   → 写入 → exceljs 读回断言：目标格值正确、非目标格值与样式原样、公式保留、Merge
//   集合不变、行高列宽不变、空值跳过、公式格作为目标时以值覆盖（已知语义）；
// ② 场景1黄金夹具集成：用 ../form-schema 的 buildFormSchema 取字段清单（白名单组装
//   与生产调用方同构）+ 决策夹具 → 读回断言值落位（合并区 master、已有值覆盖、空值跳过）；
// ③ 防御矩阵：损坏字节/加密形态/sheet 不存在/range 越界/无法解析/合并从格/
//   number、boolean、date 转换失败，整次拒绝零写入副作用；
// ④ 原件不变量：writer 调用前后原 buffer 逐位不变（Buffer.equals + SHA-256）。
// 另含模块纯度断言：源码 import 不含 electron/IPC/服务装配层依赖。

/** 场景1黄金夹具（阶段 6 锁定基线，只读使用）。 */
const scenario1FixturePath = join(
  import.meta.dirname,
  '..',
  'form-schema',
  'fixtures',
  'scenario1-target.xlsx'
)

/** 捕获异步抛出的错误对象（createEasyFillError 产出纯对象，非 Error 实例）。 */
const captureAsyncError = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  return undefined
}

/** 捕获同步抛出的错误对象（同上，纯函数入参错误用）。 */

const sha256 = (buffer: Buffer): string => createHash('sha256').update(buffer).digest('hex')

// exceljs 类型声明自带模块内 Buffer 接口（extends ArrayBuffer），与 Node Buffer 泛型
// 不兼容；运行时 load 接受任意 Buffer 字节，用参数类型提取做受控收窄（read-workbook 同法）。
type XlsxLoadInput = Parameters<ExcelJS.Xlsx['load']>[0]

/**
 * 内存构造样式丰富工作簿：标题合并区（自定义字体）、标签格（背景填充 + 字体色）、
 * 已有值目标格（边框）、合并目标区、自定义日期格式的目标格、跳过位、行高列宽、
 * 公式格——覆盖验收要求的六类关键样式与写入语义。
 */
async function buildRichWorkbookBuffer(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('申请表')

  // 标题合并区 B1:F1：自定义字体（名称/字号/加粗/字体色）
  sheet.mergeCells('B1:F1')
  sheet.getCell('B1').value = '个人信息与竞赛成果汇总表'
  sheet.getCell('B1').font = { name: '微软雅黑', size: 14, bold: true, color: { argb: 'FF1F4E79' } }

  // 标签格：背景填充 + 字体色（写入后必须原样保留）
  sheet.getCell('B2').value = '姓名*'
  sheet.getCell('B2').font = { name: '宋体', size: 11, bold: true, color: { argb: 'FF9C0006' } }
  sheet.getCell('B2').fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFFFC7CE' }
  }
  sheet.getCell('B3').value = '金额（元）'
  sheet.getCell('B4').value = '是否在校'
  sheet.getCell('B5').value = '入学日期'
  sheet.getCell('B6').value = '毕业日期'
  sheet.getCell('B7').value = '备注（选填）'

  // 目标格 C2：已有值 + 边框（覆盖写 + 写入后样式保留断言）
  const c2 = sheet.getCell('C2')
  c2.value = '旧姓名'
  c2.border = {
    top: { style: 'thin' },
    left: { style: 'thin', color: { argb: 'FF000000' } }
  }
  // 合并目标区 C5:D5（写入只落 master 格 C5）
  sheet.mergeCells('C5:D5')
  // 日期目标格 C6：预设自定义日期格式（写入后格式必须保留）
  sheet.getCell('C6').numFmt = 'yyyy"年"m"月"d"日"'

  // 行高列宽
  sheet.getRow(1).height = 28
  sheet.getColumn(2).width = 18
  sheet.getColumn(3).width = 12.5

  // 公式格：E10 输入值 + F10 公式（未被写入触碰，公式必须保留）
  sheet.getCell('E10').value = 5
  sheet.getCell('F10').value = { formula: 'E10*2' }

  const output = await workbook.xlsx.writeBuffer()
  return Buffer.from(new Uint8Array(output))
}

/** 把写入产物重新读回为 exceljs 工作簿（断言用）。 */
async function reloadOutput(output: Buffer): Promise<ExcelJS.Worksheet> {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(output as unknown as XlsxLoadInput)
  return workbook.getWorksheet('申请表')!
}

/** 内存夹具的决策清单（覆盖写/四类 dataType/空值跳过）。 */
const richDecisions: FilledFieldWrite[] = [
  {
    fieldId: 'field-申请表-B2',
    label: '姓名*',
    sheet: '申请表',
    targetRange: 'C2',
    dataType: 'string',
    finalValue: '张三'
  },
  {
    fieldId: 'field-申请表-B3',
    label: '金额（元）',
    sheet: '申请表',
    targetRange: 'C3',
    dataType: 'number',
    finalValue: ' 42.50 '
  },
  {
    fieldId: 'field-申请表-B4',
    label: '是否在校',
    sheet: '申请表',
    targetRange: 'C4',
    dataType: 'boolean',
    finalValue: 'TRUE'
  },
  {
    fieldId: 'field-申请表-B5',
    label: '入学日期',
    sheet: '申请表',
    targetRange: 'C5',
    dataType: 'date',
    finalValue: '2026-09-01'
  },
  {
    fieldId: 'field-申请表-B6',
    label: '毕业日期',
    sheet: '申请表',
    targetRange: 'C6',
    dataType: 'date',
    finalValue: '2030-06-30'
  },
  {
    fieldId: 'field-申请表-B7',
    label: '备注（选填）',
    sheet: '申请表',
    targetRange: 'C7',
    dataType: 'string',
    finalValue: ''
  }
]

let richOriginal: Buffer
let richWritten: Buffer

beforeAll(async () => {
  richOriginal = await buildRichWorkbookBuffer()
  richWritten = await writeFilledWorkbook({
    originalBuffer: richOriginal,
    fields: richDecisions
  })
})

describe('writeFilledWorkbook：内存样式黄金夹具', () => {
  it('目标格值与类型正确落位：string 覆盖已有值、number 容忍空白、boolean 大小写不敏感、date 解析为日期', async () => {
    const sheet = await reloadOutput(richWritten)
    // string：C2 原值「旧姓名」被最终值覆盖
    expect(sheet.getCell('C2').value).toBe('张三')
    // number：' 42.50 ' → 42.5（数值型）
    expect(sheet.getCell('C3').value).toBe(42.5)
    // boolean：'TRUE'（大写）→ true（布尔型）
    expect(sheet.getCell('C4').value).toBe(true)
    // date：合并区 master 格 C5 写入 Date，读回为同一 UTC 日期
    const enrollment = sheet.getCell('C5').value
    expect(enrollment).toBeInstanceOf(Date)
    expect((enrollment as Date).toISOString()).toBe('2026-09-01T00:00:00.000Z')
    const graduation = sheet.getCell('C6').value
    expect(graduation).toBeInstanceOf(Date)
    expect((graduation as Date).toISOString()).toBe('2030-06-30T00:00:00.000Z')
  })

  it('空值字段跳过不写：目标格保持空白未被触碰', async () => {
    const sheet = await reloadOutput(richWritten)
    expect(sheet.getCell('C7').value).toBeNull()
  })

  it('非目标格值与样式原样：标题字体、标签背景填充与字体色不被写入波及', async () => {
    const sheet = await reloadOutput(richWritten)
    // 标题合并区 master 格 B1 的值与自定义字体
    expect(sheet.getCell('B1').value).toBe('个人信息与竞赛成果汇总表')
    expect(sheet.getCell('B1').font).toMatchObject({
      name: '微软雅黑',
      size: 14,
      bold: true,
      color: { argb: 'FF1F4E79' }
    })
    // 标签格 B2 的值、背景填充与字体色
    expect(sheet.getCell('B2').value).toBe('姓名*')
    expect(sheet.getCell('B2').fill).toMatchObject({
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFFFC7CE' }
    })
    expect(sheet.getCell('B2').font).toMatchObject({
      name: '宋体',
      bold: true,
      color: { argb: 'FF9C0006' }
    })
    // 其余标签格值原样
    expect(sheet.getCell('B5').value).toBe('入学日期')
  })

  it('目标格自身样式在写入后保留：写值不冲掉既有边框与自定义日期格式', async () => {
    const sheet = await reloadOutput(richWritten)
    // C2 被写入但边框原样
    expect(sheet.getCell('C2').border).toMatchObject({
      top: { style: 'thin' },
      left: { style: 'thin', color: { argb: 'FF000000' } }
    })
    // C6 被写入日期但自定义日期格式保留
    expect(sheet.getCell('C6').numFmt).toBe('yyyy"年"m"月"d"日"')
  })

  it('公式格公式保留：未被写入触碰的公式原样、公式输入值不动', async () => {
    const sheet = await reloadOutput(richWritten)
    expect(sheet.getCell('E10').value).toBe(5)
    const formulaCell = sheet.getCell('F10').value as { formula?: string }
    expect(formulaCell.formula).toBe('E10*2')
  })

  it('Merge 集合不变：标题区与合并目标区原样保留', async () => {
    const sheet = await reloadOutput(richWritten)
    expect(sheet.model.merges).toEqual(['B1:F1', 'C5:D5'])
  })

  it('行高列宽不变', async () => {
    const sheet = await reloadOutput(richWritten)
    expect(sheet.getRow(1).height).toBe(28)
    expect(sheet.getColumn(2).width).toBe(18)
    expect(sheet.getColumn(3).width).toBe(12.5)
  })

  it('已知语义：公式格被选为目标格时以值覆盖公式', async () => {
    // 识别层本不产出公式待填位，此处锁定写入器对已知语义的行为（值覆盖、公式消失）
    const output = await writeFilledWorkbook({
      originalBuffer: richOriginal,
      fields: [
        {
          fieldId: 'field-申请表-F10',
          label: '公式位',
          sheet: '申请表',
          targetRange: 'F10',
          dataType: 'string',
          finalValue: '手工汇总值'
        }
      ]
    })
    const sheet = await reloadOutput(output)
    expect(sheet.getCell('F10').value).toBe('手工汇总值')
    expect(sheet.getCell('F10').value).not.toHaveProperty('formula')
    // 公式输入格不受影响
    expect(sheet.getCell('E10').value).toBe(5)
  })
})

describe('writeFilledWorkbook：场景1黄金夹具集成', () => {
  it('按 build-form-schema 字段清单写入决策夹具：全部值落位（合并区写 master、已有值覆盖、空值跳过）', async () => {
    // 白名单组装与生产调用方同构：字段位置与 dataType 全部来自 buildFormSchema
    const fixtureBuffer = readFileSync(scenario1FixturePath)
    const schema = buildFormSchema(
      'task-scenario1-write',
      await readWorkbook(fixtureBuffer, '个人信息与竞赛成果汇总表.xlsx')
    )
    expect(schema.fields).toHaveLength(11)

    // 决策夹具（合成数据，不含真实个人信息）：按 fieldId 注入最终值
    const decisionValues: Record<string, string> = {
      'field-申请表-B3': '张三',
      'field-申请表-B4': '110101199001011234',
      'field-申请表-B5': '示范大学',
      'field-申请表-B6': '护照',
      'field-申请表-B7': '软件工程',
      'field-申请表-B8': '本科',
      'field-申请表-B9': '',
      'field-申请表-B10': '13800000000',
      'field-申请表-B11': '全国大学生软件建模竞赛一等奖',
      'field-申请表-B15': '大学英语六级',
      'field-申请表-B16': '热爱工程技术，擅长工程实现'
    }
    const fields: FilledFieldWrite[] = schema.fields.map((field) => ({
      fieldId: field.id,
      label: field.label,
      sheet: field.sheet,
      targetRange: field.targetRange,
      dataType: field.dataType,
      finalValue: decisionValues[field.id] ?? ''
    }))

    const output = await writeFilledWorkbook({ originalBuffer: fixtureBuffer, fields })
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(output as unknown as XlsxLoadInput)
    const sheet = workbook.getWorksheet('申请表')!

    // 逐字段断言值落位（targetRange 即写入位置）
    expect(sheet.getCell('C3').value).toBe('张三')
    expect(sheet.getCell('C4').value).toBe('110101199001011234')
    expect(sheet.getCell('C5').value).toBe('示范大学')
    // 已有值格覆盖写：证件类型 C6 预填「居民身份证」被决策值覆盖
    expect(sheet.getCell('C6').value).toBe('护照')
    expect(sheet.getCell('C7').value).toBe('软件工程')
    expect(sheet.getCell('C8').value).toBe('本科')
    // 空值字段（学制）跳过不写：C9 保持空白
    expect(sheet.getCell('C9').value).toBeNull()
    expect(sheet.getCell('C10').value).toBe('13800000000')
    // 合并区写 master 格：竞赛获奖情况 C11:E14 与 个人简介 C16:E19 均落左上格
    expect(sheet.getCell('C11').value).toBe('全国大学生软件建模竞赛一等奖')
    expect(sheet.getCell('C16').value).toBe('热爱工程技术，擅长工程实现')
    // 标题合并区与全部 Merge 集合不变
    expect(sheet.getCell('B1').value).toBe('个人信息与竞赛成果汇总表')
    expect(sheet.model.merges).toEqual(['B1:F1', 'C11:E14', 'C16:E19'])
  })
})

describe('writeFilledWorkbook：防御矩阵', () => {
  it('损坏字节（非 zip / 截断 zip）→ EXCEL_WRITE_FAILED（retryable=true）', async () => {
    const notZip = await captureAsyncError(
      writeFilledWorkbook({
        originalBuffer: Buffer.from('not a zip'),
        fields: richDecisions
      })
    )
    expect(notZip).toMatchObject({ code: 'EXCEL_WRITE_FAILED', retryable: true })

    const truncated = await captureAsyncError(
      writeFilledWorkbook({ originalBuffer: richOriginal.subarray(0, 100), fields: richDecisions })
    )
    expect(truncated).toMatchObject({ code: 'EXCEL_WRITE_FAILED', retryable: true })
  })

  it('加密形态（OLE 复合文档魔数）→ EXCEL_WRITE_FAILED', async () => {
    // 真实加密 OOXML 是 OLE 容器（D0 CF 11 E0 开头），按文件级写入失败拒绝
    const encrypted = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0])
    const error = await captureAsyncError(
      writeFilledWorkbook({ originalBuffer: encrypted, fields: richDecisions })
    )
    expect(error).toMatchObject({ code: 'EXCEL_WRITE_FAILED', retryable: true })
  })

  it('sheet 不存在 → WRITE_RANGE_FORBIDDEN（retryable=false）', async () => {
    const error = await captureAsyncError(
      writeFilledWorkbook({
        originalBuffer: richOriginal,
        fields: [
          {
            fieldId: 'field-不存在表-B2',
            label: '姓名*',
            sheet: '不存在表',
            targetRange: 'C2',
            dataType: 'string',
            finalValue: '张三'
          }
        ]
      })
    )
    expect(error).toMatchObject({ code: 'WRITE_RANGE_FORBIDDEN', retryable: false })
    expect((error as { message: string }).message).toContain('不存在表')
  })

  it('range 越界（超出工作表实际使用范围）→ WRITE_RANGE_FORBIDDEN', async () => {
    const error = await captureAsyncError(
      writeFilledWorkbook({
        originalBuffer: richOriginal,
        fields: [
          {
            fieldId: 'field-申请表-B2',
            label: '姓名*',
            sheet: '申请表',
            targetRange: 'C9999',
            dataType: 'string',
            finalValue: '张三'
          }
        ]
      })
    )
    expect(error).toMatchObject({ code: 'WRITE_RANGE_FORBIDDEN', retryable: false })
  })

  it('非法 range 形态（无法解析）→ WRITE_RANGE_FORBIDDEN（不升级为内部错误）', async () => {
    const error = await captureAsyncError(
      writeFilledWorkbook({
        originalBuffer: richOriginal,
        fields: [
          {
            fieldId: 'field-申请表-B2',
            label: '姓名*',
            sheet: '申请表',
            targetRange: 'not-a-range',
            dataType: 'string',
            finalValue: '张三'
          }
        ]
      })
    )
    expect(error).toMatchObject({ code: 'WRITE_RANGE_FORBIDDEN', retryable: false })
  })

  it('合并区非左上格为目标 → WRITE_RANGE_FORBIDDEN（写从格会丢值，拒绝）', async () => {
    // C5:D5 为合并区，D5 是从格
    const error = await captureAsyncError(
      writeFilledWorkbook({
        originalBuffer: richOriginal,
        fields: [
          {
            fieldId: 'field-申请表-B5',
            label: '入学日期',
            sheet: '申请表',
            targetRange: 'D5',
            dataType: 'string',
            finalValue: '2026-09-01'
          }
        ]
      })
    )
    expect(error).toMatchObject({ code: 'WRITE_RANGE_FORBIDDEN', retryable: false })
    expect((error as { message: string }).message).toContain('非左上格')
  })

  it('number 转换失败（用户手输非数字）→ EXCEL_WRITE_FAILED，文案指明字段标签', async () => {
    const error = await captureAsyncError(
      writeFilledWorkbook({
        originalBuffer: richOriginal,
        fields: [
          {
            fieldId: 'field-申请表-B3',
            label: '金额（元）',
            sheet: '申请表',
            targetRange: 'C3',
            dataType: 'number',
            finalValue: '三十七元'
          }
        ]
      })
    )
    expect(error).toMatchObject({ code: 'EXCEL_WRITE_FAILED', retryable: true })
    const message = (error as { message: string }).message
    expect(message).toContain('金额（元）')
    expect(message).toContain('数字')
    // 错误文案不含绝对路径
    expect(message).not.toContain('/')
  })

  it('boolean 非法值 → EXCEL_WRITE_FAILED，文案指明字段标签', async () => {
    const error = await captureAsyncError(
      writeFilledWorkbook({
        originalBuffer: richOriginal,
        fields: [
          {
            fieldId: 'field-申请表-B4',
            label: '是否在校',
            sheet: '申请表',
            targetRange: 'C4',
            dataType: 'boolean',
            finalValue: 'yes'
          }
        ]
      })
    )
    expect(error).toMatchObject({ code: 'EXCEL_WRITE_FAILED', retryable: true })
    expect((error as { message: string }).message).toContain('是否在校')
  })

  it('date 非法格式（非 ISO/YYYY-MM-DD）→ EXCEL_WRITE_FAILED', async () => {
    const error = await captureAsyncError(
      writeFilledWorkbook({
        originalBuffer: richOriginal,
        fields: [
          {
            fieldId: 'field-申请表-B5',
            label: '入学日期',
            sheet: '申请表',
            targetRange: 'C5',
            dataType: 'date',
            finalValue: '2026/09/01'
          }
        ]
      })
    )
    expect(error).toMatchObject({ code: 'EXCEL_WRITE_FAILED', retryable: true })
    expect((error as { message: string }).message).toContain('入学日期')
  })

  it('整次拒绝零写入副作用：合法字段混入一个越界字段时整次抛错、不产出输出', async () => {
    const error = await captureAsyncError(
      writeFilledWorkbook({
        originalBuffer: richOriginal,
        fields: [
          richDecisions[0]!,
          {
            fieldId: 'field-申请表-B99',
            label: '越界项',
            sheet: '申请表',
            targetRange: 'C9999',
            dataType: 'string',
            finalValue: '越界'
          }
        ]
      })
    )
    // 先校验后写入：越界字段在任何单元格被写入前拒绝整次
    expect(error).toMatchObject({ code: 'WRITE_RANGE_FORBIDDEN', retryable: false })
  })

  it('同格重复目标显式拒绝（审查 L5）：两个字段指向同一目标格时 WRITE_RANGE_FORBIDDEN，不静默决胜', async () => {
    const first = richDecisions[0]!
    const error = await captureAsyncError(
      writeFilledWorkbook({
        originalBuffer: richOriginal,
        fields: [
          first,
          {
            // 与 first 同 sheet 同目标格，fieldId/标签不同——白名单不变量
            //（一字段一位置）被上游数据破坏时必须显式暴露
            fieldId: 'field-duplicate',
            label: '重复目标',
            sheet: first.sheet,
            targetRange: first.targetRange,
            dataType: 'string',
            finalValue: '后写者'
          }
        ]
      })
    )
    expect(error).toMatchObject({ code: 'WRITE_RANGE_FORBIDDEN', retryable: false })
    const message = (error as { message: string }).message
    expect(message).toContain('同一目标格')
    expect(message).toContain(first.fieldId)
  })
})

describe('writeFilledWorkbook：原件不变量', () => {
  it('写入前后原 buffer 逐位不变（Buffer.equals + SHA-256），产物是独立新字节', async () => {
    const before = Buffer.from(richOriginal)
    const beforeHash = sha256(richOriginal)
    // 再次执行写入（含覆盖、合并区、四类类型），调用结束后原件必须与调用前完全一致
    const output = await writeFilledWorkbook({
      originalBuffer: richOriginal,
      fields: richDecisions
    })
    expect(richOriginal.equals(before)).toBe(true)
    expect(sha256(richOriginal)).toBe(beforeHash)
    // 产物是写入了值的新字节，而非原件的引用或副本
    expect(output.equals(richOriginal)).toBe(false)
  })
})

describe('topLeftAddressOf：targetRange 左上格口径', () => {
  it('单地址形态（Form Schema 常规形态）：原样返回（大写归一）', () => {
    expect(topLeftAddressOf('C3')).toBe('C3')
    expect(topLeftAddressOf('AB12')).toBe('AB12')
  })

  it('小写地址归一为大写（与旧内联 split+toUpperCase 同口径）', () => {
    expect(topLeftAddressOf('c3')).toBe('C3')
  })

  it('区域串形态取冒号前段左上格（与写入面严格一致）', () => {
    expect(topLeftAddressOf('C11:E14')).toBe('C11')
  })

  it('非法形态 → INTERNAL_ERROR（调用方按安全默认处理）', () => {
    expect(captureSyncError(() => topLeftAddressOf('not-a-range'))).toMatchObject({
      code: 'INTERNAL_ERROR'
    })
  })
})

describe('parseFinalValue：共享 dataType 解析底层（阶段 8 校验器同源口径）', () => {
  it('空值口径：null/undefined/纯空白统一解析为 null（keep_empty 跳过语义）', () => {
    expect(parseFinalValue('string', null)).toEqual({ ok: true, value: null })
    expect(parseFinalValue('number', undefined)).toEqual({ ok: true, value: null })
    expect(parseFinalValue('date', '   ')).toEqual({ ok: true, value: null })
  })

  it('四类 dataType 成功解析：string 原文/number 容忍空白/boolean 大小写不敏感/date ISO 形态', () => {
    expect(parseFinalValue('string', ' 张三 ')).toEqual({ ok: true, value: ' 张三 ' })
    expect(parseFinalValue('number', ' 42.50 ')).toEqual({ ok: true, value: 42.5 })
    expect(parseFinalValue('boolean', 'TRUE')).toEqual({ ok: true, value: true })
    expect(parseFinalValue('date', '2026-09-01')).toEqual({
      ok: true,
      value: new Date('2026-09-01')
    })
  })

  it('失败口径：number/boolean/date 违反各自判定式，契约外类型返回 unsupported', () => {
    expect(parseFinalValue('number', '三十七元')).toEqual({ ok: false, kind: 'number' })
    expect(parseFinalValue('boolean', 'yes')).toEqual({ ok: false, kind: 'boolean' })
    expect(parseFinalValue('date', '2026/09/01')).toEqual({ ok: false, kind: 'date' })
    // 契约外 dataType（运行期防御路径）：双断言收敛 TS 类型与运行时形态的差异
    const unsupported = 'other' as unknown as FilledFieldDataType
    expect(parseFinalValue(unsupported, 'x')).toEqual({
      ok: false,
      kind: 'unsupported',
      unsupportedType: 'other'
    })
  })
})

describe('writeFilledWorkbook：模块纯度', () => {
  it('源码 import 不含 electron/IPC/服务装配层依赖（零 IPC/service 导入）', () => {
    const sourceDir = import.meta.dirname
    for (const fileName of ['write-filled-workbook.ts', 'output-naming.ts']) {
      const source = readFileSync(join(sourceDir, fileName), 'utf8')
      const importLines = source
        .split('\n')
        .filter((line) => line.trimStart().startsWith('import'))
        .join('\n')
      expect(importLines, `${fileName} 不应依赖 electron`).not.toMatch(/electron/i)
      expect(importLines, `${fileName} 不应依赖 IPC`).not.toMatch(/\bipc\b/i)
      expect(importLines, `${fileName} 不应依赖服务装配层`).not.toMatch(
        /easyfill-service|analysis-mock-engine|apis\//
      )
    }
  })
})
