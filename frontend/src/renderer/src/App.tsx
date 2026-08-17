import { RouterProvider } from 'react-router-dom'
import { appRouter } from './app/router'

// 应用入口只负责挂载路由，主题和全局样式由 main.tsx 外层 Provider 统一提供。
function App(): React.JSX.Element {
  return <RouterProvider router={appRouter} />
}

export default App
