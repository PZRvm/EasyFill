import { z, ZodError } from 'zod'

export const easyFillErrorSchema = z
  .object({
    code: z.string().min(1),
    message: z.string().min(1),
    retryable: z.boolean(),
    requestId: z.string().min(1).optional(),
    details: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional()
  })
  .strict()

export type EasyFillError = z.infer<typeof easyFillErrorSchema>

// 阶段 2 新增错误码语义登记（沿用字符串模式，不建集中枚举表；使用点在服务层落地）：
// - FILE_SELECTION_CANCELLED：用户取消系统文件/保存对话框，不可重试，UI 静默不报错面板；
// - LIBRARY_FILE_CLEANUP_FAILED：资料库删除时物理副本清理失败，事务回滚条目保留（spec 规定 retryable）；
// - DB_INIT_FAILED：应用启动时 SQLite 打开或迁移失败，startup 检查置 failed 且 canContinue=false。
// - LIBRARY_ENTRY_NOT_FOUND（阶段 2.5）：资料库条目不存在或已失效（含"从资料库加入来源材料"时），
//   不可重试；跨 owner 与不存在同口径返回，不泄露条目存在性。

// 创建可结构化克隆的纯错误对象，禁止把 Error 实例或供应商原始响应跨 IPC 返回。
export function createEasyFillError(
  code: string,
  message: string,
  retryable = false,
  details?: EasyFillError['details']
): EasyFillError {
  return easyFillErrorSchema.parse({ code, message, retryable, details })
}

// 将任意异常收敛为统一错误；Zod 校验失败固定映射为边界入参错误。
export function normalizeEasyFillError(error: unknown): EasyFillError {
  const parsedError = easyFillErrorSchema.safeParse(error)
  if (parsedError.success) return parsedError.data

  if (error instanceof ZodError) {
    return createEasyFillError('INVALID_INPUT', '提交的数据格式不正确，请检查后重试', false)
  }

  if (error instanceof Error) {
    return createEasyFillError('INTERNAL_ERROR', error.message || '发生未知错误', false)
  }

  return createEasyFillError('INTERNAL_ERROR', '发生未知错误', false)
}

export function isEasyFillError(error: unknown): error is EasyFillError {
  return easyFillErrorSchema.safeParse(error).success
}
