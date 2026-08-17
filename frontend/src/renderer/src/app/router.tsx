import { lazy, Suspense, type ReactNode } from 'react'
import { Navigate, createHashRouter, type RouteObject } from 'react-router-dom'
import { LoadingState } from '../components/LoadingState/LoadingState'
import { AppRoot } from './AppRoot'
import { AppShell } from './AppShell'
import { ProtectedRoute } from './ProtectedRoute'
import { PublicOnlyRoute } from './PublicOnlyRoute'

// 路由页面按需加载，启动和登录阶段不下载体积更大的资料库界面代码。
const StartupView = lazy(() =>
  import('../views/startup').then((module) => ({ default: module.StartupView }))
)
const RegisterView = lazy(() =>
  import('../views/register').then((module) => ({ default: module.RegisterView }))
)
const LoginView = lazy(() =>
  import('../views/login').then((module) => ({ default: module.LoginView }))
)
const LibraryView = lazy(() =>
  import('../views/library').then((module) => ({ default: module.LibraryView }))
)
const LibraryDetailView = lazy(() =>
  import('../views/library-detail').then((module) => ({ default: module.LibraryDetailView }))
)
const TaskListView = lazy(() =>
  import('../views/task-list').then((module) => ({ default: module.TaskListView }))
)
const TaskCreateView = lazy(() =>
  import('../views/task-create').then((module) => ({ default: module.TaskCreateView }))
)
const TaskProgressView = lazy(() =>
  import('../views/task-progress').then((module) => ({ default: module.TaskProgressView }))
)
const TaskResolveView = lazy(() =>
  import('../views/task-resolve').then((module) => ({ default: module.TaskResolveView }))
)
const TaskReviewView = lazy(() =>
  import('../views/task-review').then((module) => ({ default: module.TaskReviewView }))
)
const TaskResultView = lazy(() =>
  import('../views/task-result').then((module) => ({ default: module.TaskResultView }))
)
const SettingsView = lazy(() =>
  import('../views/settings').then((module) => ({ default: module.SettingsView }))
)
const NotFoundView = lazy(() =>
  import('../views/not-found').then((module) => ({ default: module.NotFoundView }))
)

function withRouteLoading(children: ReactNode): React.JSX.Element {
  return <Suspense fallback={<LoadingState label="正在打开界面" />}>{children}</Suspense>
}

// 路由表一次性声明全部阶段 1 URL，后续步骤只替换占位页面，不改变地址契约。
export const appRoutes: RouteObject[] = [
  {
    element: <AppRoot />,
    children: [
      // 当前开发阶段默认进入登录页；启动检查仍可通过 /startup 单独访问。
      { index: true, element: <Navigate to="/login" replace /> },
      { path: 'startup', element: withRouteLoading(<StartupView />) },
      {
        path: 'register',
        element: <PublicOnlyRoute>{withRouteLoading(<RegisterView />)}</PublicOnlyRoute>
      },
      {
        path: 'login',
        element: <PublicOnlyRoute>{withRouteLoading(<LoginView />)}</PublicOnlyRoute>
      },
      {
        element: (
          <ProtectedRoute>
            <AppShell />
          </ProtectedRoute>
        ),
        children: [
          { path: 'library', element: withRouteLoading(<LibraryView />) },
          { path: 'library/:fileId', element: withRouteLoading(<LibraryDetailView />) },
          { path: 'tasks', element: withRouteLoading(<TaskListView />) },
          { path: 'tasks/new', element: withRouteLoading(<TaskCreateView />) },
          { path: 'tasks/:taskId/progress', element: withRouteLoading(<TaskProgressView />) },
          { path: 'tasks/:taskId/resolve', element: withRouteLoading(<TaskResolveView />) },
          { path: 'tasks/:taskId/review', element: withRouteLoading(<TaskReviewView />) },
          { path: 'tasks/:taskId/result', element: withRouteLoading(<TaskResultView />) },
          { path: 'settings', element: withRouteLoading(<SettingsView />) }
        ]
      },
      { path: '*', element: withRouteLoading(<NotFoundView />) }
    ]
  }
]

// Hash Router 适配 Electron 的 file 协议，刷新具体任务地址时仍能恢复路由。
export const appRouter = createHashRouter(appRoutes)
