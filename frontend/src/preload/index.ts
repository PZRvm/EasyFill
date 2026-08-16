import { contextBridge } from 'electron'
import type { EasyFillAPI } from '@shared/easyfill-api'

// 步骤 2 先暴露冻结的空接口；后续只按 IPC 白名单逐项增加领域方法。
const easyfillApi = Object.freeze({}) satisfies EasyFillAPI

// 如果窗口未启用上下文隔离，Preload 立即失败，不提供任何降级的高权限访问方式。
if (!process.contextIsolated) {
  throw new Error('EasyFill 必须启用上下文隔离')
}

// Renderer 唯一允许访问的 Electron 桥接入口是 window.easyfill。
contextBridge.exposeInMainWorld('easyfill', easyfillApi)
