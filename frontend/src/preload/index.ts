import { contextBridge } from 'electron'
import { easyfillApi } from './api/easyfill'

// 如果窗口未启用上下文隔离，Preload 立即失败，不提供任何降级的高权限访问方式。
if (!process.contextIsolated) {
  throw new Error('EasyFill 必须启用上下文隔离')
}

// Renderer 唯一允许访问的 Electron 桥接入口是 window.easyfill。
contextBridge.exposeInMainWorld('easyfill', easyfillApi)
