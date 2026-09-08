import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ExcelJS from 'exceljs'
import { describe, expect, it } from 'vitest'
import type { FieldDecision } from '@shared/contracts/task'
import { validateFill, validateWriteConsistency, type FormField } from './validate-fill'
import type { FilledFieldWrite } from '../excel-writer/write-filled-workbook'
import { writeFilledWorkbook } from '../excel-writer/write-filled-workbook'

// 确定性校验器单测矩阵【阶段 8 步骤 2】
//
// 覆盖口径：
// - 五类规则各 ≥3 例（正/反/边界）+ severity 断言 + 混合场景精确清单；
// - 端到端夹具：同一组 fields+decisions 一次覆盖五类检出（步骤 9 验收复用口径，
//   与计划步骤 3 的 mock validation_failure 场景数据形态一致：必填空 + 非法电话
//   + 超长值 + 时间倒挂，write_consistency 由篡改输出产物注入）；
// - write_consistency：篡改检出 / 工作表缺失 / keep_empty 跳过 / 读回失败如实上抛；
// - 模块纯度断言（零 IPC/服务装配/文件系统写路径）。
//
// 数据全部为合成值（不含真实个人信息）；文案断言不含字段值（敏感值不进报告）。

// exceljs 类型声明自带模块内 Buffer 接口，与 Node Buffer 泛型不兼容；受控收窄（同法）。
type XlsxLoadInput = Parameters<ExcelJS.Xlsx['load']>[0]

/** 构造 FormField（覆盖默认值，位置统一 申请表!C 列）。 */
const makeField = (overrides: Partial<FormField> & Pick<FormField, 'id' | 'label'>): FormField => ({
  sheet: '申请表',
  targetRange: 'C2',
  dataType: 'string',
  required: false,
  generative: false,
  ...overrides
})

/** 构造 FieldDecision（Confirmed + 带来源候选，满足契约 superRefine 的数据卫生）。 */
const makeDecision = (field: FormField, finalValue?: string): FieldDecision => ({
  fieldId: field.id,
  label: field.label,
  required: field.required,
  status: 'Confirmed',
  candidates: [
    { value: finalValue ?? '', sources: [{ sourceId: 'src-1', fileName: '来源材料.pdf' }] }
  ],
  finalValue,
  userModified: false,
  requiresReview: false
})

/** issue 摘要（type:severity:fieldId），用于精确清单断言。 */
const summaryOf = (
  issues: readonly { type: string; severity: string; fieldId?: string }[]
): string[] => issues.map((issue) => `${issue.type}:${issue.severity}:${issue.fieldId ?? '-'}`)

/** 捕获异步抛出的错误对象（读回失败如实上抛断言用）。 */
const captureAsyncError = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  return undefined
}

describe('validateFill：required（必填空 → error）', () => {
  it('必填且终值为空串 → 1 条 required error，文案含字段标签与位置', () => {
    const field = makeField({ id: 'f-name', label: '姓名', required: true, targetRange: 'C3' })
    const issues = validateFill({ fields: [field], decisions: [makeDecision(field, '')] })
    expect(summaryOf(issues)).toEqual(['required:error:f-name'])
    expect(issues[0]!.message).toContain('姓名')
    expect(issues[0]!.message).toContain('申请表!C3')
  })

  it('边界：终值缺省（undefined）与纯空白串同为必填空', () => {
    const field = makeField({ id: 'f-a', label: '证件号', required: true })
    expect(summaryOf(validateFill({ fields: [field], decisions: [makeDecision(field)] }))).toEqual([
      'required:error:f-a'
    ])
    expect(
      summaryOf(validateFill({ fields: [field], decisions: [makeDecision(field, '   ')] }))
    ).toEqual(['required:error:f-a'])
  })

  it('反向：选填为空与必填有值均不产出 required', () => {
    const optional = makeField({ id: 'f-opt', label: '备注' })
    const filled = makeField({ id: 'f-filled', label: '姓名', required: true })
    const issues = validateFill({
      fields: [optional, filled],
      decisions: [makeDecision(optional, ''), makeDecision(filled, '张三')]
    })
    expect(issues).toHaveLength(0)
  })

  it('decision 无对应 formField 时仍按决策自带 required 报告（不虚构位置）', () => {
    const orphan = {
      ...makeDecision(makeField({ id: 'f-x', label: '手机号', required: true }), '')
    }
    const issues = validateFill({ fields: [], decisions: [orphan] })
    expect(summaryOf(issues)).toEqual(['required:error:f-x'])
    expect(issues[0]!.message).toContain('手机号')
    expect(issues[0]!.message).not.toContain('（')
  })
})

