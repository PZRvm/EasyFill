import { z } from 'zod'
import {
  type LoginInput,
  type RegisterInput,
  sessionSchema,
  type Session
} from '@shared/contracts/auth'
import { createEasyFillError } from '@shared/errors'
import { nowCstIso } from '../database'
import type { BackendClient } from '../services/backend-client/client'
import type { CredentialStore } from '../services/backend-client/credential-store'

// 鉴权域客户端封装【阶段 5 步骤 9 传输封装 / 步骤 10 契约对表修正】：
// register / login / logout 的传输细节（路径、鉴权头、信封解析、Token 读写）收敛于此。
//
// 实际后端契约（backend/src/api/auth/schema.py 步骤 3 冻结，与步骤 9 的客户端侧
// 假设不同、按其注释约定在步骤 10 修正）：
// - 请求体只允许 login_name + password 两键（extra=forbid：displayName /
//   acceptedTerms 等多余键一律 400 拒绝，客户端字段在发送前映射为 login_name）；
// - 成功载荷 data = { token, expires_at }——服务端不回传 Session/User 结构，
//   客户端 Session 由本层构造：user.id 取 JWT sub 声明，account/displayName 取
//   提交值（登录时后端无显示名可回传，displayName 如实回落为登录名），
//   authenticatedAt 为客户端建立会话时间，expires_at 为北京墙钟 naive ISO，
//   统一补 +08:00 偏移以满足 sessionSchema 的 offset 约束。

/** register / login 成功载荷（服务端 TokenData 冻结形状）。 */
const tokenDataSchema = z
  .object({
    token: z.string().min(1),
    expires_at: z.string().min(1)
  })
  .strict()

/** 鉴权域 API 对外形状。 */
export interface AuthApi {
  /** 注册并建立会话：成功后 Token 经 credential-store 加密保存，返回脱敏 Session。 */
  register(input: RegisterInput): Promise<Session>
  /** 登录并建立会话：Token 保存语义同 register。 */
  login(input: LoginInput): Promise<Session>
  /** 退出：请求后端撤销会话，成功后清除本地 Token；后端失败原样抛出（Token 保留，由调用方决定强制清理）。 */
  logout(): Promise<void>
}

export interface AuthApiOptions {
  client: BackendClient
  credentialStore: CredentialStore
}

/**
 * 解析 JWT payload 的 sub 声明（base64url 段直读，不做签名校验——签名校验由
 * 服务端在每个请求的 require_auth 完成；此处只为取得本地归属用的用户 ID）。
 * 形状非法即抛结构化错误，不把半解析的令牌当有效会话。
 */
function userIdFromToken(token: string): string {
  const segments = token.split('.')
  if (segments.length !== 3) {
    throw createEasyFillError('BACKEND_UNEXPECTED_RESPONSE', '后端返回的会话令牌格式无效', false)
  }
  let payload: unknown
  try {
    payload = JSON.parse(Buffer.from(segments[1] as string, 'base64url').toString('utf8'))
  } catch {
    throw createEasyFillError('BACKEND_UNEXPECTED_RESPONSE', '后端返回的会话令牌格式无效', false)
  }
  const sub = (payload as { sub?: unknown }).sub
  if (typeof sub !== 'string' || sub.length === 0) {
    throw createEasyFillError('BACKEND_UNEXPECTED_RESPONSE', '会话令牌缺少用户标识', false)
  }
  return sub
}

/**
 * 服务端 expires_at（北京墙钟 naive ISO）→ sessionSchema 要求的带偏移时间串：
 * 已带偏移/Z 后缀的原样保留，naive 串统一补 +08:00（与服务端全库北京时间口径一致）。
 */
function withBeijingOffset(expiresAt: string): string {
  if (/[+-]\d{2}:\d{2}$/.test(expiresAt) || expiresAt.endsWith('Z')) return expiresAt
  return `${expiresAt}+08:00`
}

/** 由服务端 TokenData + 本次提交值构造客户端 Session（形状经 sessionSchema 终检）。 */
function buildSession(
  data: z.infer<typeof tokenDataSchema>,
  user: { account: string; displayName: string }
): Session {
  return sessionSchema.parse({
    user: {
      id: userIdFromToken(data.token),
      account: user.account,
      displayName: user.displayName
    },
    authenticatedAt: nowCstIso(),
    expiresAt: withBeijingOffset(data.expires_at)
  })
}

export function createAuthApi(options: AuthApiOptions): AuthApi {
  const { client, credentialStore } = options
  return {
    async register(input: RegisterInput): Promise<Session> {
      // confirmPassword/acceptedTerms 是客户端双重输入校验（registerInputSchema 已
      // 保证），displayName 服务端不接收——请求体只发 login_name + password 两键。
      const data = await client.request<unknown>('/api/auth/register', {
        method: 'POST',
        auth: false,
        body: JSON.stringify({ login_name: input.account, password: input.password })
      })
      const parsed = tokenDataSchema.parse(data)
      // 先构造并校验 Session（JWT sub 解析等），成功才保存 Token——
      // 半可信令牌（载荷缺 sub 等）不落 credential-store。
      const session = buildSession(parsed, {
        account: input.account,
        displayName: input.displayName
      })
      await credentialStore.saveToken(parsed.token)
      return session
    },

    async login(input: LoginInput): Promise<Session> {
      const data = await client.request<unknown>('/api/auth/login', {
        method: 'POST',
        auth: false,
        body: JSON.stringify({ login_name: input.account, password: input.password })
      })
      const parsed = tokenDataSchema.parse(data)
      // 登录路径服务端不回传显示名：如实回落为登录名，不伪造资料；
      // Session 校验成功才保存 Token（同 register 的顺序约束）。
      const session = buildSession(parsed, { account: input.account, displayName: input.account })
      await credentialStore.saveToken(parsed.token)
      return session
    },

    async logout(): Promise<void> {
      // 携带当前 Token 请求撤销；仅在后端确认成功后清除本地 Token，失败语义由调用方处置。
      await client.request('/api/auth/logout', { method: 'POST' })
      await credentialStore.clearToken()
    }
  }
}
