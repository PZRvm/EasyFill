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
  logout: () => Promise<void>
  handleApiError: (error: unknown) => EasyFillError
}

// Context 与 Hook 独立于组件文件，保证 Provider 的 Fast Refresh 边界保持稳定。
export const SessionContext = createContext<SessionContextValue | null>(null)

export function useSession(): SessionContextValue {
  const context = useContext(SessionContext)
  if (!context) throw new Error('useSession 必须在 SessionProvider 内使用')
  return context
}
