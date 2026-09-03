import { createEasyFillError, type EasyFillError } from '@shared/errors'

// 后端 HTTP 传输核心【阶段 5 步骤 9，骨架 §5.1 既有职责落地】：
// Main 进程唯一的 Flask HTTP 出口——统一信封解析、鉴权头注入、X-Request-ID 透传日志、
// 超时与有限重试（仅 retryable）。Renderer 永不直接持有 Flask URL（frontend-structure §5.1）。
//
// 信封契约（docs/api/README.md §1.2 冻结，与 backend/src/schemas/responses.py 对齐）：
// 成功 { "data": {...}, "error": null, "request_id": "req_..." }
// 失败 { "data": null, "error": { "code", "message", "retryable" }, "request_id": "..." }
// HTTP 401/403/404 等非 2xx 同样输出失败信封（应用错误处理器统一映射）。

/** 请求日志条目：只含排查所需的最小事实，不含请求体、Token 或任何 Secret。 */
export interface BackendRequestLogEntry {
  method: string
  /** 请求路径（含 /api 前缀，不含 baseUrl，避免日志夹带主机信息）。 */
  path: string
  /** HTTP 状态码；网络层失败（连接拒绝/DNS/超时）为 null。 */
  status: number | null
  /** 后端回带的 X-Request-ID（信封 request_id 兜底）；缺失为 null。 */
  requestId: string | null
  /** 第几次尝试（从 1 起）。 */
  attempt: number
  durationMs: number
  outcome: 'success' | 'error-enveloped' | 'transport-error' | 'invalid-response'
}

export type BackendRequestLogger = (entry: BackendRequestLogEntry) => void

/** 单次请求的可配置项（未提供时回落构造参数默认值）。 */
export interface BackendRequestInit {
  method?: string
  /** JSON 字符串或 FormData（multipart 上传由 fetch 自行生成边界，勿手工设 Content-Type）。 */
  body?: string | FormData
  headers?: Record<string, string>
  /** 默认 true：配置了 getToken 时附加 Authorization: Bearer 头；鉴权端点自身可传 false。 */
  auth?: boolean
  timeoutMs?: number
  maxRetries?: number
}

export interface BackendClientOptions {
  /** Flask 服务基地址（settings.flaskBaseUrl，如 http://127.0.0.1:5000）。 */
  baseUrl: string
  /** fetch 实现：生产缺省 Node 内置 fetch；单测注入桩覆盖信封/超时/重试路径。 */
  fetch?: typeof globalThis.fetch
  /** 默认超时（毫秒）。 */
  timeoutMs?: number
  /** 默认重试次数上限（首次尝试之外的额外尝试次数；0 = 不重试）。 */
  maxRetries?: number
  /** 会话 Token 来源（credential-store）；返回 null 表示未登录，不附加鉴权头。 */
  getToken?: () => string | null | Promise<string | null>
  /** 请求日志钩子，默认输出到 Main 进程控制台。 */
  log?: BackendRequestLogger
  /** 重试间隔基数（毫秒），实际间隔 = 基数 × 尝试次数；单测可传 0 去除等待。 */
  retryDelayMs?: number
}

/** 默认超时：15s——本地/局域网 Flask 足够宽裕，又不至于让 UI 长时间悬挂。 */
const DEFAULT_TIMEOUT_MS = 15_000

/** 默认重试：最多补发 2 次（首次尝试之外），覆盖瞬时网络抖动与服务重启窗口。 */
const DEFAULT_MAX_RETRIES = 2

/** 重试间隔基数（毫秒）：按尝试次数线性放大，避免对刚崩溃的服务密集打点。 */
const DEFAULT_RETRY_DELAY_MS = 200

// 客户端侧错误码（信封外兜底；服务端错误码原样透传，不做翻译）：
// - BACKEND_TIMEOUT：请求超时（AbortController 触发），retryable；
// - BACKEND_UNREACHABLE：连接层失败（拒绝/断网/DNS），retryable；
// - BACKEND_UNEXPECTED_RESPONSE：2xx 却不是信封 JSON、或非 2xx 且无可解析信封。
const CODE_TIMEOUT = 'BACKEND_TIMEOUT'
const CODE_UNREACHABLE = 'BACKEND_UNREACHABLE'
const CODE_UNEXPECTED_RESPONSE = 'BACKEND_UNEXPECTED_RESPONSE'

