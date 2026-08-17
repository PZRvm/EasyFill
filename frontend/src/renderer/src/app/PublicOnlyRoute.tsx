import type { ReactNode } from 'react'
import { Navigate } from 'react-router-dom'
import { LoadingState } from '../components/LoadingState/LoadingState'
import { useSession } from './providers/session-context'

// 已登录用户不再停留于登录和注册页，避免重复建立会话。
export function PublicOnlyRoute({ children }: { children: ReactNode }): React.JSX.Element {
  const { status } = useSession()

  if (status === 'restoring') return <LoadingState label="正在确认登录状态" />
  if (status === 'authenticated') return <Navigate to="/library" replace />
  return <>{children}</>
}
