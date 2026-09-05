import { describe, expect, it, vi } from 'vitest'
import { BackendClient, type BackendClientOptions, type BackendRequestLogEntry } from './client'
import type { SseEvent } from './sse-parser'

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

// ===== openEventStream（SSE 事件流订阅） =========================================
//
// fetch 全部为 ReadableStream 桩（Node 22 内置 Response/ReadableStream），不发真实网络；
// "挂起流"通过对齐 undici 的 abort 语义（中止后 reader.read() 以 AbortError 拒绝）
// 来驱动空闲超时与调用方取消路径。退避基数为 0（无真实等待），空闲超时用 25ms 级小值。

/** 组装事件流响应桩：先按块推送文本，随后关流（keepOpen=false）或保持挂起。 */
function sseStreamResponse(chunks: string[], keepOpen: boolean, signal?: AbortSignal): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      if (!keepOpen) {
        controller.close()
        return
      }
      // 挂起流：只在 abort 触发时以 AbortError 终止，模拟真实 fetch 的中止行为。
      signal?.addEventListener('abort', () => {
        controller.error(new DOMException('This operation was aborted', 'AbortError'))
      })
    }
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' }
  })
}

/** 组装事件流客户端与捕获桩（退避清零、日志静默），getToken 等经 overrides 注入。 */
function createStreamClient(overrides: Partial<BackendClientOptions> = {}): {
  client: BackendClient
  fetchMock: ReturnType<typeof vi.fn>
} {
  const fetchMock = vi.fn()
  const client = new BackendClient({
    baseUrl: 'http://127.0.0.1:5999',
    fetch: fetchMock as unknown as typeof globalThis.fetch,
    retryDelayMs: 0,
    log: () => {},
    ...overrides
  })
  return { client, fetchMock }
}

/** 单连接事件样本：meta →（心跳）→ delta → done，id 单调递增。 */
const STREAM_EVENTS = [
  'event: meta\nid: 1\ndata: {"task_id":"t1","replayed":true}\n\n',
  ': ping\n\n',
  'event: delta\nid: 2\ndata: {"seq":2,"text":"中文增量"}\n\n',
  'event: done\nid: 3\ndata: {"result":{}}\n\n'
]

