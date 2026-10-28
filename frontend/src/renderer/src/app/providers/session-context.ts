import { createContext, useContext } from 'react'
import type { LoginInput, RegisterInput, Session } from '@shared/contracts/auth'
import type { EasyFillError } from '@shared/errors'

export type SessionStatus = 'restoring' | 'authenticated' | 'unauthenticated'

export interface SessionContextValue {
  session: Session | null
  status: SessionStatus
  notice: string | null
  dismissNotice: () => void
  login: (input: LoginInput) => Promise<Session>
  register: (input: RegisterInput) => Promise<Session>
  // notice 允许调用方按场景定制登录页顶部的退出提示（默认为"已安全退出当前账号"）。
  logout: (notice?: string) => Promise<void>
  // 切换服务器只清本地会话，禁止向新地址发送旧服务器的退出请求。
  clearLocalSession: (notice?: string) => Promise<void>
  handleApiError: (error: unknown) => EasyFillError
}

// Context 与 Hook 独立于组件文件，保证 Provider 的 Fast Refresh 边界保持稳定。
export const SessionContext = createContext<SessionContextValue | null>(null)

export function useSession(): SessionContextValue {
  const context = useContext(SessionContext)
  if (!context) throw new Error('useSession 必须在 SessionProvider 内使用')
  return context
}
