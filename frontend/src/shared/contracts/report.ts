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

export const reportSummarySchema = z
  .object({
    recognized: z.number().int().nonnegative(),
    confirmed: z.number().int().nonnegative(),
    userConfirmed: z.number().int().nonnegative(),
    inferred: z.number().int().nonnegative(),
    missing: z.number().int().nonnegative(),
    risks: z.number().int().nonnegative(),
    completionRate: z.number().min(0).max(100),
    // 覆盖率只统计 SourceReference 来源引用。
    sourceCoverageRate: z.number().min(0).max(100)
  })
  .strict()

export type ValidationIssue = z.infer<typeof validationIssueSchema>
export type ReportSummary = z.infer<typeof reportSummarySchema>
