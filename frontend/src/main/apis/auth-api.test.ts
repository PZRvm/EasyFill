import { describe, expect, it, vi } from 'vitest'
import type { RegisterInput } from '@shared/contracts/auth'
import { createAuthApi } from './auth-api'
import type { BackendClient } from '../services/backend-client/client'
import type { CredentialStore } from '../services/backend-client/credential-store'

// auth-api 单元测试【阶段 5 步骤 9 传输封装 / 步骤 10 契约对表修正】：
// 端点路径/方法/匿名语义、请求体只携带 login_name + password（后端 extra=forbid）、
// TokenData（{ token, expires_at }）解析与客户端 Session 构造（JWT sub 取用户 ID、
// 北京墙钟 naive 时间补 +08:00、登录显示名如实回落登录名）、Token 经
// credential-store 保存与清除。BackendClient 用桩替换，只验证 auth-api 编排逻辑。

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

/** 构造 HS256 形态的 JWT 文本（签名段任意；payload 按 base64url 编码）。 */
function fakeJwt(sub: string): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub, token_id: 'tok-1' })}.sig`
}

const registerInput: RegisterInput = {
  account: 'demo@easyfill.local',
  displayName: '演示用户',
  password: 'password123',
  confirmPassword: 'password123',
  acceptedTerms: true
}

describe('auth-api 请求契约', () => {
  it('register：POST /api/auth/register（匿名），请求体只携带 login_name + password，Token 落 credential-store', async () => {
    const { client, request } = stubClient()
    const { store, savedToken } = memoryStore()
    request.mockResolvedValue({
      token: fakeJwt('user-backend-1'),
      expires_at: '2026-09-05T00:00:00'
    })

    const session = await createAuthApi({ client, credentialStore: store }).register(registerInput)

    expect(request).toHaveBeenCalledWith('/api/auth/register', {
      method: 'POST',
      auth: false,
      body: expect.any(String)
    })
    const body = JSON.parse(request.mock.calls[0]?.[1]?.body as string) as Record<string, unknown>
    // 后端 RegisterData extra=forbid：多余键（confirmPassword/displayName/acceptedTerms）一律 400，
    // 客户端字段在映射层收敛为 login_name + password 两键。
    expect(Object.keys(body).sort()).toEqual(['login_name', 'password'])
    expect(body).toEqual({ login_name: 'demo@easyfill.local', password: 'password123' })
    expect(savedToken()).toBeDefined()
    // Session 构造：user.id 取 JWT sub，注册路径保留提交的显示名，expires_at 补 +08:00
    expect(session.user).toEqual({
      id: 'user-backend-1',
      account: 'demo@easyfill.local',
      displayName: '演示用户'
    })
    expect(session.expiresAt).toBe('2026-09-05T00:00:00+08:00')
  })

  it('login：POST /api/auth/login（匿名），成功后保存 Token；显示名如实回落为登录名', async () => {
    const { client, request } = stubClient()
    const { store, savedToken } = memoryStore()
    request.mockResolvedValue({
      token: fakeJwt('user-backend-2'),
      expires_at: '2026-09-05T00:00:00'
    })

    const session = await createAuthApi({ client, credentialStore: store }).login({
      account: 'demo@easyfill.local',
      password: 'password123'
    })

    expect(request).toHaveBeenCalledWith('/api/auth/login', {
      method: 'POST',
      auth: false,
      body: JSON.stringify({ login_name: 'demo@easyfill.local', password: 'password123' })
    })
    expect(savedToken()).toBeDefined()
    // 后端无资料回传端点：登录路径不伪造显示名，回落为登录名
    expect(session.user).toEqual({
      id: 'user-backend-2',
      account: 'demo@easyfill.local',
      displayName: 'demo@easyfill.local'
    })
  })
})

describe('auth-api 会话构造防御', () => {
  it('expires_at 已带时区后缀：原样保留不重复补偏移', async () => {
    const { client, request } = stubClient()
    const { store } = memoryStore()
    request.mockResolvedValue({ token: fakeJwt('u1'), expires_at: '2026-09-05T00:00:00+08:00' })
    const session = await createAuthApi({ client, credentialStore: store }).login({
      account: 'demo@easyfill.local',
      password: 'password123'
    })
    expect(session.expiresAt).toBe('2026-09-05T00:00:00+08:00')
  })

  it('令牌非三段 JWT 形态：构造会话失败抛结构化错误，不保存凭据', async () => {
    const { client, request } = stubClient()
    const { store, savedToken } = memoryStore()
    request.mockResolvedValue({ token: 'not-a-jwt', expires_at: '2026-09-05T00:00:00' })
    await expect(
      createAuthApi({ client, credentialStore: store }).login({
        account: 'demo@easyfill.local',
        password: 'password123'
      })
    ).rejects.toMatchObject({ code: 'BACKEND_UNEXPECTED_RESPONSE' })
    expect(savedToken()).toBe(null)
  })

  it('响应载荷缺少 token 字段：按契约解析失败抛出，不保存任何凭据', async () => {
    const { client, request } = stubClient()
    const { store, savedToken } = memoryStore()
    request.mockResolvedValue({ expires_at: '2026-09-05T00:00:00' })
    await expect(
      createAuthApi({ client, credentialStore: store }).login({
        account: 'demo@easyfill.local',
        password: 'password123'
      })
    ).rejects.toThrow()
    expect(savedToken()).toBe(null)
  })
})

describe('auth-api 登出', () => {
  it('logout：POST /api/auth/logout（默认携带鉴权头语义），成功后清除本地 Token', async () => {
    const { client, request } = stubClient()
    const { store, savedToken } = memoryStore()
    const api = createAuthApi({ client, credentialStore: store })
    request.mockResolvedValue({ token: fakeJwt('u1'), expires_at: '2026-09-05T00:00:00' })
    await api.login({ account: 'demo@easyfill.local', password: 'password123' })
    expect(savedToken()).toBeDefined()

    // logout 的返回值不消费，任意信封 data 即可。
    request.mockResolvedValue({ revoked: true })
    await api.logout()

    // logout 未显式传 auth:false——由 BackendClient 默认附加 Bearer 头。
    expect(request).toHaveBeenLastCalledWith('/api/auth/logout', { method: 'POST' })
    expect(savedToken()).toBe(null)
  })

  it('logout 后端失败：错误原样抛出，本地 Token 不被清除（由调用方决定强制清理）', async () => {
    const { client, request } = stubClient()
    const { store, savedToken } = memoryStore()
    const api = createAuthApi({ client, credentialStore: store })
    request.mockResolvedValue({ token: fakeJwt('u1'), expires_at: '2026-09-05T00:00:00' })
    await api.login({ account: 'demo@easyfill.local', password: 'password123' })
    const token = savedToken()

    request.mockRejectedValue({ code: 'BACKEND_UNREACHABLE', message: '无法连接', retryable: true })
    await expect(api.logout()).rejects.toMatchObject({ code: 'BACKEND_UNREACHABLE' })
    expect(savedToken()).toBe(token)
  })
})
