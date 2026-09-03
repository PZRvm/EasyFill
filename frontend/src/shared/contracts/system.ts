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

// 复制文本长度上限：阶段 4 起任务结果页的 Markdown 正文复制也走本通道（生产构建下
// Renderer 的 navigator.clipboard 受安全上下文限制不可用）。上限与产物正文读取的
// 1MiB（easyfill-service 的 ARTIFACT_CONTENT_MAX_BYTES）对齐取 1_048_576：读取侧
// 以字节计（1 字符 ≥ 1 字节），字符数上限不低于字节上限即可保证"能读到的正文
// 一定能复制"，不会出现读取成功而复制被 IPC 边界拒绝的缝隙。超长输入拒绝。
export const COPY_TEXT_MAX_LENGTH = 1_048_576
export const copyTextInputSchema = z
  .object({ text: z.string().min(1).max(COPY_TEXT_MAX_LENGTH) })
  .strict()

export type SystemDiagnostics = z.infer<typeof systemDiagnosticsSchema>
export type CopyTextInput = z.infer<typeof copyTextInputSchema>
