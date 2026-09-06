import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { formSchemaSchema } from '@shared/contracts/task'
import { buildFormSchema } from './build-form-schema'
import {
  decodeA1Address,
  decodeA1Range,
  readWorkbook,
  type ReadWorkbook,
  type ReadWorkbookSheet
} from './read-workbook'

// build-form-schema 单测【阶段 6 步骤 3】
//
// 主夹具 = 场景1目标表黄金夹具（识别形态全覆盖：11 字段逐项断言、已有值/合并区/
// 必填长度命中、标题合并区进 unrecognizedRegions、产物过 formSchemaSchema.parse）；
// 辅以手写 ReadWorkbook 的启发式分支用例（dataType 推断/竖排配对/内容格）与
// 防御路径（零字段 FORM_SCHEMA_INVALID、损坏字节 FILE_UNREADABLE）。

const fixturePath = join(import.meta.dirname, 'fixtures', 'scenario1-target.xlsx')
const fixtureBuffer = readFileSync(fixturePath)

/** 捕获同步抛出的错误对象（createEasyFillError 产出纯对象，非 Error 实例）。 */
const captureSyncError = (fn: () => unknown): unknown => {
  try {
    fn()
  } catch (error) {
    return error
  }
  return undefined
}

const GOLDEN_TASK_ID = 'task-scenario1'
const GOLDEN_WORKBOOK_NAME = '个人信息与竞赛成果汇总表.xlsx'

let goldenSchema: ReturnType<typeof buildFormSchema>

beforeAll(async () => {
  const workbook = await readWorkbook(fixtureBuffer, GOLDEN_WORKBOOK_NAME)
  goldenSchema = buildFormSchema(GOLDEN_TASK_ID, workbook)
})

/** Form Schema 契约字段形状（由构建函数返回类型推导）。 */
type GoldenField = ReturnType<typeof buildFormSchema>['fields'][number]

/** 按字段 id 取字段（缺失时失败并给出可读信息）。 */
const fieldOf = (id: string): GoldenField => {
  const field = goldenSchema.fields.find((item) => item.id === id)
  expect(field, `缺少字段 ${id}`).toBeDefined()
  return field!
}

describe('buildFormSchema：黄金夹具字段清单（11 个字段逐项断言）', () => {
  it('识别出恰好 11 个字段，id/label/sheet/targetRange/required/maxLength/existingValue/generative 全量命中', () => {
    expect(goldenSchema.fields).toHaveLength(11)
    // 字段事实来源：testdata/scenario1/MANIFEST.md 第⑥节（行号为识别断言锚点）
    expect(goldenSchema.fields).toEqual([
      {
        id: 'field-申请表-B3',
        label: '姓名*',
        sheet: '申请表',
        targetRange: 'C3',
        dataType: 'string',
        required: true,
        generative: false
      },
      {
        id: 'field-申请表-B4',
        label: '证件号码*（18位）',
        sheet: '申请表',
        targetRange: 'C4',
        dataType: 'string',
        required: true,
        maxLength: 18,
        generative: false
      },
      {
        id: 'field-申请表-B5',
        label: '就读院校*',
        sheet: '申请表',
        targetRange: 'C5',
        dataType: 'string',
        required: true,
        generative: false
      },
      {
        id: 'field-申请表-B6',
        label: '证件类型',
        sheet: '申请表',
        targetRange: 'C6',
        dataType: 'string',
        required: false,
        existingValue: '居民身份证',
        generative: false
      },
      {
        id: 'field-申请表-B7',
        label: '专业*',
        sheet: '申请表',
        targetRange: 'C7',
        dataType: 'string',
        required: true,
        generative: false
      },
      {
        id: 'field-申请表-B8',
        label: '学历层次*',
        sheet: '申请表',
        targetRange: 'C8',
        dataType: 'string',
        required: true,
        generative: false
      },
      {
        id: 'field-申请表-B9',
        label: '学制',
        sheet: '申请表',
        targetRange: 'C9',
        dataType: 'string',
        required: false,
        generative: false
      },
      {
        id: 'field-申请表-B10',
        label: '联系电话（≤11位）',
        sheet: '申请表',
        targetRange: 'C10',
        dataType: 'string',
        required: false,
        maxLength: 11,
        generative: false
      },
      {
        id: 'field-申请表-B11',
        label: '竞赛获奖情况',
        sheet: '申请表',
        targetRange: 'C11',
        dataType: 'string',
        required: false,
        generative: true
      },
      {
        id: 'field-申请表-B15',
        label: '持有证书',
        sheet: '申请表',
        targetRange: 'C15',
        dataType: 'string',
        required: false,
        generative: false
      },
      {
        id: 'field-申请表-B16',
        label: '个人简介（≤300字）',
        sheet: '申请表',
        targetRange: 'C16',
        dataType: 'string',
        required: false,
        maxLength: 300,
        generative: true
      }
    ])
  })

  it('裁决锚点抽查：已有值快照、必填+长度、generative 长文本位', () => {
    // FRM-005 已有值路径：证件类型 C6 预填「居民身份证」
    expect(fieldOf('field-申请表-B6').existingValue).toBe('居民身份证')
    // 必填星标 + 长度提示：证件号码 required=true 且 maxLength=18
    expect(fieldOf('field-申请表-B4').required).toBe(true)
    expect(fieldOf('field-申请表-B4').maxLength).toBe(18)
    // 跨行合并区 C16:E19 → generative=true 且 maxLength=300（个人简介）
    expect(fieldOf('field-申请表-B16').generative).toBe(true)
    expect(fieldOf('field-申请表-B16').maxLength).toBe(300)
    // 竞赛获奖情况为 C11:E14 合并空区 → generative=true
    expect(fieldOf('field-申请表-B11').generative).toBe(true)
    // fieldId 确定性形态
    expect(fieldOf('field-申请表-B3').id).toBe('field-申请表-B3')
  })
})

