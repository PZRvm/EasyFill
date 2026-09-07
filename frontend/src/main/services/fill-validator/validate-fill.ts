import ExcelJS from 'exceljs'
import type { FieldDecision } from '@shared/contracts/task'
import type { ValidationIssue } from '@shared/contracts/report'
import { ISO_DATE_PATTERN, type FormSchema } from '../form-schema/build-form-schema'
import { compareCellValue } from '../excel-writer/compare-cell-value'
import {
  parseFinalValue,
  topLeftAddressOf,
  type FilledFieldWrite
} from '../excel-writer/write-filled-workbook'
import {
  isValidEmailValue,
  isValidPhoneValue,
  looksLikeEmailLabel,
  looksLikePhoneLabel,
  pairDateRangeFields
} from './field-semantics'

// 确定性校验器【阶段 8 步骤 2，frontend-structure.md §5.1 登记口径】
//
// 职责：对人工审核冻结后的字段终值执行五类确定性规则，产出 ValidationIssue[]
// （契约见 shared/contracts/report.ts）。两个入口：
// - validateFill：值规则四类（required/format/length/logic），纯同步函数，
//   输入 Form Schema 字段与决策清单，不触碰任何文件；
// - validateWriteConsistency：写入一致性（write_consistency），读回输出产物字节，
//   对白名单目标格与审核终值做值语义等价核对。
//
// severity 矩阵（计划契约核对第 2 条冻结）：
// - error：required（必填空）、format 的 dataType 违反、length 超限、
//   write_consistency 不等价——确定性规则，如实阻断性地进报告；
// - warning：format 的标签启发式（电话/邮箱）、logic 时间倒挂——启发式规则
//   恒 warning 且不阻断完成，漏判/误判不构成缺陷口径。
//
// 同源口径：dataType 解析复用 excel-writer 的 parseFinalValue（写入器与校验器
// 引用同一实现）；值等价复用 compare-cell-value（与幂等复用判定同一语义）。
//
// 模块纯度：零 IPC、零服务装配、零文件系统访问（write_consistency 只消费调用方
// 传入的输出字节，不做任何写路径）；文案不含字段值（敏感值不进报告）。

/** 值规则校验输入：Form Schema 字段（dataType/位置/长度上限来源）+ 决策终值。 */
export interface ValidateFillInput {
  fields: FormField[]
  decisions: FieldDecision[]
}

/**
 * 契约 FormField DTO（fields 元素类型）：契约文件未单独导出该元素类型，
 * 与 build-form-schema 同法由 FormSchema 推导（只读消费，不反向耦合契约层）。
 */
export type FormField = FormSchema['fields'][number]

/** write_consistency 校验输入：输出产物字节 + 白名单字段终值清单（与写入器同形）。 */
export interface ValidateWriteConsistencyInput {
  outputBuffer: Buffer
  fields: FilledFieldWrite[]
}

/** 终值是否为空（null/undefined/纯空白 = keep_empty 语义，与写入器空值口径一致）。 */
function isEmptyValue(value: string | null | undefined): boolean {
  return value === null || value === undefined || value.trim() === ''
}

/** message 中的位置后缀（formField 缺失时不虚构位置）。 */
function positionSuffix(field: FormField | undefined): string {
  return field ? `（${field.sheet}!${field.targetRange}）` : ''
}

/** 终值长度按 Unicode 码点计数（"N 字/N 位"语义按字符计，代理对不重复计 2）。 */
function charLengthOf(value: string): number {
  return Array.from(value).length
}

/**
 * 值规则校验（required/format/length/logic 四类）：
 * 按决策清单逐条核对，字段信息（dataType/位置/maxLength）按 fieldId 关联
 * Form Schema；decision 无对应 formField 时只执行不依赖字段元数据的规则
 * （required 用决策自带 required，启发式用决策标签），不虚构位置信息。
 * 输出顺序确定（决策声明序 + 单字段内 required→format→length）。
 */
