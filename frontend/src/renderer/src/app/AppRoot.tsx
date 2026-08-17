import { Outlet } from 'react-router-dom'
import { AppErrorBoundary } from './AppErrorBoundary'
import { SessionProvider } from './providers/SessionProvider'

// AppRoot 统一组合跨路由 Provider 和顶层错误边界，避免页面重复挂载全局能力。
export function AppRoot(): React.JSX.Element {
  return (
    <AppErrorBoundary>
      <SessionProvider>
        <Outlet />
      </SessionProvider>
    </AppErrorBoundary>
  )
}
