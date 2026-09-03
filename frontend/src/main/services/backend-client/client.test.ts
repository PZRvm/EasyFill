import { describe, expect, it, vi } from 'vitest'
import { BackendClient, type BackendRequestLogEntry } from './client'

// BackendClient 单元测试：统一信封解析（成功/失败/非 JSON）、X-Request-ID 透传日志、
// 超时与有限重试（仅 retryable）与鉴权头注入。fetch 全部为手写桩（仓库未引入 msw），
// 不发任何真实网络请求。

/** 构造 JSON 响应桩（信封体由用例自行拼装，保持与服务端真实输出同构）。 */
function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  })
}

/** 成功信封：{ data, error: null, request_id }。 */
function okEnvelope(data: unknown, requestId = 'req_ok'): object {
  return { data, error: null, request_id: requestId }
}

/** 失败信封：{ data: null, error: { code, message, retryable }, request_id }。 */
function errEnvelope(
  code: string,
  message: string,
  retryable: boolean,
  requestId = 'req_err'
): object {
  return { data: null, error: { code, message, retryable }, request_id: requestId }
}

/** 组装被测客户端与捕获桩：重试退避清零，日志进数组便于断言。 */
function createClient(overrides: { maxRetries?: number } = {}): {
  client: BackendClient
  fetchMock: ReturnType<typeof vi.fn>
  logs: BackendRequestLogEntry[]
} {
  const fetchMock = vi.fn()
  const logs: BackendRequestLogEntry[] = []
  const client = new BackendClient({
    baseUrl: 'http://127.0.0.1:5999',
    fetch: fetchMock as unknown as typeof globalThis.fetch,
    retryDelayMs: 0,
    log: (entry) => logs.push(entry),
    maxRetries: overrides.maxRetries
  })
  return { client, fetchMock, logs }
}