export function validateFill(input: ValidateFillInput): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const fieldById = new Map(input.fields.map((field) => [field.id, field]))
  const decisionById = new Map(input.decisions.map((decision) => [decision.fieldId, decision]))

  for (const decision of input.decisions) {
    const field = fieldById.get(decision.fieldId)
    // 决策标签是审核界面的用户可见名（契约 min(1)），缺失 formField 时兜底位置留空
    const label = decision.label
    const position = positionSuffix(field)
    const finalValue = decision.finalValue
    const empty = isEmptyValue(finalValue)

    // ① required：必填且最终值为空（必填性以 Form Schema 为准，缺失时用决策自带值）
    const required = field?.required ?? decision.required
    if (required && empty) {
      issues.push({
        fieldId: decision.fieldId,
        type: 'required',
        severity: 'error',
        message: `必填字段“${label}”未填写，请返回审核补充${position}`
      })
    }

    // 空终值没有值级核对面：format/length 只对非空值执行
    if (!empty && finalValue !== undefined) {
      // ② format（dataType 违反，error）：与写入器 convertFinalValue 同源解析，
      // 解析失败即写入器也会拒绝的确定性口径
      if (field) {
        const parsed = parseFinalValue(field.dataType, finalValue)
        if (!parsed.ok) {
          issues.push({
            fieldId: decision.fieldId,
            type: 'format',
            severity: 'error',
            message: `字段“${label}”的${expectationTextOf(parsed.kind)}${position}`
          })
        }
      }

      // ② format（标签启发式，warning）：电话/邮箱关键词命中才启用，保守正则判定
      if (looksLikePhoneLabel(label) && !isValidPhoneValue(finalValue)) {
        issues.push({
          fieldId: decision.fieldId,
          type: 'format',
          severity: 'warning',
          message: `字段“${label}”的填写值不符合常见电话格式，请复核${position}`
        })
      }
      if (looksLikeEmailLabel(label) && !isValidEmailValue(finalValue)) {
        issues.push({
          fieldId: decision.fieldId,
          type: 'format',
          severity: 'warning',
          message: `字段“${label}”的填写值不符合常见邮箱格式，请复核${position}`
        })
      }

      // ③ length：Form Schema 声明了 maxLength 且终值超限（码点计数）
      const maxLength = field?.maxLength
      if (maxLength !== undefined) {
        const length = charLengthOf(finalValue)
        if (length > maxLength) {
          issues.push({
            fieldId: decision.fieldId,
            type: 'length',
            severity: 'error',
            message: `字段“${label}”的填写值长度为 ${length} 字，超过上限 ${maxLength} 字${position}`
          })
        }
      }
    }
  }

  // ④ logic：开始/结束时间对按标签启发式配对（仅 dataType=date），开始晚于结束 → warning
  for (const pair of pairDateRangeFields(input.fields)) {
    const startValue = decisionById.get(pair.start.id)?.finalValue
    const endValue = decisionById.get(pair.end.id)?.finalValue
    // 任一侧为空或不可按 ISO 解析（后者已由 format 规则如实报告）则不比较，不重复报
    if (isEmptyValue(startValue) || isEmptyValue(endValue)) continue
    const startDate = parseIsoDateOrNull(startValue!)
    const endDate = parseIsoDateOrNull(endValue!)
    if (startDate === null || endDate === null) continue
    if (startDate.getTime() > endDate.getTime()) {
      issues.push({
        fieldId: pair.start.id,
        type: 'logic',
        severity: 'warning',
        message: `字段“${pair.start.label}”的时间晚于“${pair.end.label}”，请复核时间先后关系${positionSuffix(pair.start)}`
      })
    }
  }

  return issues
}

/** dataType 违反的期望格式文案（与写入器错误文案同口径表述，不含字段值）。 */
function expectationTextOf(kind: 'number' | 'boolean' | 'date' | 'unsupported'): string {
  switch (kind) {
    case 'number':
      return '填写值无法转换为数字'
    case 'boolean':
      return '填写值不是有效的布尔值（需 true/false）'
    case 'date':
      return '填写值不是有效的日期（需 YYYY-MM-DD）'
    default:
      return '数据类型不受支持'
  }
}

/** 按写入器同源 ISO 形态解析日期；非法形态返回 null（调用方决定跳过或另行报告）。 */
function parseIsoDateOrNull(value: string): Date | null {
  const trimmed = value.trim()
  if (!ISO_DATE_PATTERN.test(trimmed)) return null
  const parsed = new Date(trimmed)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

// exceljs 的类型声明自带模块内 Buffer 接口（extends ArrayBuffer），与 Node 的 Buffer
// 泛型不兼容；运行时 load 接受任意 Buffer 字节，用参数类型提取做受控收窄（既有同法）。
type XlsxLoadInput = Parameters<ExcelJS.Xlsx['load']>[0]

/**
 * 写入一致性校验（write_consistency，error）：
 * 读回输出产物字节，对白名单每个字段的目标左上格取实际值，与审核终值按
 * compareCellValue 的写入器口径做语义等价核对。工作表缺失或值不等价均如实
 * 产出 error issue（不静默降级，用户经"返回审核"修正）。
 *
 * 读回失败（损坏/加密/非 xlsx）如实上抛底层错误——由调用方统一映射为
 * FILE_UNREADABLE 并决定失败语义，本函数不吞错、不伪造结论。
 * 空终值字段（keep_empty）写入器未触碰目标格，输出侧无核对面，直接跳过。
 */
export async function validateWriteConsistency(
  input: ValidateWriteConsistencyInput
): Promise<ValidationIssue[]> {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(input.outputBuffer as unknown as XlsxLoadInput)

  const issues: ValidationIssue[] = []
  for (const field of input.fields) {
    // keep_empty：未写入即无核对面（与 compareCellValue 的空值语义一致，显式跳过）
    if (isEmptyValue(field.finalValue)) continue

    const label = field.label?.trim() || field.fieldId?.trim() || '未命名字段'
    const sheet = workbook.getWorksheet(field.sheet)
    if (!sheet) {
      issues.push({
        fieldId: field.fieldId,
        type: 'write_consistency',
        severity: 'error',
        message: `写入一致性核对失败：字段“${label}”应写入的工作表“${field.sheet}”在输出文件中不存在`
      })
      continue
    }

    // 读取面与写入面严格一致：targetRange 左上格（复用写入器的地址口径）
    const address = topLeftAddressOf(field.targetRange)
    const actual = sheet.getCell(address).value
    if (!compareCellValue(field.dataType, field.finalValue, actual)) {
      issues.push({
        fieldId: field.fieldId,
        type: 'write_consistency',
        severity: 'error',
        message: `写入一致性核对失败：字段“${label}”在输出文件 ${field.sheet}!${address} 的实际值与审核终值不一致，请返回审核复核`
      })
    }
  }
  return issues
}
