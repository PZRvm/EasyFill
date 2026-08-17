import { z } from 'zod'

// 启动检查状态使用固定枚举，页面只负责展示，不根据错误文案推断服务健康度。
export const startupServiceStatusSchema = z.enum(['ready', 'degraded', 'failed'])

export const startupServiceSchema = z
  .object({
    id: z.enum(['app-data', 'local-service', 'search-index', 'remote-provider']),
    label: z.string().min(1),
    status: startupServiceStatusSchema,
    message: z.string().min(1)
  })
  .strict()

export const startupCheckResultSchema = z
  .object({
    services: z.array(startupServiceSchema).length(4),
    canContinue: z.boolean(),
    checkedAt: z.string().datetime()
  })
  .strict()

export type StartupServiceStatus = z.infer<typeof startupServiceStatusSchema>
export type StartupService = z.infer<typeof startupServiceSchema>
export type StartupCheckResult = z.infer<typeof startupCheckResultSchema>
