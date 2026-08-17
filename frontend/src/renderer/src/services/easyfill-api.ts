import type { EasyFillAPI } from '@shared/easyfill-api'

// 页面和 feature 只依赖该服务出口，后续替换 Main Adapter 时无需修改组件调用方式。
export const easyfillApi: EasyFillAPI = window.easyfill