describe('buildFormSchema：黄金夹具不可识别区域与契约通过性', () => {
  it('标题合并区 B1:F1 如实进 unrecognizedRegions，且仅此一项', () => {
    expect(goldenSchema.unrecognizedRegions).toEqual([
      { sheet: '申请表', range: 'B1:F1', reason: '标题合并区，无可识别待填位' }
    ])
  })

  it('构建产物通过 formSchemaSchema.parse（冻结契约对齐）', () => {
    expect(() => formSchemaSchema.parse(goldenSchema)).not.toThrow()
    expect(goldenSchema.taskId).toBe(GOLDEN_TASK_ID)
    expect(goldenSchema.workbookName).toBe(GOLDEN_WORKBOOK_NAME)
  })
})

/** 手写 Sheet 输入（分支用例不依赖 exceljs，直接构造纯数据）。 */
interface CellInput {
  address: string
  value: string
  isFormula?: boolean
}

const sheetOf = (name: string, cells: CellInput[], merges: string[] = []): ReadWorkbookSheet => {
  const regions = merges.map(decodeA1Range)
  const isMergedAt = (address: string): boolean => {
    const { row, column } = decodeA1Address(address)
    return regions.some(
      (region) =>
        row >= region.startRow &&
        row <= region.endRow &&
        column >= region.startColumn &&
        column <= region.endColumn
    )
  }
  return {
    name,
    rowCount: 20,
    columnCount: 8,
    merges,
    cells: cells.map((cell) => ({
      address: cell.address,
      value: cell.value,
      isFormula: cell.isFormula ?? false,
      isMerged: isMergedAt(cell.address)
    }))
  }
}

const workbookOf = (sheets: ReadWorkbookSheet[]): ReadWorkbook => ({
  workbookName: '分支工作簿.xlsx',
  sheets
})

