import type { AppSettings } from '@shared/contracts/settings'
import { IPC_CHANNELS } from '@shared/ipc-channels'
import { invokeEasyFill } from './invoke'

// 设置 API 不包含 Provider 密钥等服务端配置，只允许读写客户端公开设置。
export const settingsApi = Object.freeze({
  get: (): Promise<AppSettings> => invokeEasyFill(IPC_CHANNELS.settings.get),
  update: (input: AppSettings): Promise<void> => invokeEasyFill(IPC_CHANNELS.settings.update, input)
})
