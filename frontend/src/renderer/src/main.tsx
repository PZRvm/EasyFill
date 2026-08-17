import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { StyleProvider } from './app/providers/StyleProvider'

// 将 React 应用挂载到 index.html 的 root 节点；StrictMode 用于提前发现不安全的副作用。
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <StyleProvider>
      <App />
    </StyleProvider>
  </StrictMode>
)