describe('buildFormSchema：启发式分支（手写 ReadWorkbook）', () => {
  it('dataType 按已有值推断：number/date/boolean/string，已有值进 existingValue', () => {
    const schema = buildFormSchema(
      'task-types',
      workbookOf([
        sheetOf('类型表', [
          { address: 'B2', value: '数量' },
          { address: 'C2', value: '3.14' },
          { address: 'B3', value: '生效日期' },
          { address: 'C3', value: '2026-01-02' },
          { address: 'B4', value: '是否在校' },
          { address: 'C4', value: 'true' },
          { address: 'B5', value: '备注说明' },
          { address: 'C5', value: '纯文本值' }
        ])
      ])
    )
    expect(schema.fields.map((field) => [field.id, field.dataType, field.existingValue])).toEqual([
      ['field-类型表-B2', 'number', '3.14'],
      ['field-类型表-B3', 'date', '2026-01-02'],
      ['field-类型表-B4', 'boolean', 'true'],
      ['field-类型表-B5', 'string', '纯文本值']
    ])
  })

  it('必填关键词与「不超过N字」长度形态', () => {
    const schema = buildFormSchema(
      'task-hints',
      workbookOf([
        sheetOf('提示表', [
          { address: 'B2', value: '紧急联系方式（必填）' },
          { address: 'B3', value: '补充说明（不超过300字）' }
        ])
      ])
    )
    expect(schema.fields[0]).toMatchObject({ required: true })
    expect(schema.fields[0]?.maxLength).toBeUndefined()
    expect(schema.fields[1]).toMatchObject({ required: false, maxLength: 300 })
  })

  it('右方为合并从格时尝试正下方空位配对（竖排布局）', () => {
    // C1:D2 为含文本的多行合并区：B2 的右方 C2 是从格不可配对 → 正下方 B3 空位配对
    const schema = buildFormSchema(
      'task-vertical',
      workbookOf([
        sheetOf(
          '竖排表',
          [
            { address: 'C1', value: '说明横幅' },
            { address: 'B2', value: '备注' }
          ],
          ['C1:D2']
        )
      ])
    )
    expect(schema.fields).toEqual([
      {
        id: 'field-竖排表-B2',
        label: '备注',
        sheet: '竖排表',
        targetRange: 'B3',
        dataType: 'string',
        required: false,
        generative: false
      }
    ])
  })

  it('记录表抑制【用户实测反馈 2026-09-06】：整数序号行 ≥2 行判定为数据表，带内字段转单条 unrecognizedRegion', () => {
    // 附件2 汇总表形态：行 3 为表头（序号/竞赛项目），行 4/5 为数据行（序号列是
    // 纯整数，数据值占据标签位、已填答案占据待填位）——按表单识别全是垃圾字段。
    const schema = buildFormSchema(
      'task-records',
      workbookOf([
        sheetOf('信息表', [
          { address: 'B2', value: '姓名' },
          { address: 'C2', value: '' }
        ]),
        sheetOf('汇总表', [
          { address: 'A3', value: '序号' },
          { address: 'C3', value: '竞赛项目' },
          { address: 'A4', value: '1' },
          { address: 'C4', value: '网站技术' },
          { address: 'D4', value: '110101199001011234' },
          { address: 'A5', value: '2' },
          { address: 'C5', value: '云计算' }
        ])
      ])
    )
    // 汇总表全部草案被抑制（含表头行），信息表正常字段不受影响
    expect(schema.fields.map((field) => field.id)).toEqual(['field-信息表-B2'])
    expect(schema.unrecognizedRegions).toEqual([
      {
        sheet: '汇总表',
        range: 'A3:D5',
        reason: '数据记录表（多行同构记录），无法映射为单值填写字段'
      }
    ])
  })

  it('单个整数标签不足以判定记录表（保守口径），照常产出字段', () => {
    const schema = buildFormSchema(
      'task-single-number',
      workbookOf([
        sheetOf('清单', [
          { address: 'B2', value: '1' },
          { address: 'C2', value: '第一项' },
          { address: 'B3', value: '备注' }
        ])
      ])
    )
    expect(schema.fields.map((field) => field.id)).toEqual(['field-清单-B2', 'field-清单-B3'])
    expect(schema.unrecognizedRegions).toEqual([])
  })

  it('单行横向大合并区（跨度 ≥3 列）含文本时进 unrecognizedRegions', () => {
    const schema = buildFormSchema(
      'task-title',
      workbookOf([
        sheetOf(
          '标题表',
          [
            { address: 'B1', value: '大标题' },
            { address: 'B3', value: '姓名' }
          ],
          ['B1:D1']
        )
      ])
    )
    expect(schema.unrecognizedRegions).toEqual([
      { sheet: '标题表', range: 'B1:D1', reason: '标题合并区，无可识别待填位' }
    ])
    expect(schema.fields).toHaveLength(1)
  })
})

describe('buildFormSchema：防御路径', () => {
  it('零字段识别（内容格/空表）→ FORM_SCHEMA_INVALID，提示更换目标表', () => {
    // 右方与正下方均为公式格：标签不构成字段；公式格自身也不是标签 → 零字段
    const contentOnly = workbookOf([
      sheetOf('内容表', [
        { address: 'B2', value: '标签' },
        { address: 'C2', value: '=SUM(A1)', isFormula: true },
        { address: 'B3', value: '=NOW()', isFormula: true }
      ])
    ])
    expect(captureSyncError(() => buildFormSchema('task-empty', contentOnly))).toMatchObject({
      code: 'FORM_SCHEMA_INVALID',
      message: '未能在目标表中识别出任何可填写字段，请更换目标表',
      retryable: false
    })
    // 真正的空表（无任何单元格）同口径拒绝
    expect(
      captureSyncError(() => buildFormSchema('task-empty', workbookOf([sheetOf('空表', [])])))
    ).toMatchObject({ code: 'FORM_SCHEMA_INVALID' })
  })

  it('损坏字节在读取层即被拒绝（FILE_UNREADABLE 先于构建，不产出 Schema）', async () => {
    // 端到端防御：非 zip 字节在 readWorkbook 归一拒绝，buildFormSchema 不可达
    await expect(readWorkbook(Buffer.from('not a zip'), '坏文件.xlsx')).rejects.toMatchObject({
      code: 'FILE_UNREADABLE'
    })
    // zip 魔数合法但字节截断：同样文件级拒绝，不猜测、不降级
    await expect(readWorkbook(fixtureBuffer.subarray(0, 100), '截断.xlsx')).rejects.toMatchObject({
      code: 'FILE_UNREADABLE'
    })
  })

  it('空 taskId 为入参错误（taskId 直接进入冻结契约）', () => {
    const workbook = workbookOf([sheetOf('S1', [{ address: 'B2', value: '姓名' }])])
    expect(captureSyncError(() => buildFormSchema('', workbook))).toMatchObject({
      code: 'INVALID_INPUT'
    })
  })
})
