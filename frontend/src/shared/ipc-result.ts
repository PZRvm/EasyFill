import type { EasyFillError } from './errors'

// IPC 使用显式结果信封，避免 Electron 在跨进程序列化 Error 时丢失 code 和 retryable。
export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: EasyFillError }

export function createIpcSuccess<T>(data: T): IpcResult<T> {
  return { ok: true, data }
}

export function createIpcFailure<T>(error: EasyFillError): IpcResult<T> {
  return { ok: false, error }
}

// Preload 在 sandbox 中不能加载 Zod 等第三方模块，因此使用最小结构守卫检查错误信封。
function isSerializedEasyFillError(value: unknown): value is EasyFillError {
  if (typeof value !== 'object' || value === null) return false

  const candidate = value as Partial<EasyFillError>
  if (
    typeof candidate.code !== 'string' ||
    candidate.code.length === 0 ||
    typeof candidate.message !== 'string' ||
    candidate.message.length === 0 ||
    typeof candidate.retryable !== 'boolean'
  ) {
    return false
  }

  if (candidate.requestId !== undefined && typeof candidate.requestId !== 'string') return false
  if (candidate.details !== undefined) {
    if (typeof candidate.details !== 'object' || candidate.details === null) return false
    const hasInvalidDetail = Object.values(candidate.details).some(
      (detail) => !['string', 'number', 'boolean'].includes(typeof detail)
    )
    if (hasInvalidDetail) return false
  }

  return true
}

export function isIpcResult(value: unknown): value is IpcResult<unknown> {
  if (typeof value !== 'object' || value === null || !('ok' in value)) return false

  const candidate = value as { ok: unknown; data?: unknown; error?: unknown }
  if (candidate.ok === true) return 'data' in candidate
  if (candidate.ok === false) return isSerializedEasyFillError(candidate.error)
  return false
}