/** 信封运行时形状（可辨识联合；字段类型不符按"无可解析信封"处理，不抛原始异常）。 */
type ParsedEnvelope =
  | { ok: true; data?: unknown; requestId: string | null }
  | {
      ok: false
      error: { code: string; message: string; retryable: boolean; details?: unknown }
      requestId: string | null
    }

function parseEnvelope(text: string): ParsedEnvelope | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const candidate = parsed as Record<string, unknown>
  // 信封至少含 data / error 之一；两者皆缺即视为非信封响应。
  if (!('data' in candidate) && !('error' in candidate)) return null
  const errorValue = candidate['error']
  if (errorValue === null || errorValue === undefined) {
    return { ok: true, data: candidate['data'], requestId: asRequestId(candidate['request_id']) }
  }
  if (typeof errorValue !== 'object' || errorValue === null) return null
  const error = errorValue as Record<string, unknown>
  if (typeof error['code'] !== 'string' || typeof error['message'] !== 'string') return null
  return {
    ok: false,
    error: {
      code: error['code'],
      message: error['message'],
      retryable: error['retryable'] === true,
      details: error['details']
    },
    requestId: asRequestId(candidate['request_id'])
  }
}

function asRequestId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** 拼接基地址与路径：路径必须以 / 开头（领域层只传 /api/... 绝对路径）。 */
function joinUrl(baseUrl: string, path: string): string {
  if (!path.startsWith('/')) {
    throw createEasyFillError('INTERNAL_ERROR', `后端请求路径必须以 / 开头：${path}`, false)
  }
  return `${baseUrl.replace(/\/+$/, '')}${path}`
}

/** 判定 AbortError（超时触发时 fetch 以该错误拒绝）。 */
function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

export class BackendClient {
  private readonly baseUrl: string
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly defaultTimeoutMs: number
  private readonly defaultMaxRetries: number
  private readonly getToken?: BackendClientOptions['getToken']
  private readonly log: BackendRequestLogger
  private readonly retryDelayMs: number

  constructor(options: BackendClientOptions) {
    this.baseUrl = options.baseUrl
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.defaultMaxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
    this.getToken = options.getToken
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS
    this.log =
      options.log ??
      ((entry) => {
        // 默认透传到 Main 进程控制台：requestId 与状态码并列，便于和服务端日志互证。
        console.log(
          `[BackendClient] ${entry.method} ${entry.path} status=${entry.status ?? 'transport'} ` +
            `requestId=${entry.requestId ?? '-'} attempt=${entry.attempt} ` +
            `${entry.durationMs}ms ${entry.outcome}`
        )
      })
  }

