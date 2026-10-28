import { z } from 'zod'

// 地址长度上限（RFC 3986 建议实现方至少支持 8000，取宽松 2048 防止整段粘贴
// 把超大字符串写入 app_meta KV 与界面 title 属性；三层校验共用同一常量）。
export const FLASK_BASE_URL_MAX_LENGTH = 2_048

// 服务器地址属于公开配置：允许完整 HTTP(S) URL，拒绝内嵌用户名和密码。
// 导出供 Renderer 预检与 Main 配置解析共用同一规则，避免多处实现口径漂移。
export const flaskBaseUrlSchema = z
  .string()
  .trim()
  .max(FLASK_BASE_URL_MAX_LENGTH)
  .url()
  .refine(
    (value) => {
      const url = new URL(value)
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
    },
    { message: '请输入不含认证凭据的完整 HTTP 或 HTTPS 服务地址' }
  )

// 输出中的本地目录由 Main 派生；会话凭据通过系统安全存储单独管理。
export const appSettingsSchema = z
  .object({
    flaskBaseUrl: flaskBaseUrlSchema,
    localDataPath: z.string().min(1),
    autoCheckUpdates: z.boolean()
  })
  .strict()

// 仅两项公开配置可编辑；严格拒绝路径、模式或其他未知字段。
export const appSettingsUpdateInputSchema = z
  .object({
    flaskBaseUrl: flaskBaseUrlSchema,
    autoCheckUpdates: z.boolean()
  })
  .strict()

export type AppSettings = z.infer<typeof appSettingsSchema>
export type AppSettingsUpdateInput = z.infer<typeof appSettingsUpdateInputSchema>
