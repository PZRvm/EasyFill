import type { ReactNode } from 'react'
import { Navigate, useLocation } from 'react-router-dom'
import { LoadingState } from '../components/LoadingState/LoadingState'
import { useSession } from './providers/session-context'

// 受保护路由在会话恢复期间保持 Loading，防止先闪现登录页或业务页面。
export function ProtectedRoute({ children }: { children: ReactNode }): React.JSX.Element {
  const location = useLocation()
  const { status } = useSession()

  if (status === 'restoring') return <LoadingState label="正在恢复安全会话" />
  if (status === 'unauthenticated') {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />
  }
  return <>{children}</>
}
