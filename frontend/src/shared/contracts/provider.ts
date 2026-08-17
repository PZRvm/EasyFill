import { z } from 'zod'

export const providerCapabilitiesSchema = z
  .object({
    structuredOutput: z.boolean(),
    textInput: z.boolean(),
    imageInput: z.boolean(),
    fileInput: z.boolean(),
    streaming: z.boolean(),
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
    modelId: z.string().min(1),
    capabilities: providerCapabilitiesSchema,
    health: z.enum(['unknown', 'healthy', 'degraded', 'unavailable']),
    authStatus: z.enum(['unknown', 'valid', 'expired', 'invalid']),
    checkedAt: z.string().datetime().optional()
  })
  .strict()

export type ProviderCapabilities = z.infer<typeof providerCapabilitiesSchema>
export type ProviderDescriptor = z.infer<typeof providerDescriptorSchema>
