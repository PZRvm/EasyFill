// 敏感字段保守关键词判定【阶段 7 / FRM-005 与 PRD §5.7】：
// 审核表以「敏感字段」徽标提示可能承载个人敏感信息的字段（证件 / 联系方式 / 住址等）。
// 只做保守的关键词命中提示，不打码、不阻断；漏判与误判不作为缺陷口径（阶段计划 2.2 明确不做完美识别）。
// 判定输入只有字段 label——与 existingValue、finalValue 等值内容无关，
// 避免把字段值当作判定输入而产生额外的敏感数据流。

// 保守关键词清单（frontend-structure §8 登记）：统一小写比对，命中任一即视为敏感。
const SENSITIVE_FIELD_KEYWORDS: readonly string[] = [
  '证件',
  '身份证',
  '护照',
  '手机',
  '电话',
  '邮箱',
  'email',
  '地址',
  '住址'
]

// 判断字段 label 是否命中敏感关键词（大小写不敏感，覆盖 "Email 地址" 等中英混排形态）；
// 空白 label 恒判为不敏感，保证纯函数在缺省输入下的安全默认值。
export function isSensitiveField(label: string): boolean {
  const normalized = label.trim().toLowerCase()
  if (!normalized) return false
  return SENSITIVE_FIELD_KEYWORDS.some((keyword) => normalized.includes(keyword))
}
