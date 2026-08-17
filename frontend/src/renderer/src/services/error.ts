import type { EasyFillError } from '@shared/errors'

// Renderer 只识别 Preload 已归一化的错误字段，不引入 Zod 运行时进入界面包。
export function toRendererError(error: unknown): EasyFillError {
  if (typeof error === 'object' && error !== null) {
    const candidate = error as Partial<EasyFillError>
    if (
      typeof candidate.code === 'string' &&
      typeof candidate.message === 'string' &&
      typeof candidate.retryable === 'boolean'
    ) {
      return {
        code: candidate.code,
        message: candidate.message,
        retryable: candidate.retryable,
        requestId: candidate.requestId,
        details: candidate.details
      }
    }
  }

  if (error instanceof Error) {
    return { code: 'INTERNAL_ERROR', message: error.message || '发生未知错误', retryable: false }
  }

  return { code: 'INTERNAL_ERROR', message: '发生未知错误', retryable: false }
}
