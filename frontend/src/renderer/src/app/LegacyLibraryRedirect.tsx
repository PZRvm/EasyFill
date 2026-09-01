import { Navigate } from 'react-router-dom'

// 旧资料库 URL 只发送一次迁移标记，由 AppShell 在任务列表显示并消费。
export function LegacyLibraryRedirect(): React.JSX.Element {
  return <Navigate to="/tasks" replace state={{ libraryMigration: true }} />
}
