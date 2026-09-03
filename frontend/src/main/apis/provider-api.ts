import { z } from 'zod'
import { providerDescriptorSchema, type ProviderDescriptor } from '@shared/contracts/provider'
import { createEasyFillError } from '@shared/errors'
import type { BackendClient } from '../services/backend-client/client'

// Provider 域客户端封装【阶段 5 步骤 9 传输封装 / 步骤 10 载荷映射】：
// GET /api/provider/status 的脱敏 Descriptor 拉取，以及启动检查消费的后端健康
// 探测 GET /api/health。
//
// 载荷映射【步骤 10 契约对表】（映射层边界与 task-api 相同：shared/contracts 冻结，
// 服务端形状差异在本文件收敛）：
// - 服务端 ProviderStatusData（步骤 7 冻结）为脱敏子集：超集字段（adapterVersion/
//   modelId/capabilities 等）仅激活时输出；capabilities 刻意不含 authModes 与
//   contextUnit（服务端"凭据类字样不进响应正文"的脱敏决策）；
// - 客户端 providerDescriptorSchema 要求 capabilities.authModes——映射层以空数组
//   呈现（服务端不披露 = 不宣称任何鉴权模式，非伪造能力）；contextUnit 为客户端
//   可选字段，缺省不补；能力数值（maxContext/maxOutput 等）只透传服务端事实，
//   数值非法（如未定稿的 0 占位）由客户端 strict 契约如实拒绝；
// - 未配置骨架（仅四字段）无法构成客户端完整 Descriptor：维持
//   PROVIDER_STATUS_INCOMPLETE 如实失败，不编造（数据诚实原则不变）。
//
// 健康探测归属后端整体状态域：阶段 5 未设独立 system-api 文件，暂驻本模块
// （easyfill-service.checkStartup 的 real 分派消费），如后续域扩展再行拆分。

/** Descriptor 解析失败的客户端侧错误码。 */
export const PROVIDER_STATUS_INCOMPLETE_CODE = 'PROVIDER_STATUS_INCOMPLETE'

/** 服务端 ProviderStatusData 形状（步骤 7 冻结：camelCase 脱敏子集，extra=forbid）。 */
const serverProviderStatusSchema = z
  .object({
    providerId: z.string().min(1),
    displayName: z.string().min(1),
    health: z.enum(['unknown', 'healthy', 'degraded', 'unavailable']),
    authStatus: z.enum(['unknown', 'valid', 'expired', 'invalid']),
    adapterVersion: z.string().min(1).nullable().optional(),
    capabilityVersion: z.string().min(1).nullable().optional(),
    modelId: z.string().min(1).nullable().optional(),
    checkedAt: z.string().min(1).nullable().optional(),
    capabilities: z
      .object({
        structuredOutput: z.boolean(),
        textInput: z.boolean(),
        imageInput: z.boolean(),
        nativeFileInput: z.boolean(),
        supportedMimeTypes: z.array(z.string().min(1)),
        maxFilesPerRequest: z.number().int().positive().nullable().optional(),
        maxFileBytes: z.number().int().positive().nullable().optional(),
        maxContext: z.number().int().nonnegative(),
        maxOutput: z.number().int().nonnegative(),
        supportsCancellation: z.boolean(),
        supportsTemporaryFileDelete: z.boolean()
      })
      .strict()
      .nullable()
      .optional()
  })
  .strict()

/** naive 北京墙钟 ISO → 带 +08:00 偏移（与 auth-api 的会话时间归一同口径）。 */
function withBeijingOffset(iso: string): string {
  if (/[+-]\d{2}:\d{2}$/.test(iso) || iso.endsWith('Z')) return iso
  return `${iso}+08:00`
}

/**
 * 服务端脱敏子集 → 客户端完整 Descriptor：
 * 超集字段缺失（未配置骨架/半激活）抛 PROVIDER_STATUS_INCOMPLETE；
 * authModes 以空数组呈现（服务端不披露鉴权模式，见模块注释）。
 */
function mapServerStatus(server: z.infer<typeof serverProviderStatusSchema>): ProviderDescriptor {
  const incomplete = (): never => {
    throw createEasyFillError(
      PROVIDER_STATUS_INCOMPLETE_CODE,
      '后端返回的 Provider 状态缺少必需字段（可能尚未配置 Provider）',
      false
    )
  }
  if (
    !server.adapterVersion ||
    !server.modelId ||
    !server.capabilities ||
    server.capabilities.maxContext <= 0 ||
    server.capabilities.maxOutput <= 0
  ) {
    // 未配置骨架或能力未定稿（0 占位）：无法构成客户端完整 Descriptor，如实失败
    incomplete()
  }
  // 守卫之后窄化为非空（incomplete() 返回 never，TS 沿分支收窄）
  const capabilities = server.capabilities!
  return providerDescriptorSchema.parse({
    providerId: server.providerId,
    displayName: server.displayName,
    adapterVersion: server.adapterVersion,
    ...(server.capabilityVersion ? { capabilityVersion: server.capabilityVersion } : {}),
    modelId: server.modelId,
    capabilities: {
      structuredOutput: capabilities.structuredOutput,
      textInput: capabilities.textInput,
      imageInput: capabilities.imageInput,
      nativeFileInput: capabilities.nativeFileInput,
      supportedMimeTypes: capabilities.supportedMimeTypes,
      ...(capabilities.maxFilesPerRequest !== null && capabilities.maxFilesPerRequest !== undefined
        ? { maxFilesPerRequest: capabilities.maxFilesPerRequest }
        : {}),
      ...(capabilities.maxFileBytes !== null && capabilities.maxFileBytes !== undefined
        ? { maxFileBytes: capabilities.maxFileBytes }
        : {}),
      maxContext: capabilities.maxContext,
      maxOutput: capabilities.maxOutput,
      supportsCancellation: capabilities.supportsCancellation,
      supportsTemporaryFileDelete: capabilities.supportsTemporaryFileDelete,
      // 服务端脱敏不披露鉴权模式：空数组 = 不宣称任何模式（不伪造 api_key 等）
      authModes: []
    },
    health: server.health,
    authStatus: server.authStatus,
    // 服务端 checkedAt 为北京墙钟 naive ISO：统一补 +08:00 偏移满足客户端契约
    //（已带偏移/Z 后缀的原样保留）；null/缺省不携带（客户端可选字段）。
    ...(server.checkedAt ? { checkedAt: withBeijingOffset(server.checkedAt) } : {})
  })
}

/** Provider 域 API 对外形状。 */
export interface ProviderApi {
  /** GET /api/provider/status：拉取脱敏子集并映射为客户端完整 Descriptor。 */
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
      // 服务端形状解析（脱敏子集）后再映射为客户端契约形状
      const parsed = serverProviderStatusSchema.safeParse(data)
      if (!parsed.success) {
        throw createEasyFillError(
          PROVIDER_STATUS_INCOMPLETE_CODE,
          '后端返回的 Provider 状态缺少必需字段（可能尚未配置 Provider）',
          false
        )
      }
      return mapServerStatus(parsed.data)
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