  /**
   * 发起请求并解析统一信封：
   * - 成功（2xx 且 error=null）返回 data；
   * - 失败抛结构化 EasyFillError（服务端错误码原样透传，附 requestId）；
   * - 仅 retryable 失败（传输层错误 / 5xx / 信封 retryable=true）按上限重试。
   *
   * 重试安全说明：任务域端点带 client_task_id / prompt_hash / file_set_hash 幂等键，
   * 鉴权端点失败为不可重试错误码，因此对各方法统一按 retryable 判定重试。
   */
  async request<T = unknown>(path: string, init: BackendRequestInit = {}): Promise<T> {
    const maxRetries = init.maxRetries ?? this.defaultMaxRetries
    const url = joinUrl(this.baseUrl, path)
    const method = init.method ?? 'GET'
    let lastError: EasyFillError = createEasyFillError(
      CODE_UNEXPECTED_RESPONSE,
      '后端请求未能完成',
      false
    )
    for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
      const outcome = await this.attemptOnce(url, path, method, init, attempt)
      if (outcome.ok) return outcome.data as T
      lastError = outcome.error
      // 有限重试：非 retryable 失败立即抛出；retryable 失败按线性退避补发剩余尝试。
      if (!outcome.error.retryable) throw outcome.error
      if (attempt <= maxRetries) await this.sleep(this.retryDelayMs * attempt)
    }
    throw lastError
  }

  /** 重试退避等待（毫秒数 0 时立即返回，供单测消除真实延时）。 */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  /**
   * 单次尝试：返回 {ok, data} 或 {ok:false, error}。
   * ok=false 时 error 为结构化错误（含 retryable 供上层判定是否重试）。
   */
  private async attemptOnce(
    url: string,
    path: string,
    method: string,
    init: BackendRequestInit,
    attempt: number
  ): Promise<{ ok: true; data: unknown } | { ok: false; error: EasyFillError }> {
    const headers: Record<string, string> = { accept: 'application/json', ...init.headers }
    if (typeof init.body === 'string') headers['content-type'] = 'application/json'
    // 鉴权头：默认附加（领域端点）；register/login 等匿名端点显式传 auth:false。
    if (init.auth !== false && this.getToken) {
      const token = await this.getToken()
      if (token) headers['authorization'] = `Bearer ${token}`
    }

    const startedAt = Date.now()
    // 超时控制：每次尝试独立计时，AbortController 到点中止 fetch。
    const controller = new AbortController()
    const timeoutMs = init.timeoutMs ?? this.defaultTimeoutMs
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let response: Response
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: init.body,
        signal: controller.signal
      })
    } catch (error) {
      const durationMs = Date.now() - startedAt
      const timeout = isAbortError(error)
      const transportError = timeout
        ? createEasyFillError(CODE_TIMEOUT, '后端请求超时，请稍后重试', true)
        : createEasyFillError(CODE_UNREACHABLE, '无法连接到后端服务，请确认服务已启动', true)
      this.log({
        method,
        path,
        status: null,
        requestId: null,
        attempt,
        durationMs,
        outcome: 'transport-error'
      })
      return { ok: false, error: transportError }
    } finally {
      clearTimeout(timer)
    }

    const durationMs = Date.now() - startedAt
    // X-Request-ID 透传：优先响应头，信封 request_id 兜底，二者都进入日志与错误对象。
    const headerRequestId = response.headers.get('x-request-id')
    const text = await response.text()
    const envelope = parseEnvelope(text)
    const requestId = headerRequestId ?? envelope?.requestId ?? null
    const commonLog = { method, path, status: response.status, requestId, attempt, durationMs }

    if (envelope === null) {
      // 非信封响应：可能来自反代/网关的 HTML 错误页。5xx/408/429 视为值得重试。
      const retryable = response.status >= 500 || response.status === 408 || response.status === 429
      this.log({ ...commonLog, outcome: 'invalid-response' })
      return {
        ok: false,
        error: createEasyFillError(
          CODE_UNEXPECTED_RESPONSE,
          `后端返回了无法解析的响应（HTTP ${response.status}）`,
          retryable
        )
      }
    }
    if (!envelope.ok) {
      // 失败信封：错误码/文案/retryable 原样透传，附 requestId 便于服务端日志定位。
      this.log({ ...commonLog, outcome: 'error-enveloped' })
      return {
        ok: false,
        error: withRequestId(
          createEasyFillError(
            envelope.error.code,
            envelope.error.message,
            envelope.error.retryable,
            serializableDetails(envelope.error.details)
          ),
          requestId
        )
      }
    }
    if (!response.ok) {
      // 防御：信封声称成功但 HTTP 非 2xx——按不可重试异常形态上报，不静默当成功。
      this.log({ ...commonLog, outcome: 'invalid-response' })
      return {
        ok: false,
        error: withRequestId(
          createEasyFillError(
            CODE_UNEXPECTED_RESPONSE,
            `后端信封与 HTTP 状态不一致（HTTP ${response.status}）`,
            false
          ),
          requestId
        )
      }
    }
    this.log({ ...commonLog, outcome: 'success' })
    return { ok: true, data: envelope.data }
  }
}

/** 把信封 requestId 并入错误对象（easyFillErrorSchema 的可选字段）。 */
function withRequestId(error: EasyFillError, requestId: string | null): EasyFillError {
  if (!requestId) return error
  return { ...error, requestId }
}

/**
 * 信封 error.details 透传：仅接受可结构化克隆的标量字典（契约 details 形状），
 * 嵌套对象/数组整体丢弃（不把任意服务端结构跨层带进 Renderer）。
 */
function serializableDetails(details: unknown): EasyFillError['details'] | undefined {
  if (typeof details !== 'object' || details === null) return undefined
  const result: Record<string, string | number | boolean> = {}
  for (const [key, value] of Object.entries(details)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      result[key] = value
    }
  }
  return result
}
