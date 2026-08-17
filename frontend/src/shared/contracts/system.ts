import { z } from 'zod'

// 系统诊断 DTO 只暴露可安全展示的摘要，不包含数据库内容、密钥或完整日志。
export const systemDiagnosticsSchema = z
  .object({
    databaseSizeBytes: z.number().int().nonnegative(),
    indexStatus: z.enum(['ready', 'indexing', 'degraded', 'failed']),
    indexedFileCount: z.number().int().nonnegative(),
    schemaVersion: z.string().min(1),
    checkedAt: z.string().datetime()
  })
  .strict()

export const copyTextInputSchema = z.object({ text: z.string().min(1).max(4_096) }).strict()

export type SystemDiagnostics = z.infer<typeof systemDiagnosticsSchema>
export type CopyTextInput = z.infer<typeof copyTextInputSchema>
