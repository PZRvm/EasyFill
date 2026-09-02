import { z } from 'zod'

// 系统诊断 DTO 只暴露可安全展示的存储与计数摘要，不包含数据库内容、密钥或完整日志。
// 字段口径（阶段 2 步骤 9 冻结）：
// - databaseSizeBytes：SQLite 库文件字节数；
// - taskCount / libraryEntryCount：当前登录用户归属的任务数与资料库条目数（owner 隔离）；
// - storageBytes：数据库文件 + 任务受控副本目录（<数据根>/tasks）合计字节；
// - schemaVersion：当前已应用的数据库迁移版本标识（如 sqlite-v1）。
// 旧知识库时代的诊断字段已随契约双轨清零退役（负向断言见 contracts.test.ts）。
export const systemDiagnosticsSchema = z
  .object({
    databaseSizeBytes: z.number().int().nonnegative(),
    taskCount: z.number().int().nonnegative(),
    libraryEntryCount: z.number().int().nonnegative(),
    storageBytes: z.number().int().nonnegative(),
    schemaVersion: z.string().min(1),
    checkedAt: z.string().datetime({ offset: true })
  })
  .strict()

export const copyTextInputSchema = z.object({ text: z.string().min(1).max(4_096) }).strict()

export type SystemDiagnostics = z.infer<typeof systemDiagnosticsSchema>
export type CopyTextInput = z.infer<typeof copyTextInputSchema>
