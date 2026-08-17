import { contextBridge } from 'electron'
import type { EasyFillAPI } from '@shared/easyfill-api'
import { authApi } from './api/auth'
import { libraryApi } from './api/library'
import { providerApi } from './api/provider'
import { settingsApi } from './api/settings'
import { tasksApi } from './api/tasks'
import { systemApi } from './api/system'

// 每个领域对象和根对象都被冻结，防止 Renderer 在运行时替换桥接方法。
const easyfillApi = Object.freeze({
  system: systemApi,
  auth: authApi,
  library: libraryApi,
  tasks: tasksApi,
  settings: settingsApi,
  provider: providerApi
}) satisfies EasyFillAPI

// 如果窗口未启用上下文隔离，Preload 立即失败，不提供任何降级的高权限访问方式。
if (!process.contextIsolated) {
  throw new Error('EasyFill 必须启用上下文隔离')
}

// Renderer 唯一允许访问的 Electron 桥接入口是 window.easyfill。
contextBridge.exposeInMainWorld('easyfill', easyfillApi)
