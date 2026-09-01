import { ipcRenderer } from 'electron'
import type { EasyFillError } from '@shared/errors'
import type { IpcChannel } from '@shared/ipc-channels'
import { isIpcResult } from '@shared/ipc-result'

// contextBridge 会丢弃跨桥抛出的 Error 实例上的自定义属性（只保留 message/stack），
// 因此错误必须以纯 DTO 对象抛出，code 与 retryable 才能完整到达 Renderer。
export type EasyFillBridgeError = EasyFillError

// 将主进程错误信封转为可完整序列化的桥接错误对象。
function toBridgeError(error: EasyFillError): EasyFillBridgeError {
  return { ...error }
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