describe('validateFill：format（dataType 违反 → error，与 convertFinalValue 同源）', () => {
  it('number 不可解析 / date 非 ISO / boolean 非 true-false → format error', () => {
    const numberField = makeField({ id: 'f-amount', label: '金额（元）', dataType: 'number' })
    const dateField = makeField({ id: 'f-date', label: '入学日期', dataType: 'date' })
    const booleanField = makeField({ id: 'f-flag', label: '是否在校', dataType: 'boolean' })
    const issues = validateFill({
      fields: [numberField, dateField, booleanField],
      decisions: [
        makeDecision(numberField, '三十七元'),
        makeDecision(dateField, '2026/09/01'),
        makeDecision(booleanField, 'yes')
      ]
    })
    expect(summaryOf(issues)).toEqual([
      'format:error:f-amount',
      'format:error:f-date',
      'format:error:f-flag'
    ])
    expect(issues[0]!.message).toContain('数字')
    expect(issues[1]!.message).toContain('YYYY-MM-DD')
  })

  it('边界（与写入器口径一致）：number 容忍首尾空白、date 接受含时间部分的 ISO、string 任意文本', () => {
    const numberField = makeField({ id: 'f-n', label: '金额', dataType: 'number' })
    const dateField = makeField({ id: 'f-d', label: '日期', dataType: 'date' })
    const stringField = makeField({ id: 'f-s', label: '备注' })
    const issues = validateFill({
      fields: [numberField, dateField, stringField],
      decisions: [
        makeDecision(numberField, ' 42.50 '),
        makeDecision(dateField, '2026-09-01T08:00:00Z'),
        makeDecision(stringField, '任意自由文本 123')
      ]
    })
    expect(issues).toHaveLength(0)
  })

  it('空终值不做 dataType 校验（required 规则单独管辖空值）', () => {
    const field = makeField({ id: 'f-n', label: '金额', dataType: 'number', required: false })
    expect(validateFill({ fields: [field], decisions: [makeDecision(field, '')] })).toHaveLength(0)
  })

  it('boolean 大小写不敏感（TRUE 通过），与写入器同口径', () => {
    const field = makeField({ id: 'f-b', label: '是否在校', dataType: 'boolean' })
    expect(
      validateFill({ fields: [field], decisions: [makeDecision(field, 'TRUE')] })
    ).toHaveLength(0)
  })
})

