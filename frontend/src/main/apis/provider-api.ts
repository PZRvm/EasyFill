import { providerDescriptorSchema, type ProviderDescriptor } from '@shared/contracts/provider'
import { createEasyFillError } from '@shared/errors'
import type { BackendClient } from '../services/backend-client/client'

// Provider 域客户端封装【阶段 5 步骤 9】：GET /api/provider/status 的脱敏 Descriptor
// 拉取，以及启动检查消费的后端健康探测 GET /api/health。
//
// 健康探测归属后端整体状态域：阶段 5 未设独立 system-api 文件，暂驻本模块
// （easyfill-service.checkStartup 的 real 分派消费），如后续域扩展再行拆分。
//
// Descriptor 完整性说明：当前后端 /api/provider/status 仍是占位骨架（仅
// providerId/displayName/health/authStatus 四字段，providerId=unconfigured），
// 阶段 5 Provider 波次（步骤 7）按"超集字段增量追加"补全为完整 Descriptor。
// 客户端按完整契约（providerDescriptorSchema，strict）解析——字段缺失即抛
// PROVIDER_STATUS_INCOMPLETE，不编造能力数值（maxContext 等会进入容量语义，
// 伪造等于撒谎）。这与"未配置后端如实报错"的数据诚实原则一致。

/** Descriptor 解析失败的客户端侧错误码。 */
export const PROVIDER_STATUS_INCOMPLETE_CODE = 'PROVIDER_STATUS_INCOMPLETE'

/** Provider 域 API 对外形状。 */
export interface ProviderApi {
  /** GET /api/provider/status：拉取并校验完整脱敏 Descriptor。 */
  getStatus(): Promise<ProviderDescriptor>
  /**
   * GET /api/health 启动探测：信封 data.status === 'ok' 即健康（void 返回）。
   * 任何失败（传输层/信封失败/状态非 ok）抛结构化错误，由调用方如实展示。
   */
  probeHealth(): Promise<void>
}

export interface ProviderApiOptions {
  client: BackendClient
}

export function createProviderApi(options: ProviderApiOptions): ProviderApi {
  const { client } = options
  return {
    async getStatus(): Promise<ProviderDescriptor> {
      const data = await client.request<unknown>('/api/provider/status')
      // strict 解析：阶段 5 完整契约字段缺失（占位后端/未配置 Provider）如实失败。
      const parsed = providerDescriptorSchema.safeParse(data)
      if (!parsed.success) {
        throw createEasyFillError(
          PROVIDER_STATUS_INCOMPLETE_CODE,
          '后端返回的 Provider 状态缺少必需字段（可能尚未配置 Provider）',
          false
        )
      }
      return parsed.data
    },

    async probeHealth(): Promise<void> {
      const data = await client.request<{ status?: unknown }>('/api/health')
      if (data === null || typeof data !== 'object' || data.status !== 'ok') {
        throw createEasyFillError(
          'BACKEND_HEALTH_CHECK_FAILED',
          '后端健康检查未通过（data.status 非 ok）',
          true
        )
      }
    }
  }
}
