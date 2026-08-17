import { ipcRenderer } from 'electron'
import type { EasyFillError } from '@shared/errors'
import type { IpcChannel } from '@shared/ipc-channels'
import { isIpcResult } from '@shared/ipc-result'

export interface EasyFillBridgeError extends Error, EasyFillError {}

// 将纯错误 DTO 转为 Renderer 可捕获的本地 Error，同时保留统一错误字段。
function toBridgeError(error: EasyFillError): EasyFillBridgeError {
  return Object.assign(new Error(error.message), error, { name: 'EasyFillBridgeError' })
}

// 该函数仅在 Preload 内部使用；Renderer 无法传入 Channel，只能调用各领域固定方法。
export async function invokeEasyFill<T>(channel: IpcChannel, input?: unknown): Promise<T> {
  const result = await ipcRenderer.invoke(channel, input)

  if (!isIpcResult(result)) {
    throw toBridgeError({
      code: 'IPC_INVALID_RESPONSE',
      message: '主进程返回了无法识别的数据',
      retryable: false
    })
  }

  if (!result.ok) throw toBridgeError(result.error)
  return result.data as T
}
