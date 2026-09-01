import type { AppSettings, AppSettingsUpdateInput } from '@shared/contracts/settings'
import { IPC_CHANNELS } from '@shared/ipc-channels'
import { invokeEasyFill } from './invoke'

// 设置 API 不包含 Provider 密钥等服务端配置；更新输入只允许两项客户端公开设置，
// localDataPath 由 Main 派生只读输出，Renderer 无法提交路径字段。
export const settingsApi = Object.freeze({
  get: (): Promise<AppSettings> => invokeEasyFill(IPC_CHANNELS.settings.get),
  update: (input: AppSettingsUpdateInput): Promise<void> =>
    invokeEasyFill(IPC_CHANNELS.settings.update, input)
})
