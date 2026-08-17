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