describe('validateFill：format（电话/邮箱标签启发式 → warning）', () => {
  it('"联系电话"标签 + 非电话值 → format warning，文案含标签与位置', () => {
    const field = makeField({ id: 'f-phone', label: '联系电话', targetRange: 'C10' })
    const issues = validateFill({ fields: [field], decisions: [makeDecision(field, '12345')] })
    expect(summaryOf(issues)).toEqual(['format:warning:f-phone'])
    expect(issues[0]!.message).toContain('联系电话')
    expect(issues[0]!.message).toContain('电话格式')
    expect(issues[0]!.message).toContain('申请表!C10')
  })

  it('合法手机号 / 座机形态不报', () => {
    const field = makeField({ id: 'f-phone', label: '手机号码' })
    const issues = validateFill({
      fields: [field],
      decisions: [makeDecision(field, '13812345678')]
    })
    expect(issues).toHaveLength(0)
  })

  it('"电子邮箱"标签 + 非邮箱值 → format warning', () => {
    const field = makeField({ id: 'f-email', label: '电子邮箱' })
    const issues = validateFill({
      fields: [field],
      decisions: [makeDecision(field, 'not-an-email')]
    })
    expect(summaryOf(issues)).toEqual(['format:warning:f-email'])
    expect(issues[0]!.message).toContain('邮箱格式')
  })

  it('合法邮箱 / 英文 E-mail 标签命中关键词后合法值不报', () => {
    const cn = makeField({ id: 'f-e1', label: '电子邮箱' })
    const en = makeField({ id: 'f-e2', label: 'E-mail 地址' })
    const issues = validateFill({
      fields: [cn, en],
      decisions: [makeDecision(cn, 'zhangsan@example.com'), makeDecision(en, 'a@b.co')]
    })
    expect(issues).toHaveLength(0)
  })

  it('反向：无关键词标签（"姓名"）对任意值不启用启发式', () => {
    const field = makeField({ id: 'f-name', label: '姓名' })
    expect(
      validateFill({ fields: [field], decisions: [makeDecision(field, '12345')] })
    ).toHaveLength(0)
  })
})

describe('validateFill：length（maxLength 超限 → error）', () => {
  it('maxLength 5 + 6 字 → length error，文案含实际上限', () => {
    const field = makeField({ id: 'f-remark', label: '备注', maxLength: 5 })
    const issues = validateFill({
      fields: [field],
      decisions: [makeDecision(field, '六个字符的值')]
    })
    expect(summaryOf(issues)).toEqual(['length:error:f-remark'])
    expect(issues[0]!.message).toContain('5')
  })

  it('边界：恰等于上限不报；无 maxLength 声明不报', () => {
    const limited = makeField({ id: 'f-a', label: '备注', maxLength: 5 })
    const unlimited = makeField({ id: 'f-b', label: '说明' })
    const issues = validateFill({
      fields: [limited, unlimited],
      decisions: [makeDecision(limited, '恰好五字'), makeDecision(unlimited, '很长的说明文本')]
    })
    expect(issues).toHaveLength(0)
  })

  it('长度按 Unicode 码点计数：3 个表情符号对 maxLength 2 超限', () => {
    const field = makeField({ id: 'f-emoji', label: '个性签名', maxLength: 2 })
    const issues = validateFill({ fields: [field], decisions: [makeDecision(field, '😀😀😀')] })
    expect(summaryOf(issues)).toEqual(['length:error:f-emoji'])
  })
})

describe('validateFill：logic（开始/结束时间倒挂 → warning）', () => {
  const startField = makeField({ id: 'f-start', label: '开始日期', dataType: 'date' })
  const endField = makeField({ id: 'f-end', label: '结束日期', dataType: 'date' })

  it('开始晚于结束 → logic warning，关联 fieldId 为开始字段', () => {
    const issues = validateFill({
      fields: [startField, endField],
      decisions: [makeDecision(startField, '2030-01-01'), makeDecision(endField, '2029-12-31')]
    })
    expect(summaryOf(issues)).toEqual(['logic:warning:f-start'])
    expect(issues[0]!.message).toContain('开始日期')
    expect(issues[0]!.message).toContain('结束日期')
  })

  it('反向：开始早于结束、两侧相等（严格大于才报）均不报', () => {
    const ordered = validateFill({
      fields: [startField, endField],
      decisions: [makeDecision(startField, '2029-01-01'), makeDecision(endField, '2030-01-01')]
    })
    const equal = validateFill({
      fields: [startField, endField],
      decisions: [makeDecision(startField, '2030-01-01'), makeDecision(endField, '2030-01-01')]
    })
    expect(ordered).toHaveLength(0)
    expect(equal).toHaveLength(0)
  })

  it('边界："截止时间"不含结束侧关键词不配对；一侧为空不比较', () => {
    const start = makeField({ id: 'f-s', label: '开始时间', dataType: 'date' })
    const deadline = makeField({ id: 'f-dl', label: '截止时间', dataType: 'date' })
    expect(
      validateFill({
        fields: [start, deadline],
        decisions: [makeDecision(start, '2030-01-01'), makeDecision(deadline, '2029-01-01')]
      })
    ).toHaveLength(0)
    expect(
      validateFill({
        fields: [startField, endField],
        decisions: [makeDecision(startField, '2030-01-01'), makeDecision(endField, '')]
      })
    ).toHaveLength(0)
  })

  it('值非 ISO 形态时 logic 不重复报（该形态已由 format 规则报告）', () => {
    const issues = validateFill({
      fields: [startField, endField],
      decisions: [makeDecision(startField, '2030/01/01'), makeDecision(endField, '2029-12-31')]
    })
    expect(summaryOf(issues)).toEqual(['format:error:f-start'])
  })
})

