import type { EasyFillAPI } from '@shared/easyfill-api'

// 为 Renderer 的全局 window.easyfill 补充完整 TypeScript 类型声明。
declare global {
  interface Window {
    easyfill: EasyFillAPI
  }
}

// 将本文件标记为模块，确保全局类型扩展按 TypeScript 规则生效。
export {}
