import { z } from 'zod'
import {
  sessionSchema,
  type LoginInput,
  type RegisterInput,
  type Session
} from '@shared/contracts/auth'
import type { BackendClient } from '../services/backend-client/client'
import type { CredentialStore } from '../services/backend-client/credential-store'

// 鉴权域客户端封装【阶段 5 步骤 9】：register / login / logout 的传输细节（路径、
// 鉴权头、信封解析、Token 读写）收敛于此；easyfill-service 的注册/登录真实化接线
// 属步骤 10，本文件只交付可独立单测的封装函数。
//
// 响应载荷契约（客户端侧冻结假设，与后端 auth 波次（步骤 3）对表后如有出入在步骤 10 修正）：
// { "token": "<JWT>", "session": { "user": {...}, "authenticatedAt", "expiresAt" } }
// session 子结构复用 shared/contracts/auth 的 sessionSchema，Renderer 拿到的 Session 形状不变。

const authSessionDataSchema = z
  .object({
    token: z.string().min(1),
    session: sessionSchema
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

export function createAuthApi(options: AuthApiOptions): AuthApi {
  const { client, credentialStore } = options
  return {
    async register(input: RegisterInput): Promise<Session> {
      // confirmPassword 是客户端双重输入校验（registerInputSchema 已保证一致），
      // 服务端不需要重复字段，不随请求发送。
      const data = await client.request<unknown>('/api/auth/register', {
        method: 'POST',
        auth: false,
        body: JSON.stringify({
          account: input.account,
          displayName: input.displayName,
          password: input.password,
          acceptedTerms: input.acceptedTerms
        })
      })
      const parsed = authSessionDataSchema.parse(data)
      await credentialStore.saveToken(parsed.token)
      return parsed.session
    },

    async login(input: LoginInput): Promise<Session> {
      const data = await client.request<unknown>('/api/auth/login', {
        method: 'POST',
        auth: false,
        body: JSON.stringify({ account: input.account, password: input.password })
      })
      const parsed = authSessionDataSchema.parse(data)
      await credentialStore.saveToken(parsed.token)
      return parsed.session
    },

    async logout(): Promise<void> {
      // 携带当前 Token 请求撤销；仅在后端确认成功后清除本地 Token，失败语义由调用方处置。
      await client.request('/api/auth/logout', { method: 'POST' })
      await credentialStore.clearToken()
    }
  }
}
