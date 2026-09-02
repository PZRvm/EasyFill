import { z } from 'zod'

// 启动检查状态使用固定枚举，页面只负责展示，不根据错误文案推断服务健康度。
export const startupServiceStatusSchema = z.enum(['ready', 'degraded', 'failed'])

// 服务 ID 语义（阶段 2 步骤 9 与实现同步冻结）：
// - app-data：应用数据目录（可写探针）；
// - task-storage：任务存储（SQLite 打开与迁移结果）；
// - client-capability：本地客户端能力自检（分析引擎能力清单）；
// - remote-provider：远程 Flask / Provider 服务（阶段 4 前为脱敏 Mock 口径）。
// 旧知识库检索与过渡期命名已随契约双轨清零退役（负向断言见 contracts.test.ts）。
export const startupServiceIdSchema = z.enum([
  'app-data',
  'task-storage',
  'client-capability',
  'remote-provider'
])

export const startupServiceSchema = z
  .object({
    id: startupServiceIdSchema,
    label: z.string().min(1),
    status: startupServiceStatusSchema,
    message: z.string().min(1)
  })
  .strict()

export const startupCheckResultSchema = z
  .object({
    services: z.array(startupServiceSchema).length(4),
    canContinue: z.boolean(),
    checkedAt: z.string().datetime({ offset: true })
  })
  .strict()

export type StartupServiceStatus = z.infer<typeof startupServiceStatusSchema>
export type StartupServiceId = z.infer<typeof startupServiceIdSchema>
export type StartupService = z.infer<typeof startupServiceSchema>
export type StartupCheckResult = z.infer<typeof startupCheckResultSchema>