describe('BackendClient 信封解析', () => {
  it('成功信封：返回 data，X-Request-ID 从响应头透传进日志', async () => {
    const { client, fetchMock, logs } = createClient()
    fetchMock.mockResolvedValue(
      jsonResponse(okEnvelope({ status: 'ok' }), 200, { 'X-Request-ID': 'req_header_1' })
    )

    const data = await client.request<{ status: string }>('/api/health')

    expect(data).toEqual({ status: 'ok' })
    // 请求 URL = baseUrl（去尾斜杠）+ 绝对路径。
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://127.0.0.1:5999/api/health')
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({
      method: 'GET',
      path: '/api/health',
      status: 200,
      requestId: 'req_header_1',
      attempt: 1,
      outcome: 'success'
    })
  })

  it('失败信封（HTTP 401）：抛结构化错误，服务端错误码与 requestId 原样透传', async () => {
    const { client, fetchMock } = createClient()
    fetchMock.mockResolvedValue(
      jsonResponse(errEnvelope('TOKEN_EXPIRED', '登录状态已过期', false, 'req_auth_1'), 401)
    )

    await expect(client.request('/api/tasks')).rejects.toMatchObject({
      code: 'TOKEN_EXPIRED',
      message: '登录状态已过期',
      retryable: false,
      requestId: 'req_auth_1'
    })
  })

  it('失败信封 details：标量字段透传，嵌套结构丢弃（不把任意服务端结构跨层外带）', async () => {
    const { client, fetchMock } = createClient()
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          data: null,
          error: {
            code: 'FILE_UNSUPPORTED',
            message: '存在不支持的文件类型',
            retryable: false,
            details: { fileName: 'a.exe', nested: { deep: true } }
          },
          request_id: 'req_file_1'
        },
        400
      )
    )

    await expect(client.request('/api/tasks/t1/files', { method: 'POST' })).rejects.toMatchObject({
      code: 'FILE_UNSUPPORTED',
      details: { fileName: 'a.exe' }
    })
  })

  it('非 JSON 的 2xx 响应：BACKEND_UNEXPECTED_RESPONSE 且不可重试（单次尝试）', async () => {
    const { client, fetchMock } = createClient({ maxRetries: 2 })
    fetchMock.mockResolvedValue(new Response('OK', { status: 200 }))

    await expect(client.request('/api/health')).rejects.toMatchObject({
      code: 'BACKEND_UNEXPECTED_RESPONSE',
      retryable: false
    })
    // 非 retryable：立即抛出，不消耗重试预算。
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('JSON 但非信封形状（缺 data/error 键）：同样按不可解析响应处理', async () => {
    const { client, fetchMock } = createClient()
    fetchMock.mockResolvedValue(jsonResponse({ hello: 'world' }))

    await expect(client.request('/api/health')).rejects.toMatchObject({
      code: 'BACKEND_UNEXPECTED_RESPONSE'
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('信封声称成功但 HTTP 非 2xx：按异常形态上报（不静默当成功）', async () => {
    const { client, fetchMock } = createClient()
    fetchMock.mockResolvedValue(jsonResponse(okEnvelope({ status: 'ok' }), 502))

    await expect(client.request('/api/health')).rejects.toMatchObject({
      code: 'BACKEND_UNEXPECTED_RESPONSE',
      retryable: false
    })
  })
})

describe('BackendClient 超时与有限重试（仅 retryable）', () => {
  it('超时：AbortController 触发后抛 BACKEND_TIMEOUT（retryable），按上限重试后放弃', async () => {
    const { client, fetchMock } = createClient({ maxRetries: 1 })
    // 永不主动 resolve 的 fetch：只在 abort 信号触发时以 AbortError 拒绝。
    fetchMock.mockImplementation(
      (_url: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('This operation was aborted', 'AbortError'))
          })
        })
    )

    await expect(client.request('/api/health', { timeoutMs: 20 })).rejects.toMatchObject({
      code: 'BACKEND_TIMEOUT',
      retryable: true
    })
    // 首次尝试 + 1 次重试后如实失败。
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('连接层失败：BACKEND_UNREACHABLE（retryable）且遵守重试上限', async () => {
    const { client, fetchMock } = createClient({ maxRetries: 2 })
    fetchMock.mockRejectedValue(new TypeError('fetch failed'))

    await expect(client.request('/api/health')).rejects.toMatchObject({
      code: 'BACKEND_UNREACHABLE',
      retryable: true
    })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('retryable 失败信封（HTTP 503）：重试后恢复成功，返回第二次的 data', async () => {
    const { client, fetchMock } = createClient({ maxRetries: 2 })
    fetchMock
      .mockResolvedValueOnce(jsonResponse(errEnvelope('REQUEST_FAILED', '服务暂不可用', true), 503))
      .mockResolvedValueOnce(jsonResponse(okEnvelope({ recovered: true }, 'req_second'), 200))

    const data = await client.request<{ recovered: boolean }>('/api/provider/status')

    expect(data).toEqual({ recovered: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('非 retryable 失败信封（HTTP 400）：立即抛出不重试', async () => {
    const { client, fetchMock } = createClient({ maxRetries: 2 })
    fetchMock.mockResolvedValue(
      jsonResponse(errEnvelope('INVALID_REQUEST', '请求参数无效', false), 400)
    )

    await expect(client.request('/api/tasks')).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      retryable: false
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('持续 retryable 失败：重试耗尽后抛出最后一次的结构化错误', async () => {
    const { client, fetchMock } = createClient({ maxRetries: 2 })
    // 每次调用生成新 Response（Response body 只能消费一次，跨尝试不可复用）。
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse(errEnvelope('INTERNAL_ERROR', '服务内部错误', true), 500))
    )

    await expect(client.request('/api/health')).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      retryable: true
    })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('非信封的 502（网关 HTML 错误页）：按 retryable 处理并有限重试', async () => {
    const { client, fetchMock } = createClient({ maxRetries: 1 })
    fetchMock.mockImplementation(() =>
      Promise.resolve(new Response('<html>Bad Gateway</html>', { status: 502 }))
    )

    await expect(client.request('/api/health')).rejects.toMatchObject({
      code: 'BACKEND_UNEXPECTED_RESPONSE',
      retryable: true
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('BackendClient 请求头与请求体', () => {
  it('getToken 返回 Token 时附加 Bearer 鉴权头；未登录不附加', async () => {
    const calls: Array<Record<string, string> | undefined> = []
    const fetchMock = vi.fn().mockImplementation((_url: unknown, init?: RequestInit) => {
      calls.push(init?.headers as Record<string, string> | undefined)
      return Promise.resolve(jsonResponse(okEnvelope(null)))
    })
    const withToken = new BackendClient({
      baseUrl: 'http://127.0.0.1:5999',
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      retryDelayMs: 0,
      getToken: () => 'jwt-token-1'
    })

    await withToken.request('/api/tasks/t1', { method: 'POST' })
    await withToken.request('/api/tasks/t1', { method: 'POST' })
    const withoutToken = new BackendClient({
      baseUrl: 'http://127.0.0.1:5999',
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      retryDelayMs: 0,
      getToken: () => null
    })
    await withoutToken.request('/api/tasks/t1', { method: 'POST' })
    // auth:false 显式跳过鉴权头（register/login 匿名端点语义）。
    await withToken.request('/api/auth/login', { method: 'POST', auth: false })

    expect(calls[0]?.['authorization']).toBe('Bearer jwt-token-1')
    expect(calls[1]?.['authorization']).toBe('Bearer jwt-token-1')
    expect(calls[2]?.['authorization']).toBeUndefined()
    expect(calls[3]?.['authorization']).toBeUndefined()
  })

  it('JSON 字符串请求体自动带 content-type；FormData（multipart）交由 fetch 生成边界', async () => {
    let seenInit: RequestInit | undefined
    const fetchMock = vi.fn().mockImplementation((_url: unknown, init?: RequestInit) => {
      seenInit = init
      return Promise.resolve(jsonResponse(okEnvelope(null)))
    })
    const client = new BackendClient({
      baseUrl: 'http://127.0.0.1:5999',
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      retryDelayMs: 0
    })

    await client.request('/api/tasks', { method: 'POST', body: JSON.stringify({ a: 1 }) })
    const jsonHeaders = seenInit?.headers as Record<string, string>
    expect(jsonHeaders['content-type']).toBe('application/json')

    const form = new FormData()
    form.append('files', new Blob(['x'], { type: 'text/plain' }), 'a.txt')
    await client.request('/api/tasks/t1/files', { method: 'POST', body: form })
    const formHeaders = seenInit?.headers as Record<string, string>
    // multipart 的 Content-Type 含随机 boundary，必须由 fetch 生成，客户端不得预设。
    expect(formHeaders['content-type']).toBeUndefined()
    expect(seenInit?.body).toBe(form)
  })
})
