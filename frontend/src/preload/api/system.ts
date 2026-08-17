import type { StartupCheckResult } from '@shared/contracts/startup'
import type { SystemDiagnostics } from '@shared/contracts/system'
import { IPC_CHANNELS } from '@shared/ipc-channels'
import { invokeEasyFill } from './invoke'

// 启动检查只暴露只读方法，Renderer 无法修改 Main 中的 Mock 场景。
export const systemApi = Object.freeze({
  checkStartup: (): Promise<StartupCheckResult> => invokeEasyFill(IPC_CHANNELS.system.checkStartup),
  getDiagnostics: (): Promise<SystemDiagnostics> =>
    invokeEasyFill(IPC_CHANNELS.system.getDiagnostics),
  exportDiagnostics: (): Promise<string> => invokeEasyFill(IPC_CHANNELS.system.exportDiagnostics),
  // 剪贴板写入交由 Main 执行，避免 Renderer 请求浏览器权限后被安全策略拒绝。
  copyText: (text: string): Promise<void> => invokeEasyFill(IPC_CHANNELS.system.copyText, { text })
})
