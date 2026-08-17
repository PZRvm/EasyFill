import { z } from 'zod'

// 设置 DTO 仅包含客户端可编辑项，Provider Secret 永远不进入 Renderer。
export const appSettingsSchema = z
  .object({
    flaskBaseUrl: z
      .string()
      .url()
      .refine((value) => ['http:', 'https:'].includes(new URL(value).protocol), {
        message: 'Flask 服务地址仅支持 HTTP 或 HTTPS'
      }),
    localDataPath: z.string().min(1),
    autoCheckUpdates: z.boolean()
  })
  .strict()

export type AppSettings = z.infer<typeof appSettingsSchema>
