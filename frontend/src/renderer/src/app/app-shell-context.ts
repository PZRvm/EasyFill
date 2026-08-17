import { useOutletContext } from 'react-router-dom'
import type { ProviderDescriptor } from '@shared/contracts/provider'
import type { StartupCheckResult } from '@shared/contracts/startup'

export interface AppShellContextValue {
  provider: ProviderDescriptor | null
  startup: StartupCheckResult | null
  aiTaskAvailable: boolean
}

// 业务页面只消费脱敏服务状态，不直接重复请求 Main 或保存 Provider 配置。
export function useAppShellContext(): AppShellContextValue {
  const context = useOutletContext<AppShellContextValue | null>()
  // 独立组件预览和单元测试没有 AppShell，默认按可用状态渲染，正式路由始终提供真实值。
  return context ?? { provider: null, startup: null, aiTaskAvailable: true }
}