describe('BackendClient openEventStream 事件派发与收束', () => {
  it('单连接：事件按序派发（data 已 JSON 化），鉴权头经 getToken 注入，done 后调用方 abort 正常收束', async () => {
    const { client, fetchMock } = createStreamClient({ getToken: () => 'jwt-stream-1' })
    fetchMock.mockImplementation((_url: unknown, init?: RequestInit) =>
      Promise.resolve(sseStreamResponse(STREAM_EVENTS, false, init?.signal ?? undefined))
    )
    const controller = new AbortController()
    const received: SseEvent[] = []

    await client.openEventStream('/api/tasks/t1/events', {
      signal: controller.signal,
      onEvent: (event) => {
        received.push(event)
        // 调用方语义：识别终态事件后立即 abort（openEventStream 自身不感知终态）。
        if (event.event === 'done') controller.abort()
      }
    })

    expect(received).toEqual([
      { event: 'meta', id: '1', data: { task_id: 't1', replayed: true } },
      { event: 'delta', id: '2', data: { seq: 2, text: '中文增量' } },
      { event: 'done', id: '3', data: { result: {} } }
    ])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit
    const headers = init.headers as Record<string, string>
    expect(headers['accept']).toBe('text/event-stream')
    expect(headers['authorization']).toBe('Bearer jwt-stream-1')
    // 初始无 lastEventId 时不发 Last-Event-ID 头。
    expect(headers['last-event-id']).toBeUndefined()
    expect(init.method).toBe('GET')
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('未收到终态时调用方 abort：Promise 正常 resolve（取消不是错误），不再发起新连接', async () => {
    const { client, fetchMock } = createStreamClient()
    fetchMock.mockImplementation((_url: unknown, init?: RequestInit) =>
      Promise.resolve(sseStreamResponse([], true, init?.signal ?? undefined))
    )
    const controller = new AbortController()
    const promise = client.openEventStream('/api/tasks/t1/events', {
      signal: controller.signal,
      onEvent: () => {}
    })
    setTimeout(() => controller.abort(), 20)

    await expect(promise).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('onEvent 回调抛错：致命收束（不重连、不吞错），错误经 normalizeEasyFillError 归一', async () => {
    const { client, fetchMock } = createStreamClient()
    fetchMock.mockImplementation((_url: unknown, init?: RequestInit) =>
      Promise.resolve(
        sseStreamResponse(STREAM_EVENTS.slice(0, 1), false, init?.signal ?? undefined)
      )
    )

    await expect(
      client.openEventStream('/api/tasks/t1/events', {
        onEvent: () => {
          throw new Error('消费回调缺陷')
        }
      })
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR', retryable: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('BackendClient openEventStream 断线重连', () => {
  it('连接断开后带最新 Last-Event-ID 重连：初始游标来自入参，随后被流内 id 覆盖', async () => {
    const { client, fetchMock } = createStreamClient()
    let call = 0
    fetchMock.mockImplementation((_url: unknown, init?: RequestInit) => {
      call += 1
      // 第一次连接：推送两个 delta 后关流（无终态）；第二次：推送 done 后关流。
      const chunks =
        call === 1
          ? ['event: delta\nid: 4\ndata: {"seq":4}\n\n', 'event: delta\nid: 5\ndata: {"seq":5}\n\n']
          : ['event: done\nid: 6\ndata: {"result":{}}\n\n']
      return Promise.resolve(sseStreamResponse(chunks, false, init?.signal ?? undefined))
    })
    const controller = new AbortController()
    const received: SseEvent[] = []

    await client.openEventStream('/api/tasks/t1/events', {
      lastEventId: '0',
      signal: controller.signal,
      onEvent: (event) => {
        received.push(event)
        if (event.event === 'done') controller.abort()
      }
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const firstHeaders = (fetchMock.mock.calls[0]?.[1] as RequestInit).headers as Record<
      string,
      string
    >
    const secondHeaders = (fetchMock.mock.calls[1]?.[1] as RequestInit).headers as Record<
      string,
      string
    >
    // 初始游标与断线后的最新游标都如实上送。
    expect(firstHeaders['last-event-id']).toBe('0')
    expect(secondHeaders['last-event-id']).toBe('5')
    expect(received.map((e) => [e.event, e.id])).toEqual([
      ['delta', '4'],
      ['delta', '5'],
      ['done', '6']
    ])
  })

  it('空闲超时（无任何字节/心跳）判死连接并重连；预算耗尽后以 BACKEND_TIMEOUT 收束', async () => {
    const { client, fetchMock } = createStreamClient()
    // 挂起流：两轮连接都永不吐字节，25ms 空闲计时触发 abort。
    fetchMock.mockImplementation((_url: unknown, init?: RequestInit) =>
      Promise.resolve(sseStreamResponse([], true, init?.signal ?? undefined))
    )
    const controller = new AbortController()
    const received: SseEvent[] = []

    await expect(
      client.openEventStream('/api/tasks/t1/events', {
        signal: controller.signal,
        idleTimeoutMs: 25,
        maxReconnects: 1,
        onEvent: (event) => received.push(event)
      })
    ).rejects.toMatchObject({ code: 'BACKEND_TIMEOUT', retryable: true })

    // 首连 + 1 次重连后如实失败；全程没有事件可派发。
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(received).toEqual([])
  })

  it('传输层连接失败：按重连预算补发，耗尽后以 BACKEND_UNREACHABLE 收束', async () => {
    const { client, fetchMock } = createStreamClient()
    fetchMock.mockRejectedValue(new TypeError('fetch failed'))

    await expect(
      client.openEventStream('/api/tasks/t1/events', {
        maxReconnects: 2,
        onEvent: () => {}
      })
    ).rejects.toMatchObject({ code: 'BACKEND_UNREACHABLE', retryable: true })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('retryable 失败信封（HTTP 503）：重连耗尽后以服务端错误码收束', async () => {
    const { client, fetchMock } = createStreamClient()
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse(errEnvelope('REQUEST_FAILED', '服务暂不可用', true), 503))
    )

    await expect(
      client.openEventStream('/api/tasks/t1/events', {
        maxReconnects: 1,
        onEvent: () => {}
      })
    ).rejects.toMatchObject({ code: 'REQUEST_FAILED', retryable: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('非 retryable 失败信封（HTTP 404 TASK_NOT_FOUND）：立即致命收束，不进入重连循环', async () => {
    const { client, fetchMock } = createStreamClient()
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse(errEnvelope('TASK_NOT_FOUND', '任务不存在', false), 404))
    )

    await expect(
      client.openEventStream('/api/tasks/t1/events', {
        maxReconnects: 3,
        onEvent: () => {}
      })
    ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND', retryable: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