describe('validateFill：混合场景（精确清单与输出顺序）', () => {
  it('多字段多问题一次核验：清单精确、顺序确定（决策序 + 单字段内 required→format→length）', () => {
    const name = makeField({ id: 'f-name', label: '姓名', required: true, targetRange: 'C2' })
    const phone = makeField({ id: 'f-phone', label: '联系电话', targetRange: 'C3' })
    const remark = makeField({ id: 'f-remark', label: '备注', maxLength: 5, targetRange: 'C4' })
    const start = makeField({
      id: 'f-start',
      label: '开始日期',
      dataType: 'date',
      targetRange: 'C5'
    })
    const end = makeField({ id: 'f-end', label: '结束日期', dataType: 'date', targetRange: 'C6' })
    const clean = makeField({ id: 'f-no', label: '学号', dataType: 'number', targetRange: 'C7' })

    const issues = validateFill({
      fields: [name, phone, remark, start, end, clean],
      decisions: [
        makeDecision(name, ''),
        makeDecision(phone, '12345'),
        makeDecision(remark, '超过五个字的备注'),
        makeDecision(start, '2030-01-01'),
        makeDecision(end, '2029-12-31'),
        makeDecision(clean, '42')
      ]
    })
    expect(summaryOf(issues)).toEqual([
      'required:error:f-name',
      'format:warning:f-phone',
      'length:error:f-remark',
      'logic:warning:f-start'
    ])
    // 同一输入重复执行结果一致（确定性）
    expect(
      summaryOf(
        validateFill({
          fields: [name, phone, remark, start, end, clean],
          decisions: [
            makeDecision(name, ''),
            makeDecision(phone, '12345'),
            makeDecision(remark, '超过五个字的备注'),
            makeDecision(start, '2030-01-01'),
            makeDecision(end, '2029-12-31'),
            makeDecision(clean, '42')
          ]
        })
      )
    ).toEqual(summaryOf(issues))
  })
})

// ===== 端到端夹具：一条数据同时覆盖五类检出（步骤 9 验收复用口径）=====
//
// 数据形态与计划步骤 3 的 mock validation_failure 场景一致：必填空（required）、
// 非法联系电话（format warning）、超长值（length）、时间倒挂（logic）；写入一致
// 性（write_consistency）通过"写入成功产物被篡改一个目标格"注入。全部终值均为
// 写入器可写形态——真实链路中值级不可转换会使写入整次失败（两阶段时序），轮不到
// 校验器执行，故 dataType 违反的 format error 形态由上方规则矩阵用例单独锁定。

