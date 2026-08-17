import type { ProviderDescriptor } from '@shared/contracts/provider'
import { IPC_CHANNELS } from '@shared/ipc-channels'
import { invokeEasyFill } from './invoke'

// Provider API 只读取脱敏 Descriptor，客户端没有修改 Provider 或认证信息的能力。
export const providerApi = Object.freeze({
  getStatus: (): Promise<ProviderDescriptor> => invokeEasyFill(IPC_CHANNELS.provider.getStatus)
})
