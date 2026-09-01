import type { EasyFillAPI } from '@shared/easyfill-api'
import { authApi } from './auth'
import { libraryApi } from './library'
import { providerApi } from './provider'
import { settingsApi } from './settings'
import { systemApi } from './system'
import { tasksApi } from './tasks'

// 根桥接对象与各领域对象共同冻结，Renderer 不能替换固定方法或挂载任意 Channel。
export const easyfillApi = Object.freeze({
  system: systemApi,
  auth: authApi,
  tasks: tasksApi,
  library: libraryApi,
  settings: settingsApi,
  provider: providerApi
}) satisfies EasyFillAPI