/** 五类夹具的字段清单（位置 申请表 C2..C8）。 */
const fixtureFields: FormField[] = [
  makeField({ id: 'f-name', label: '姓名', required: true, targetRange: 'C2' }),
  makeField({ id: 'f-phone', label: '联系电话', targetRange: 'C3' }),
  makeField({ id: 'f-remark', label: '备注', maxLength: 10, targetRange: 'C4' }),
  makeField({ id: 'f-start', label: '开始日期', dataType: 'date', targetRange: 'C5' }),
  makeField({ id: 'f-end', label: '结束日期', dataType: 'date', targetRange: 'C6' }),
  makeField({ id: 'f-student-no', label: '学号', dataType: 'number', targetRange: 'C7' }),
  makeField({ id: 'f-email', label: '电子邮箱', targetRange: 'C8' })
]

/** 五类夹具的决策终值（对应字段序：空 / 非法电话 / 超长 / 倒挂对 / 干净值）。 */
const fixtureDecisions: FieldDecision[] = [
  makeDecision(fixtureFields[0]!, ''),
  makeDecision(fixtureFields[1]!, '12345'),
  makeDecision(fixtureFields[2]!, '这是一段超过十字上限的备注内容'),
  makeDecision(fixtureFields[3]!, '2030-01-01'),
  makeDecision(fixtureFields[4]!, '2029-12-31'),
  makeDecision(fixtureFields[5]!, '42'),
  makeDecision(fixtureFields[6]!, 'zhangsan@example.com')
]

/** 五类夹具的写入白名单（与写入器同形；空值字段由写入器跳过）。 */
const fixtureWrites: FilledFieldWrite[] = fixtureFields.map((field, index) => ({
  fieldId: field.id,
  label: field.label,
  sheet: field.sheet,
  targetRange: field.targetRange,
  dataType: field.dataType,
  finalValue: fixtureDecisions[index]!.finalValue ?? ''
}))

/** 构造带标签与既有值的目标工作簿（保证写入位置在 Sheet 实际范围内）。 */
async function buildFixtureOriginal(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('申请表')
  fixtureFields.forEach((field, index) => {
    sheet.getCell(`B${index + 2}`).value = field.label
    // 目标格预置旧值：覆盖写语义 + 保证 C 列进入 Sheet 使用范围
    sheet.getCell(field.targetRange).value = '旧值'
  })
  return Buffer.from(new Uint8Array(await workbook.xlsx.writeBuffer()))
}

describe('端到端夹具：五类错误齐备（步骤 9 验收复用口径）', () => {
  it('值规则四类一次检出：required error + format warning + length error + logic warning', () => {
    const issues = validateFill({ fields: fixtureFields, decisions: fixtureDecisions })
    expect(summaryOf(issues)).toEqual([
      'required:error:f-name',
      'format:warning:f-phone',
      'length:error:f-remark',
      'logic:warning:f-start'
    ])
  })

  it('write_consistency：正常写入产物零误报，篡改学号格后检出唯一 error', async () => {
    const original = await buildFixtureOriginal()
    const output = await writeFilledWorkbook({ originalBuffer: original, fields: fixtureWrites })

    // 正常产物：白名单全部目标格与终值语义等价，零 issue（含姓名空值跳过）
    expect(await validateWriteConsistency({ outputBuffer: output, fields: fixtureWrites })).toEqual(
      []
    )

    // 篡改学号目标格（C7: 42 → 43）后读回核对，检出唯一 write_consistency error
    const tampered = new ExcelJS.Workbook()
    await tampered.xlsx.load(output as unknown as XlsxLoadInput)
    tampered.getWorksheet('申请表')!.getCell('C7').value = 43
    const tamperedBuffer = Buffer.from(new Uint8Array(await tampered.xlsx.writeBuffer()))

    const issues = await validateWriteConsistency({
      outputBuffer: tamperedBuffer,
      fields: fixtureWrites
    })
    expect(summaryOf(issues)).toEqual(['write_consistency:error:f-student-no'])
    expect(issues[0]!.message).toContain('学号')
    expect(issues[0]!.message).toContain('申请表!C7')
  })

  it('五类类型齐备断言：值规则四类 + write_consistency 合并覆盖全部五个契约类型', async () => {
    const valueIssues = validateFill({ fields: fixtureFields, decisions: fixtureDecisions })

    const original = await buildFixtureOriginal()
    const output = await writeFilledWorkbook({ originalBuffer: original, fields: fixtureWrites })
    const tampered = new ExcelJS.Workbook()
    await tampered.xlsx.load(output as unknown as XlsxLoadInput)
    tampered.getWorksheet('申请表')!.getCell('C3').value = '被篡改的电话值'
    const tamperedBuffer = Buffer.from(new Uint8Array(await tampered.xlsx.writeBuffer()))
    const writeIssues = await validateWriteConsistency({
      outputBuffer: tamperedBuffer,
      fields: fixtureWrites
    })

    // 五个契约类型（required/format/length/logic/write_consistency）全部出现
    const types = new Set([...valueIssues, ...writeIssues].map((issue) => issue.type))
    expect(types).toEqual(new Set(['required', 'format', 'length', 'logic', 'write_consistency']))
    // severity 矩阵：error 见于确定性规则，warning 见于启发式规则
    expect(valueIssues.find((issue) => issue.type === 'required')!.severity).toBe('error')
    expect(valueIssues.find((issue) => issue.type === 'format')!.severity).toBe('warning')
    expect(valueIssues.find((issue) => issue.type === 'length')!.severity).toBe('error')
    expect(valueIssues.find((issue) => issue.type === 'logic')!.severity).toBe('warning')
    expect(writeIssues.every((issue) => issue.severity === 'error')).toBe(true)
  })
})

