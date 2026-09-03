import { z } from 'zod'

// Flask 服务地址校验：完整 URL 且仅允许 HTTP/HTTPS 协议（输出与更新输入共用）。
const flaskBaseUrlSchema = z
  .string()
  .url()
  .refine((value) => ['http:', 'https:'].includes(new URL(value).protocol), {
    message: 'Flask 服务地址仅支持 HTTP 或 HTTPS'
  })

// 后端连接模式【阶段 5 契约冻结（3.10 / 波次 1 裁决）】：
// - 'mock'（默认）：全部域使用内置 Mock（分析引擎、会话与 Provider 夹具），Main 不发任何 HTTP 请求；
// - 'real'：经 main/services/backend-client/ 连接 flaskBaseUrl 指向的真实 Flask 后端
//   （Provider 状态与启动检查真实探测；任务/鉴权链路自步骤 10 起逐步接入）。
export const backendConnectionSchema = z.enum(['mock', 'real'])

// 设置输出契约（阶段 2 步骤 9 拆分冻结；阶段 5 步骤 9 增补 backendConnection）：
// - flaskBaseUrl / backendConnection / autoCheckUpdates：客户端可编辑项，经 settings.update 持久；
// - localDataPath：由 Main 从真实数据根（库文件所在目录）派生的只读展示项，
//   绝不接受 Renderer 写入；Provider Secret 永远不进入 Renderer。
// real 模式下 flaskBaseUrl 才被真实消费（backend-client 发起请求），但契约层两种模式
// 下均为必填，保证随时切换模式即可用。
// 会话 Token 不属于设置域，经 credential-store（Electron safeStorage）保存，不落 settings。
export const appSettingsSchema = z
  .object({
    flaskBaseUrl: flaskBaseUrlSchema,
    backendConnection: backendConnectionSchema,
    localDataPath: z.string().min(1),
    autoCheckUpdates: z.boolean()
  })
  .strict()

// 设置更新输入契约：仅三项可编辑设置；localDataPath 与任何路径字段都被严格模式拒绝。
export const appSettingsUpdateInputSchema = z
  .object({
    flaskBaseUrl: flaskBaseUrlSchema,
    backendConnection: backendConnectionSchema,
    autoCheckUpdates: z.boolean()
  })
  .strict()

export type BackendConnection = z.infer<typeof backendConnectionSchema>
export type AppSettings = z.infer<typeof appSettingsSchema>
export type AppSettingsUpdateInput = z.infer<typeof appSettingsUpdateInputSchema>
