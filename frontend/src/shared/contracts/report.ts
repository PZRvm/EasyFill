import { z } from 'zod'

// 校验问题只使用统一类型，Renderer 不解析 Excel 引擎或 Provider 的原始错误文本。
export const validationIssueSchema = z
  .object({
    fieldId: z.string().min(1).optional(),
    type: z.enum(['required', 'format', 'length', 'logic', 'write_consistency']),
    severity: z.enum(['warning', 'error']),
    message: z.string().min(1)
  })
  .strict()

// 报告统计字段【阶段 8 契约核对第 1 条定稿，对齐 spec §4.9 命名】：
// - recognized=决策总数；suggested=状态 Confirmed 且未被人工修改（模型建议被直接采纳）；
// - userModified=userModified=true 的决策数（人工修改与冲突候选选择后落值均计入）；
// - inferred/missing 按状态与空终值计数；conflicts=当前状态为 Conflict 的决策数；
// - risks=校验 issues 总数（PRD"校验风险数"；旧义 Conflict|Missing 计数由
//   conflicts+missing 两项天然覆盖，本阶段语义切换为校验风险口径）；
// - completionRate/sourceCoverageRate 公式不变（空决策集合时两个比率均为 100）。
export const reportSummarySchema = z
  .object({
    recognized: z.number().int().nonnegative(),
    suggested: z.number().int().nonnegative(),
    userModified: z.number().int().nonnegative(),
    inferred: z.number().int().nonnegative(),
    missing: z.number().int().nonnegative(),
    conflicts: z.number().int().nonnegative(),
    risks: z.number().int().nonnegative(),
    completionRate: z.number().min(0).max(100),
    // 覆盖率只统计 SourceReference 来源引用。
    sourceCoverageRate: z.number().min(0).max(100)
  })
  .strict()

export type ValidationIssue = z.infer<typeof validationIssueSchema>
export type ReportSummary = z.infer<typeof reportSummarySchema>
