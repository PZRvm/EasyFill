import { describe, expect, it, vi } from 'vitest'
import type { RegisterInput, Session } from '@shared/contracts/auth'
import { createAuthApi } from './auth-api'
import type { BackendClient } from '../services/backend-client/client'
import type { CredentialStore } from '../services/backend-client/credential-store'

// auth-api 单元测试：端点路径/方法/鉴权头语义、Token 经 credential-store 保存与清除、
// 响应载荷按客户端冻结假设（{ token, session }）解析。BackendClient 用桩替换，
// 只验证 auth-api 自身的编排逻辑。

/** 记录请求参数的客户端桩。 */
function stubClient(): { client: BackendClient; request: ReturnType<typeof vi.fn> } {
  const request = vi.fn().mockResolvedValue(undefined)
  return { client: { request } as unknown as BackendClient, request }
}

/** 内存版凭据存储桩。 */
function memoryStore(): { store: CredentialStore; savedToken: () => string | null } {
  let token: string | null = null
  const store: CredentialStore = {
    isEncryptionAvailable: async () => true,
    saveToken: async (value: string) => {
      token = value
    },
    loadToken: async () => token,
    clearToken: async () => {
      token = null
    }
  }
  return {
    store,
    savedToken: () => token
  }
}

const sessionPayload: Session = {
  user: { id: 'user-1', account: 'demo@easyfill.local', displayName: '演示用户' },
  authenticatedAt: '2026-09-03T00:00:00.000Z',
  expiresAt: '2026-09-04T00:00:00.000Z'
}

const registerInput: RegisterInput = {
  account: 'demo@easyfill.local',
  displayName: '演示用户',
  password: 'password123',
  confirmPassword: 'password123',
  acceptedTerms: true
}

describe('auth-api', () => {
  it('register：POST /api/auth/register（匿名），不发 confirmPassword，Token 落 credential-store', async () => {
    const { client, request } = stubClient()
    const { store, savedToken } = memoryStore()
    request.mockResolvedValue({ token: 'jwt-register-1', session: sessionPayload })

    const session = await createAuthApi({ client, credentialStore: store }).register(registerInput)

    expect(request).toHaveBeenCalledWith('/api/auth/register', {
      method: 'POST',
      auth: false,
      body: expect.any(String)
    })
    const body = JSON.parse(request.mock.calls[0]?.[1]?.body as string) as Record<string, unknown>
    // confirmPassword 是客户端双重输入校验，不随请求发送；其余语义字段完整上送。
    expect(body).not.toHaveProperty('confirmPassword')
    expect(body).toMatchObject({
      account: 'demo@easyfill.local',
      displayName: '演示用户',
      password: 'password123',
      acceptedTerms: true
    })
    expect(savedToken()).toBe('jwt-register-1')
    expect(session).toEqual(sessionPayload)
  })

  it('login：POST /api/auth/login（匿名），成功后保存 Token 并返回 Session', async () => {
    const { client, request } = stubClient()
    const { store, savedToken } = memoryStore()
    request.mockResolvedValue({ token: 'jwt-login-1', session: sessionPayload })

    const session = await createAuthApi({ client, credentialStore: store }).login({
      account: 'demo@easyfill.local',
      password: 'password123'
    })

    expect(request).toHaveBeenCalledWith('/api/auth/login', {
      method: 'POST',
      auth: false,
      body: JSON.stringify({ account: 'demo@easyfill.local', password: 'password123' })
    })
    expect(savedToken()).toBe('jwt-login-1')
    expect(session).toEqual(sessionPayload)
  })

  it('logout：POST /api/auth/logout（默认携带鉴权头语义），成功后清除本地 Token', async () => {
    const { client, request } = stubClient()
    const { store, savedToken } = memoryStore()
    const api = createAuthApi({ client, credentialStore: store })
    request.mockResolvedValue({ token: 'jwt-login-1', session: sessionPayload })
    await api.login({ account: 'demo@easyfill.local', password: 'password123' })
    expect(savedToken()).toBe('jwt-login-1')

    // logout 的返回值不消费，任意信封 data 即可。
    request.mockResolvedValue({ loggedOut: true })
    await api.logout()

    // logout 未显式传 auth:false——由 BackendClient 默认附加 Bearer 头。
    expect(request).toHaveBeenLastCalledWith('/api/auth/logout', { method: 'POST' })
    expect(savedToken()).toBe(null)
  })

  it('logout 后端失败：错误原样抛出，本地 Token 不被清除（由调用方决定是否强制清理）', async () => {
    const { client, request } = stubClient()
    const { store, savedToken } = memoryStore()
    const api = createAuthApi({ client, credentialStore: store })
    request.mockResolvedValue({ token: 'jwt-login-1', session: sessionPayload })
    await api.login({ account: 'demo@easyfill.local', password: 'password123' })

    request.mockRejectedValue({ code: 'AUTH_REQUIRED', message: '请先登录', retryable: false })
    await expect(api.logout()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    expect(savedToken()).toBe('jwt-login-1')
  })

  it('响应载荷缺少 token 字段：按契约解析失败抛出，不保存任何凭据', async () => {
    const { client, request } = stubClient()
    const { store, savedToken } = memoryStore()
    request.mockResolvedValue({ session: sessionPayload })

    await expect(
      createAuthApi({ client, credentialStore: store }).login({
        account: 'demo@easyfill.local',
        password: 'password123'
      })
    ).rejects.toThrow()
    expect(savedToken()).toBe(null)
  })
})
