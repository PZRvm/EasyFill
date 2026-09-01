import { z } from 'zod'

// Flask 服务地址校验：完整 URL 且仅允许 HTTP/HTTPS 协议（输出与更新输入共用）。
const flaskBaseUrlSchema = z
  .string()
  .url()
  .refine((value) => ['http:', 'https:'].includes(new URL(value).protocol), {
    message: 'Flask 服务地址仅支持 HTTP 或 HTTPS'
  })

// 设置输出契约（阶段 2 步骤 9 拆分冻结）：
// - flaskBaseUrl / autoCheckUpdates：客户端可编辑项，经 settings.update 持久；
// - localDataPath：由 Main 从真实数据根（库文件所在目录）派生的只读展示项，
//   绝不接受 Renderer 写入；Provider Secret 永远不进入 Renderer。
export const appSettingsSchema = z
  .object({
    flaskBaseUrl: flaskBaseUrlSchema,
    localDataPath: z.string().min(1),
    autoCheckUpdates: z.boolean()
  })
  .strict()

// 设置更新输入契约：仅两项可编辑设置；localDataPath 与任何路径字段都被严格模式拒绝。
export const appSettingsUpdateInputSchema = z
  .object({
    flaskBaseUrl: flaskBaseUrlSchema,
    autoCheckUpdates: z.boolean()
  })
  .strict()

export type AppSettings = z.infer<typeof appSettingsSchema>
export type AppSettingsUpdateInput = z.infer<typeof appSettingsUpdateInputSchema>