describe('validateWriteConsistency：防御与边界', () => {
  it('工作表缺失 → write_consistency error（不静默降级）', async () => {
    const workbook = new ExcelJS.Workbook()
    workbook.addWorksheet('其他表')
    const buffer = Buffer.from(new Uint8Array(await workbook.xlsx.writeBuffer()))
    const issues = await validateWriteConsistency({
      outputBuffer: buffer,
      fields: [
        {
          fieldId: 'f-x',
          label: '姓名',
          sheet: '不存在的表',
          targetRange: 'C2',
          dataType: 'string',
          finalValue: '张三'
        }
      ]
    })
    expect(summaryOf(issues)).toEqual(['write_consistency:error:f-x'])
    expect(issues[0]!.message).toContain('不存在的表')
  })

  it('keep_empty 字段跳过核对（写入器未触碰目标格，无核对面）', async () => {
    const workbook = new ExcelJS.Workbook()
    workbook.addWorksheet('申请表').getCell('C2').value = '既有残留值'
    const buffer = Buffer.from(new Uint8Array(await workbook.xlsx.writeBuffer()))
    const issues = await validateWriteConsistency({
      outputBuffer: buffer,
      fields: [
        {
          fieldId: 'f-empty',
          label: '备注',
          sheet: '申请表',
          targetRange: 'C2',
          dataType: 'string',
          finalValue: ''
        }
      ]
    })
    expect(issues).toEqual([])
  })

  it('读回失败（损坏字节）如实上抛，由调用方映射 FILE_UNREADABLE', async () => {
    const error = await captureAsyncError(
      validateWriteConsistency({
        outputBuffer: Buffer.from('not a zip'),
        fields: [
          {
            fieldId: 'f-x',
            label: '姓名',
            sheet: '申请表',
            targetRange: 'C2',
            dataType: 'string',
            finalValue: '张三'
          }
        ]
      })
    )
    expect(error).toBeDefined()
  })
})

describe('fill-validator：模块纯度', () => {
  it('validate-fill 与 field-semantics 的 import 不含 electron/IPC/服务装配/文件系统依赖', () => {
    const sourceDir = import.meta.dirname
    for (const fileName of ['validate-fill.ts', 'field-semantics.ts']) {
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
      expect(importLines, `${fileName} 不应依赖文件系统`).not.toMatch(/node:fs|\bfs\b/)
    }
  })
})
