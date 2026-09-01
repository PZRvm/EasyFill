import { z } from 'zod'

export const contextUnitSchema = z.enum(['token', 'provider_unit'])

// 直接上下文能力是后续 Provider、容量计算和设置页共同消费的严格契约。
export const directProviderCapabilitiesSchema = z
  .object({
    structuredOutput: z.boolean(),
    textInput: z.boolean(),
    imageInput: z.boolean(),
    nativeFileInput: z.boolean(),
    supportedMimeTypes: z.array(z.string().min(1)),
    maxFilesPerRequest: z.number().int().positive().optional(),
    maxFileBytes: z.number().int().positive().optional(),
    maxContext: z.number().int().positive(),
    maxOutput: z.number().int().positive(),
    contextUnit: contextUnitSchema,
    supportsCancellation: z.boolean(),
    supportsTemporaryFileDelete: z.boolean(),
    authModes: z.array(z.enum(['api_key', 'service_token', 'delegated_user_token']))
  })
  .strict()

// 旧字段兼容层仅保留设置页仍在读取的 maxContextTokens；其余历史字段已随迁移删除。
export const providerCapabilitiesSchema = z
  .object({
    structuredOutput: z.boolean(),
    textInput: z.boolean(),
    imageInput: z.boolean(),
    nativeFileInput: z.boolean().optional(),
    supportedMimeTypes: z.array(z.string().min(1)).optional(),
    maxFilesPerRequest: z.number().int().positive().optional(),
    maxFileBytes: z.number().int().positive().optional(),
    maxContext: z.number().int().positive().optional(),
    maxOutput: z.number().int().positive().optional(),
    contextUnit: contextUnitSchema.optional(),
    supportsCancellation: z.boolean().optional(),
    supportsTemporaryFileDelete: z.boolean().optional(),
    maxContextTokens: z.number().int().positive().optional(),
    authModes: z.array(z.enum(['api_key', 'service_token', 'delegated_user_token']))
  })
  .strict()

// ProviderDescriptor 是可安全展示的脱敏信息，Schema 中不存在密钥和令牌字段。
export const providerDescriptorSchema = z
  .object({
    providerId: z.string().min(1),
    displayName: z.string().min(1),
    adapterVersion: z.string().min(1),
    capabilityVersion: z.string().min(1).optional(),
    modelId: z.string().min(1),
    capabilities: providerCapabilitiesSchema,
    health: z.enum(['unknown', 'healthy', 'degraded', 'unavailable']),
    authStatus: z.enum(['unknown', 'valid', 'expired', 'invalid']),
    checkedAt: z.string().datetime().optional()
  })
  .strict()

export const directProviderDescriptorSchema = providerDescriptorSchema
  .extend({
    capabilityVersion: z.string().min(1),
    capabilities: directProviderCapabilitiesSchema
  })
  .strict()

export type ContextUnit = z.infer<typeof contextUnitSchema>
export type DirectProviderCapabilities = z.infer<typeof directProviderCapabilitiesSchema>
export type ProviderCapabilities = z.infer<typeof providerCapabilitiesSchema>
export type ProviderDescriptor = z.infer<typeof providerDescriptorSchema>
export type DirectProviderDescriptor = z.infer<typeof directProviderDescriptorSchema>
