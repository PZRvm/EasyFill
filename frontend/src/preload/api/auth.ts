import type { LoginInput, RegisterInput, Session } from '@shared/contracts/auth'
import { IPC_CHANNELS } from '@shared/ipc-channels'
import { invokeEasyFill } from './invoke'

// 鉴权 API 固定绑定 auth:* Channel，不暴露任何底层 IPC 对象。
export const authApi = Object.freeze({
  register: (input: RegisterInput): Promise<Session> =>
    invokeEasyFill(IPC_CHANNELS.auth.register, input),
  login: (input: LoginInput): Promise<Session> => invokeEasyFill(IPC_CHANNELS.auth.login, input),
  logout: (): Promise<void> => invokeEasyFill(IPC_CHANNELS.auth.logout),
  getSession: (): Promise<Session | null> => invokeEasyFill(IPC_CHANNELS.auth.getSession),
  clearSession: (): Promise<void> => invokeEasyFill(IPC_CHANNELS.auth.clearSession)
})
