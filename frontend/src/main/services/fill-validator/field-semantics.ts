// 标签启发式纯函数【阶段 8 步骤 2】
//
// 职责：为确定性校验器的两类启发式规则提供保守判定——
// - format 启发式：标签命中电话/邮箱关键词时启用对应格式校验（产出恒 warning）；
// - logic 启发式：开始/结束时间对的标签配对（配不上不报）。
//
// 设计哲学（与阶段 7 敏感字段判定同源，计划 2.2 节冻结口径）：宁可漏判不可误伤。
// 关键词清单来自计划契约核对第 2 条，属保守集合——漏判/误判不构成缺陷口径
// （恒 warning、不阻断完成）；调整清单需同步登记 frontend-structure.md。
//
// 模块纯度：零 IPC、零服务装配、零文件与 exceljs 依赖（纯字符串/结构判定）。

/** 电话类标签关键词：命中即启用电话格式校验（合同冻结：电话/手机/联系方式）。 */
const PHONE_LABEL_KEYWORDS = ['电话', '手机', '联系方式'] as const

/** 邮箱类标签关键词：命中即启用邮箱格式校验（英文关键词大小写不敏感）。 */
const EMAIL_LABEL_KEYWORDS = ['邮箱', 'email', 'mail'] as const

/** 时间对开始侧关键词（仅与 dataType=date 字段组合生效）。 */
const START_TIME_KEYWORDS = ['开始', '起始', '从'] as const

/** 时间对结束侧关键词（仅与 dataType=date 字段组合生效）。 */
const END_TIME_KEYWORDS = ['结束', '至', '到'] as const

// 保守电话值格式：11 位大陆手机号（1[3-9] 开头），或"区号-号码"的常见座机形态
//（如 010-12345678 / 0755-1234567）。不含分机、400、国际区号等长尾形态——
// 命中不了就不报（warning 级，宁漏勿误）。
const MOBILE_PHONE_PATTERN = /^1[3-9]\d{9}$/
const LANDLINE_PHONE_PATTERN = /^0\d{2,3}-\d{7,8}$/

// 保守邮箱值格式：常规 user@domain 形态——本地段与域段各至少一个非空白非 @
// 字符，且域段含至少一个点分层级。不做 RFC 完整校验（长尾合法形态宁可漏判）。
const EMAIL_VALUE_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** 标签是否命中电话语义（如"联系电话""手机号码""联系方式"）。 */
export function looksLikePhoneLabel(label: string): boolean {
  return PHONE_LABEL_KEYWORDS.some((keyword) => label.includes(keyword))
}

/** 标签是否命中邮箱语义（如"电子邮箱""E-mail 地址"；英文关键词大小写不敏感）。 */
export function looksLikeEmailLabel(label: string): boolean {
  const normalized = label.toLowerCase()
  return EMAIL_LABEL_KEYWORDS.some((keyword) => normalized.includes(keyword))
}

/** 值是否符合保守电话格式（11 位手机号或区号-号码座机形态；先 trim）。 */
export function isValidPhoneValue(value: string): boolean {
  const trimmed = value.trim()
  return MOBILE_PHONE_PATTERN.test(trimmed) || LANDLINE_PHONE_PATTERN.test(trimmed)
}

/** 值是否符合保守邮箱格式（常规 user@domain；先 trim）。 */
export function isValidEmailValue(value: string): boolean {
  return EMAIL_VALUE_PATTERN.test(value.trim())
}

/** 参与时间对启发式的最小字段形状（FormField 的结构性子集，避免反向耦合契约层）。 */
export interface DateRangeFieldLike {
  id: string
  label: string
  dataType: 'string' | 'number' | 'date' | 'boolean'
}

/** 配对成功的时间对（泛型保留调用方原始字段形状，如 FormField）。 */
export interface DateRangePair<T extends DateRangeFieldLike> {
  start: T
  end: T
}

/** 提取标签命中的首个关键词（未命中返回 null）。 */
function firstKeywordIn(label: string, keywords: readonly string[]): string | null {
  for (const keyword of keywords) {
    if (label.includes(keyword)) return keyword
  }
  return null
}

/** 去除标签中的全部侧别关键词并压缩空白，得到配对上下文（如"开始时间"→"时间"）。 */
function contextOfLabel(label: string, keywords: readonly string[]): string {
  let remainder = label
  for (const keyword of keywords) {
    remainder = remainder.split(keyword).join('')
  }
  return remainder.replace(/\s+/g, '')
}

/**
 * 开始/结束时间对配对启发式（保守，配不上不报）：
 * 1. 只考察 dataType=date 的字段（契约口径：时间对启发式仅对日期字段生效，
 *    "从事专业"等含"从"的字符串字段被类型门挡在门外）；
 * 2. 标签同时命中两侧关键词的（语义不明，如"开始至结束"形态）不参与配对；
 * 3. 配对要求"去除侧别关键词后的上下文完全一致"——"开始时间"对"结束时间"、
 *    "合同开始日期"对"合同结束日期"可配；"开始时间"对"截止时间"（"截止"不含
 *    结束侧关键词）与"入学日期"对"毕业日期"（无关键词）均不配；
 * 4. 每个字段最多配对一次，按声明顺序确定性匹配，返回值不含未配对字段。
 */
export function pairDateRangeFields<T extends DateRangeFieldLike>(
  fields: readonly T[]
): DateRangePair<T>[] {
  const starts: { field: T; context: string }[] = []
  const ends: { field: T; context: string }[] = []

  for (const field of fields) {
    if (field.dataType !== 'date') continue
    const startHit = firstKeywordIn(field.label, START_TIME_KEYWORDS)
    const endHit = firstKeywordIn(field.label, END_TIME_KEYWORDS)
    // 同时命中两侧：语义不明，保守排除
    if (startHit && endHit) continue
    if (startHit) {
      starts.push({ field, context: contextOfLabel(field.label, START_TIME_KEYWORDS) })
    } else if (endHit) {
      ends.push({ field, context: contextOfLabel(field.label, END_TIME_KEYWORDS) })
    }
  }

  // 上下文全等才成对：按声明顺序取首个未使用的同上下文对侧，确定性输出
  const pairs: DateRangePair<T>[] = []
  const usedEndIds = new Set<string>()
  for (const start of starts) {
    const matched = ends.find(
      (end) => !usedEndIds.has(end.field.id) && end.context === start.context
    )
    if (matched) {
      usedEndIds.add(matched.field.id)
      pairs.push({ start: start.field, end: matched.field })
    }
  }
  return pairs
}
