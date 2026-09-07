import { ISO_DATE_PATTERN } from '../form-schema/build-form-schema'
import { parseFinalValue, type FilledFieldDataType } from './write-filled-workbook'

// 值语义等价判定公共纯函数【阶段 8 步骤 2】
//
// 职责：判断"审核冻结的终值"与"输出文件中实际读回的单元格值"在写入器转换口径下
// 是否语义等价。消费方有两处（同源不同用，互不依赖流程）：
// - write_consistency 校验（fill-validator/validate-fill.ts）：写入产物后读回目标格，
//   与审核终值核对，不等价即产出 error issue；
// - 同版本重试的幂等复用判定（easyfill-service 的既有输出复用，阶段 8 步骤 3 接线）：
//   既有输出与新产物的目标格值按同一语义比对。
//
// 等价口径（与 writeFilledWorkbook 的 convertFinalValue 转换语义严格对应，解析
// 复用共享底层 parseFinalValue，不另立一套判定）：
// - number：按 Number 数值语义比较（'42.50' 与 42.5 等价），不做字符串逐字比较；
// - date：期望值按 ISO 形态解析为时间戳，实际值接受 exceljs 读回的 Date 对象或
//   可按 ISO 解析的字符串，时间戳相等即等价（写入的是 UTC 语义日期，读回同口径）；
// - boolean：期望值归一（trim+小写）后 ∈ {true,false}，实际值接受布尔或等义字符串；
// - string：两侧 trim 后逐字相等（写入器保留原文不裁剪，比较容忍首尾空白）。
//
// 边界语义（如实登记）：
// - 期望值为空（keep_empty）：写入器不触碰目标格，输出侧本无"写入面"可核对，
//   恒判等价（调用方按各自场景决定是否跳过）；
// - 期望值本身违反 dataType 解析口径：按"不可能等价"返回 false——真实链路中
//   写入器会先拒绝该值（产物不存在），此分支是防御性语义而非常态路径。
//
// 模块纯度：零 IPC、零服务装配、零文件系统访问（纯值比较，Buffer 字节由调用方读取）。

/**
 * 单元格值语义等价判定。
 *
 * @param dataType 白名单字段的 dataType（写入器转换口径的分型依据）
 * @param expected 审核冻结的终值（决策侧字符串；空值=keep_empty 语义）
 * @param actual   输出文件读回的单元格原始值（exceljs 形态：number/boolean/
 *                 string/Date/null，或公式、富文本等对象形态）
 */
export function compareCellValue(
  dataType: FilledFieldDataType,
  expected: string | null | undefined,
  actual: unknown
): boolean {
  // keep_empty：未写入即无核对面，恒等价（语义见模块注释）
  if (expected === null || expected === undefined || expected.trim() === '') {
    return true
  }

  // 期望值先过写入器同源解析：解析不过即不可能等价（防御分支，见模块注释）
  const parsed = parseFinalValue(dataType, expected)
  if (!parsed.ok) return false

  switch (dataType) {
    case 'number':
      return numberSemanticallyEquals(parsed.value as number, actual)
    case 'boolean':
      return booleanSemanticallyEquals(parsed.value as boolean, actual)
    case 'date':
      return dateSemanticallyEquals(parsed.value as Date, actual)
    default:
      return stringSemanticallyEquals(expected, actual)
  }
}

/** number 等价：数值语义比较，接受 exceljs 数值形态或可完整解析的数字字符串。 */
function numberSemanticallyEquals(expected: number, actual: unknown): boolean {
  if (typeof actual === 'number') return actual === expected
  if (typeof actual === 'string') {
    const parsedActual = Number(actual.trim())
    return Number.isFinite(parsedActual) && parsedActual === expected
  }
  return false
}

/** boolean 等价：接受布尔形态，或归一后等义的字符串（容错读回形态）。 */
function booleanSemanticallyEquals(expected: boolean, actual: unknown): boolean {
  if (typeof actual === 'boolean') return actual === expected
  if (typeof actual === 'string') {
    const normalized = actual.trim().toLowerCase()
    if (normalized !== 'true' && normalized !== 'false') return false
    return (normalized === 'true') === expected
  }
  return false
}

/** date 等价：时间戳比较，接受 exceljs 读回的 Date 对象或 ISO 形态字符串。 */
function dateSemanticallyEquals(expected: Date, actual: unknown): boolean {
  if (actual instanceof Date) return actual.getTime() === expected.getTime()
  if (typeof actual === 'string') {
    const trimmed = actual.trim()
    // 仅接受与写入器同源的 ISO 形态解析（'2026/9/1' 等方言形态不做猜测性解析）
    if (!ISO_DATE_PATTERN.test(trimmed)) return false
    const parsedActual = new Date(trimmed)
    return !Number.isNaN(parsedActual.getTime()) && parsedActual.getTime() === expected.getTime()
  }
  return false
}

/** string 等价：trim 后逐字相等（写入保留原文、比较容忍首尾空白）。 */
function stringSemanticallyEquals(expected: string, actual: unknown): boolean {
  return typeof actual === 'string' && actual.trim() === expected.trim()
}
