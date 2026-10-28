import { createHash } from 'node:crypto'
import type { SafeStorageAdapter } from '../../src/main/services/backend-client/credential-store'

// 测试传输替身只实现服务端 HTTP/SSE 契约；不调用或重建客户端旧模拟执行路径。
export const HASH_64 = 'a'.repeat(64)

/** base64url 编码（JWT 段构造）。 */
const b64url = (value: unknown): string =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')

/** 三段式 JWT 桩（签名段任意；auth-api 只读 payload.sub）。 */
export const STUB_JWT = `hdr.${b64url({ sub: 'user-backend-1', token_id: 'tok-1' })}.sig`

/** 确定性 safeStorage 桩：前缀标记的可逆变换，保证存取经过适配器边界。 */
export const fakeSafeStorage: SafeStorageAdapter = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
  decryptString: (encrypted) => {
    const text = encrypted.toString('utf8')
    if (!text.startsWith('enc:')) throw new Error('密文无法解密')
    return text.slice(4)
  }
}

/** 服务端 Provider Binding 四元组载荷（snake_case）。 */
export const BINDING_PAYLOAD = {
  provider_id: 'mock',
  model_id: 'easyfill-direct-mock-v1',
  adapter_version: '1.0.0',
  capability_version: 'direct-context-v1'
}

/** 远程任务状态视图基础载荷（GET /api/tasks/{id}；task_type 与 analysis_result 动态注入）。 */
export const STATUS_PAYLOAD = {
  task_id: 'remote-task-1',
  client_task_id: 'task-direct-1',
  status: 'files_received',
  analysis_version: 1,
  error_code: null,
  prompt_hash: HASH_64,
  file_set_hash: HASH_64,
  provider_binding: BINDING_PAYLOAD,
  created_at: '2026-09-04T10:00:00',
  updated_at: '2026-09-04T10:05:00'
}

/** 夹具识别产物的稳定字段 id 锚点（与 build-form-schema.test 的黄金断言一致）。 */
export const GOLDEN_FIELD_B3 = 'field-申请表-B3'
/** 服务端来源引用夹具（指向本任务声明来源 source-1 / 来源.txt）。 */
export const SERVER_SOURCE_REF = {
  source_id: 'source-1',
  file_name: '来源.txt',
  location: { sheet: '个人信息', range: 'B4:B8' },
  excerpt: '姓名：张明远'
}

/** 服务端 Confirmed 决策条目（snake_case；requires_review=false → 无需人工处理）。 */
export function confirmedServerDecision(fieldId: string, label: string): Record<string, unknown> {
  return confirmedServerDecisionWithValue(fieldId, label, '张明远')
}

/**
 * 指定终值的服务端 Confirmed 决策条目【阶段 8 步骤 3】：构造真实校验器可检出的
 * 决策集（非法电话值 / 超长值等）时按需注入 proposed_value。
 */
export function confirmedServerDecisionWithValue(
  fieldId: string,
  label: string,
  value: string
): Record<string, unknown> {
  return {
    field_id: fieldId,
    label,
    required: true,
    status: 'Confirmed',
    proposed_value: value,
    candidates: [{ value, sources: [SERVER_SOURCE_REF], confidence: 0.98 }],
    sources: [{ source_id: 'source-1', file_name: '来源.txt' }],
    user_modified: false,
    requires_review: false
  }
}

/** 服务端 Inferred 决策条目（requires_review=true → 进入人工处理）。 */
export function inferredServerDecision(fieldId: string, label: string): Record<string, unknown> {
  return {
    field_id: fieldId,
    label,
    required: true,
    status: 'Inferred',
    proposed_value: '由来源推断的值',
    candidates: [{ value: '由来源推断的值', sources: [SERVER_SOURCE_REF], confidence: 0.6 }],
    reason: '依据来源材料的描述推断',
    user_modified: false,
    requires_review: true
  }
}

interface RecordedCall {
  method: string
  path: string
  url: string
  auth: string | null
  body: string | FormData | null
}

/** SSE 事件流模式：success（完整序）/ error / cancelled / hanging（不发终态）。 */
type StreamMode = 'success' | 'error' | 'cancelled' | 'hanging'

/**
 * 模拟 Flask 信封的注入桩：按路径分派，记录全部调用供断言。
 * 行为开关（上传失败 / 触发失败 / 事件流模式 / 指纹篡改 / 终态挂起）由各用例按需注入：
 * - POST /generate：默认 202 受理载荷；generateError 非空时回失败信封（触发失败面）；
 * - GET /events：按 streamMode 产出 text/event-stream（事件序 meta→status×4→delta×N→终态）；
 *   holdDone=true 时先推非终态事件保持连接，等待 finishStream() 补发 done（供中逤断言快照）。
 */
export class StubBackend {
  /** 当前 Provider 的服务端脱敏响应，可替换模型验证草稿绑定取自真实 HTTP。 */
  providerStatus = {
    providerId: 'mock',
    displayName: '测试 HTTP Provider',
    adapterVersion: '1.0.0',
    capabilityVersion: 'direct-context-v1',
    modelId: 'easyfill-direct-mock-v1',
    capabilities: {
      structuredOutput: true,
      textInput: true,
      imageInput: true,
      nativeFileInput: true,
      supportedMimeTypes: [
        'text/plain',
        'application/pdf',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      ],
      maxFilesPerRequest: 8,
      maxFileBytes: 10485760,
      maxContext: 32000,
      maxOutput: 8192,
      supportsCancellation: true,
      supportsTemporaryFileDelete: true
    },
    health: 'healthy',
    authStatus: 'valid',
    checkedAt: '2026-10-28T10:00:00+08:00'
  }

  /** 单个请求的测试故障/竞态注入；undefined 时继续走默认 HTTP 端点。 */
  intercept:
    | ((
        input: RequestInfo | URL,
        init?: RequestInit
      ) => Response | undefined | Promise<Response | undefined>)
    | null = null
  readonly calls: RecordedCall[] = []
  private readonly seenFingerprints = new Set<string>()
  uploadError: {
    code: string
    message: string
    status: number
    details?: Record<string, string>
  } | null = null
  /** 触发失败（POST /generate 回失败信封，confirmTask 拒绝路径）。 */
  generateError: {
    code: string
    message: string
    status: number
    retryable: boolean
    details?: Record<string, string>
  } | null = null
  generateMarkdown = '# 真实链路生成结果\n\n- 来自后端 Mock Provider'
  /** 非空时 done 事件的 artifact_meta.content_hash 用该值（模拟服务端元数据缺陷）。 */
  artifactHashOverride: string | null = null
  /** SSE 事件流模式（默认完整成功序）。 */
  streamMode: StreamMode = 'success'
  /** error 模式的事件载荷（缺省 PROVIDER_TIMEOUT 形状）。 */
  streamError: { code: string; message: string; retryable: boolean } | null = null
  /** success 模式下挂起终态：先推 meta/status/delta 保持连接，等待 finishStream()。 */
  holdDone = false
  // ---- 填表分析链路开关【阶段 6 步骤 11】 ----
  /** 最近一次 createTask 的任务类型（决定事件流形状与 GET 状态回显）。 */
  createdTaskType: 'generate' | 'form_fill' = 'generate'
  /** 触发失败（POST /analyze 回失败信封，analyzeTask 拒绝路径）。 */
  analyzeError: {
    code: string
    message: string
    status: number
    retryable: boolean
    details?: Record<string, string>
  } | null = null
  /** 分析 done 决策载荷（snake_case 服务端形状；用例按需覆盖 requiresReview 等）。 */
  analysisFields: Record<string, unknown>[] = [confirmedServerDecision(GOLDEN_FIELD_B3, '姓名')]
  /** 分析流挂起 done（status 全部送达后等待 finishStream，供中段断言 presentation）。 */
  analysisHoldDone = false
  /** GET 状态恢复通道：非 null 时 status=analyzed 且携带 analysis_result（对账用例）。 */
  analysisStatusResult: { fields: Record<string, unknown>[] } | null = null
  // ---- 阶段 8 清理摘要开关【步骤 3】 ----
  /** GET 状态附加 temporary_files（非 null 时回显，无登记行场景保持缺省）。 */
  statusTemporaryFiles: Array<{
    file_name: string
    is_target: boolean
    cleanup_status: string
    expires_at: string
  }> | null = null
  /** GET 状态传输失败（fetch 直接 reject，getCleanupSummary 远端面降级用例）。 */
  statusFetchFailure = false
  /** /events 直接回 404 失败信封（openEventStream 致命收束，触发恢复对账路径）。 */
  eventsFatal = false
  /** /events 请求门（resolve 前不返回响应；取消优先用例的确定性时序控制）。 */
  eventsGate: Promise<void> | null = null
  /** /events 已返回响应的次数（等待泵体收束的观察点）。 */
  eventsResponded = 0
  // ---- 审核确认 resume 链路开关【阶段 7 步骤 6】 ----
  /** 服务端守卫拒绝（POST /resume 回失败信封，confirmTask 停留审核态路径）。 */
  resumeError: {
    code: string
    message: string
    status: number
    retryable: boolean
  } | null = null
  /** 传输层失败（fetch 直接 reject，映射 BACKEND_* 可重试口径）。 */
  resumeTransportFailure = false
  /** 已受理的 resume 次数（幂等/append 用例的调用计数观察点）。 */
  resumeAcceptCount = 0
  /** 服务端 analysis_version 计数器（GET 状态与 analysis_result 的权威来源）。 */
  serverAnalysisVersion = 1
  /** create 调用计数：>1 且指纹变化 = restart_version（服务端版本 +1）。 */
  private createCount = 0
  // ---- 字段草稿链路开关【风险字段 AI 草稿批次·步骤 4】 ----
  /** 触发失败（POST /field-draft 回失败信封，generateFieldDraft 拒绝路径）。 */
  fieldDraftError: {
    code: string
    message: string
    status: number
    retryable: boolean
    details?: Record<string, string>
  } | null = null
  /** 草稿流 meta 的 request_id：缺省与 202 回执一致；错配防御用例注入异值。 */
  fieldDraftStreamRequestId: string | null = null
  /** 草稿流 done 的终态权威文本（delta 段由桩按 12 字符切分）。 */
  fieldDraftText = '服务端草稿正文：依据来源材料整理的演示文本，供流式回填断言使用。'
  /** 当前 /events 事件流形状（POST /field-draft 受理后切换为草稿流）。 */
  private streamKind: 'generation' | 'analysis' | 'field-draft' = 'generation'
  /** 202 回执的 request_id（草稿流构造与回执保持一致，供错配用例对照）。 */
  private readonly fieldDraftRequestId = 'req-field-draft-1'
  /** 最近一次 field-draft 触发的 field_id（事件流 done 载荷对齐）。 */
  private fieldDraftFieldId = ''
  /** holdDone 模式挂起的流控制器与待补发的终态块。 */
  private streamController: ReadableStreamDefaultController<Uint8Array> | null = null
  private streamPending: string | null = null

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const headers = (init?.headers ?? {}) as Record<string, string>
    this.calls.push({
      method,
      path: url.pathname,
      url: url.origin,
      auth: headers['authorization'] ?? null,
      body: (init?.body as string | FormData | null) ?? null
    })
    const intercepted = await this.intercept?.(input, init)
    if (intercepted) return intercepted
    if (url.pathname === '/api/health') return this.json({ status: 'ok' })
    if (url.pathname === '/api/provider/status') return this.json(this.providerStatus)
    if (url.pathname === '/api/auth/register')
      return this.json({ token: STUB_JWT, expires_at: '2026-10-29T00:00:00' })
    if (url.pathname === '/api/tasks/remote-task-1/cancel')
      return this.json({ task_id: 'remote-task-1', status: 'cancelled' })
    if (url.pathname === '/api/auth/login' && method === 'POST') {
      return this.json({ token: STUB_JWT, expires_at: '2026-09-05T00:00:00' })
    }
    if (url.pathname === '/api/auth/logout' && method === 'POST') {
      return this.json({ revoked: true })
    }
    if (url.pathname === '/api/tasks' && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as {
        client_task_id: string
        file_set_hash: string
        task_type?: 'generate' | 'form_fill'
        prompt?: string
      }
      const taskType = body.task_type ?? 'generate'
      this.createdTaskType = taskType
      this.streamKind = taskType === 'form_fill' ? 'analysis' : 'generation'
      const fingerprint = `${body.client_task_id}|${body.file_set_hash}|${body.prompt ?? ''}`
      const idempotent = this.seenFingerprints.has(fingerprint)
      this.seenFingerprints.add(fingerprint)
      // 服务端版本计数器（resume 权威来源）：仅 restart（重复 create 且指纹变化）
      // 时递增——与真实后端 restart_version 语义对齐；首次 create 保持 1。
      this.createCount += 1
      if (!idempotent && this.createCount > 1) this.serverAnalysisVersion += 1
      return this.json({
        task_id: 'remote-task-1',
        client_task_id: body.client_task_id,
        status: 'created',
        task_type: taskType,
        analysis_version: this.serverAnalysisVersion,
        file_set_hash: body.file_set_hash,
        prompt_hash: HASH_64,
        provider_binding: BINDING_PAYLOAD,
        idempotent,
        created_at: '2026-09-04T10:00:00'
      })
    }
    if (url.pathname === '/api/tasks/remote-task-1/files' && method === 'POST') {
      if (this.uploadError) {
        return this.error(this.uploadError, this.uploadError.status, this.uploadError.details)
      }
      return this.json({
        task_id: 'remote-task-1',
        status: 'files_received',
        file_count: 1,
        files: [
          { file_name: '来源.txt', mime_type: 'text/plain', size_bytes: 20, content_hash: HASH_64 }
        ]
      })
    }
    if (url.pathname === '/api/tasks/remote-task-1' && method === 'GET') {
      // 传输层失败注入【阶段 8 步骤 3】：getCleanupSummary 的远端查询失败降级面。
      if (this.statusFetchFailure) {
        throw new TypeError('fetch failed')
      }
      // 恢复通道开关：analysisStatusResult 非空时回 analyzed + 决策快照（阶段 6）
      if (this.analysisStatusResult) {
        return this.json({
          ...STATUS_PAYLOAD,
          task_type: this.createdTaskType,
          status: 'analyzed',
          analysis_result: {
            task_id: 'remote-task-1',
            status: 'analyzed',
            analysis_version: this.serverAnalysisVersion,
            fields: this.analysisStatusResult.fields
          },
          // temporary_files 附加与 analysis_result 正交（清理摘要用例独立构造）
          ...(this.statusTemporaryFiles ? { temporary_files: this.statusTemporaryFiles } : {})
        })
      }
      return this.json({
        ...STATUS_PAYLOAD,
        task_type: this.createdTaskType,
        analysis_version: this.serverAnalysisVersion,
        // 阶段 8 临时文件摘要：存在登记行时附加（后端"无行省略该键"同口径）
        ...(this.statusTemporaryFiles ? { temporary_files: this.statusTemporaryFiles } : {})
      })
    }
    if (url.pathname === '/api/tasks/remote-task-1/generate' && method === 'POST') {
      if (this.generateError) {
        return this.error(
          this.generateError,
          this.generateError.status,
          this.generateError.details,
          this.generateError.retryable
        )
      }
      // 202 受理载荷：正文改由 SSE 事件流推送（SSE 流式改造批次）。
      return this.json({
        task_id: 'remote-task-1',
        status: 'generating',
        stream_path: '/api/tasks/remote-task-1/events',
        analysis_version: 1
      })
    }
    if (url.pathname === '/api/tasks/remote-task-1/analyze' && method === 'POST') {
      if (this.analyzeError) {
        return this.error(
          this.analyzeError,
          this.analyzeError.status,
          this.analyzeError.details,
          this.analyzeError.retryable
        )
      }
      // 202 受理载荷：决策改由 SSE 事件流 done 携带（阶段 6 冻结契约）。
      return this.json({
        task_id: 'remote-task-1',
        status: 'analyzing',
        stream_path: '/api/tasks/remote-task-1/events',
        analysis_version: 1
      })
    }
    if (url.pathname === '/api/tasks/remote-task-1/resume' && method === 'POST') {
      // 传输层失败：fetch 直接 reject（BackendClient 归一为 BACKEND_* 可重试口径）
      if (this.resumeTransportFailure) {
        throw new TypeError('fetch failed')
      }
      if (this.resumeError) {
        return this.error(
          this.resumeError,
          this.resumeError.status,
          undefined,
          this.resumeError.retryable
        )
      }
      // 200 收口载荷（幂等重发与 completed 再确认 append 同形状；analysis_version 回显请求值）
      this.resumeAcceptCount += 1
      const body = JSON.parse(String(init?.body)) as { analysis_version: number }
      return this.json({
        task_id: 'remote-task-1',
        status: 'completed',
        analysis_version: body.analysis_version
      })
    }
    if (url.pathname === '/api/tasks/remote-task-1/field-draft' && method === 'POST') {
      if (this.fieldDraftError) {
        return this.error(
          this.fieldDraftError,
          this.fieldDraftError.status,
          this.fieldDraftError.details,
          this.fieldDraftError.retryable
        )
      }
      // 从 multipart request 表单域解析 field_id（202 回执与事件流 done 载荷对齐）
      const form = (init?.body as FormData | null) ?? null
      const requestValue = form !== null ? String(form.get('request')) : '{}'
      this.fieldDraftFieldId =
        (JSON.parse(requestValue) as { field_id?: string }).field_id ?? 'field-unknown'
      this.streamKind = 'field-draft'
      return this.json({
        task_id: 'remote-task-1',
        field_id: this.fieldDraftFieldId,
        request_id: this.fieldDraftRequestId,
        stream_path: '/api/tasks/remote-task-1/events'
      })
    }
    if (url.pathname === '/api/tasks/remote-task-1/events' && method === 'GET') {
      // 请求门先于致命分支：取消优先用例可在请求挂起期间切换 eventsFatal，
      // 制造"取消发生在致命失败到达前"的确定性时序。
      if (this.eventsGate) await this.eventsGate
      if (this.eventsFatal) {
        this.eventsResponded += 1
        return this.error({ code: 'TASK_NOT_FOUND', message: '事件流端点不存在' }, 404)
      }
      this.eventsResponded += 1
      return this.eventStreamResponse(init)
    }
    return this.error({ code: 'NOT_FOUND', message: `桩未覆盖：${method} ${url.pathname}` }, 404)
  }

  /**
   * 组装 SSE 流响应：按当前流形状分派（生成流/填表流含 delta 差异；草稿流为
   * field-draft 受理后的专属形状，不做终态挂起）。
   */
  private eventStreamResponse(init?: RequestInit): Response {
    if (this.streamKind === 'field-draft') {
      return this.streamResponse(this.fieldDraftStreamBlocks(), false, init)
    }
    return this.createdTaskType === 'form_fill'
      ? this.streamResponse(this.analysisStreamBlocks(), this.analysisHoldDone, init)
      : this.streamResponse(this.generationStreamBlocks(), this.holdDone, init)
  }

  /** 事件块构造辅助：seq 自增并产出 `event/id/data` 三行块（两种流共用格式）。 */
  private sseBlockFactory(): (event: string, data: (seq: number) => unknown) => string {
    let seq = 0
    return (event, data) => {
      seq += 1
      return `event: ${event}\nid: ${seq}\ndata: ${JSON.stringify(data(seq))}\n\n`
    }
  }

  /** 生成流事件块：meta → status×4 → delta×N → 终态（done/error/cancelled/hanging）。 */
  private generationStreamBlocks(): { pre: string[]; terminal: string | null } {
    const block = this.sseBlockFactory()
    const markdown = this.generateMarkdown
    const contentHash =
      this.artifactHashOverride ?? createHash('sha256').update(markdown, 'utf8').digest('hex')
    const head = [
      block('meta', () => ({
        request_id: 'req-stream-1',
        task_id: 'remote-task-1',
        analysis_version: 1,
        provider: { provider_id: 'mock', model_id: 'easyfill-direct-mock-v1' },
        replayed: false
      })),
      ...(['verify_files', 'adapt_inputs', 'generate_output', 'validate'] as const).map((phase) =>
        block('status', () => ({ phase, started_at: '2026-09-05T10:00:00+08:00' }))
      )
    ]
    const deltas = [
      '第一段增量：任务提示词已确认。',
      '第二段增量：实习要点整理。',
      '第三段增量：成绩要点整理。'
    ]
    const deltaBlocks = deltas.map((text) => block('delta', (current) => ({ seq: current, text })))
    const doneBlock = block('done', () => ({
      result: {
        task_id: 'remote-task-1',
        status: 'completed',
        analysis_version: 1,
        markdown,
        artifact_meta: {
          artifact_type: 'markdown',
          content_hash: contentHash,
          character_count: markdown.length
        }
      }
    }))
    const errorBlock = block('error', () => ({
      error: this.streamError ?? {
        code: 'PROVIDER_TIMEOUT',
        message: 'Provider 调用超时',
        retryable: true
      },
      last_seq: 0
    }))
    const cancelledBlock = block('cancelled', () => ({ last_seq: 0 }))
    switch (this.streamMode) {
      case 'error':
        return { pre: head, terminal: errorBlock }
      case 'cancelled':
        return { pre: head, terminal: cancelledBlock }
      case 'hanging':
        return { pre: [...head, ...deltaBlocks], terminal: null }
      default:
        return { pre: [...head, ...deltaBlocks], terminal: doneBlock }
    }
  }

  /** 填表流事件块【阶段 6】：meta → status×4（verify/adapt/analyze/validate）→ 终态。 */
  private analysisStreamBlocks(): { pre: string[]; terminal: string | null } {
    const block = this.sseBlockFactory()
    const head = [
      block('meta', () => ({
        request_id: 'req-stream-analysis-1',
        task_id: 'remote-task-1',
        analysis_version: 1,
        provider: { provider_id: 'mock', model_id: 'easyfill-direct-mock-v1' },
        replayed: false
      })),
      ...(['verify_files', 'adapt_inputs', 'analyze_output', 'validate'] as const).map((phase) =>
        block('status', () => ({ phase, started_at: '2026-09-06T10:00:00+08:00' }))
      )
    ]
    // done 携带 AnalysisResultData（snake_case 冻结契约；fields 可用例覆盖）
    const doneBlock = block('done', () => ({
      result: {
        task_id: 'remote-task-1',
        status: 'analyzed',
        analysis_version: 1,
        fields: this.analysisFields
      }
    }))
    const errorBlock = block('error', () => ({
      error: this.streamError ?? {
        code: 'PROVIDER_TIMEOUT',
        message: 'Provider 调用超时',
        retryable: true
      },
      last_seq: 0
    }))
    const cancelledBlock = block('cancelled', () => ({ last_seq: 0 }))
    switch (this.streamMode) {
      case 'error':
        return { pre: head, terminal: errorBlock }
      case 'cancelled':
        return { pre: head, terminal: cancelledBlock }
      case 'hanging':
        return { pre: head, terminal: null }
      default:
        return { pre: head, terminal: doneBlock }
    }
  }

  /**
   * 草稿流事件块【风险字段 AI 草稿批次·步骤 4】：meta → status×2（adapt_inputs/
   * generate_output，服务端冻结的两节点）→ delta×N（终值按 12 字符切段，与
   * backend mock 同口径）→ done（result 为 FieldDraftResultData）。
   */
  private fieldDraftStreamBlocks(): { pre: string[]; terminal: string } {
    const block = this.sseBlockFactory()
    const head = [
      block('meta', () => ({
        request_id: this.fieldDraftStreamRequestId ?? this.fieldDraftRequestId,
        task_id: 'remote-task-1',
        analysis_version: 1,
        provider: { provider_id: 'mock', model_id: 'easyfill-direct-mock-v1' },
        replayed: false
      })),
      ...(['adapt_inputs', 'generate_output'] as const).map((phase) =>
        block('status', () => ({ phase, started_at: '2026-09-06T11:00:00+08:00' }))
      )
    ]
    const deltaBlocks: string[] = []
    for (let start = 0; start < this.fieldDraftText.length; start += 12) {
      const chunk = this.fieldDraftText.slice(start, start + 12)
      deltaBlocks.push(block('delta', (current) => ({ seq: current, text: chunk })))
    }
    const doneBlock = block('done', () => ({
      result: {
        task_id: 'remote-task-1',
        field_id: this.fieldDraftFieldId,
        draft_text: this.fieldDraftText
      }
    }))
    return { pre: [...head, ...deltaBlocks], terminal: doneBlock }
  }

  /** 流响应组装：事件 id 单调递增；hold=true 时终态挂起等待 finishStream() 补发。 */
  private streamResponse(
    blocks: { pre: string[]; terminal: string | null },
    hold: boolean,
    init?: RequestInit
  ): Response {
    const encoder = new TextEncoder()
    const { pre, terminal } = blocks
    // hold：先推非终态事件保持连接（供测试断言"快照/presentation 中段状态"）。
    const pendingTerminal = hold && terminal !== null ? terminal : null
    const blockTexts =
      pendingTerminal !== null ? pre : [...pre, ...(terminal !== null ? [terminal] : [])]

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (const text of blockTexts) controller.enqueue(encoder.encode(text))
        if (pendingTerminal !== null || terminal === null) {
          // 挂起流（等待 finishStream 或 hanging 模式）：客户端 abort 时以 AbortError
          // 终止，模拟真实 fetch 的中止语义（对齐 client.test.ts 的挂起流桩）。
          init?.signal?.addEventListener('abort', () => {
            try {
              controller.error(new DOMException('This operation was aborted', 'AbortError'))
            } catch {
              // 流已关闭：忽略
            }
          })
          if (pendingTerminal !== null) {
            this.streamController = controller
            this.streamPending = pendingTerminal
          }
          return
        }
        controller.close()
      }
    })
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' }
    })
  }

  /** holdDone 模式下补发挂起的终态块并关流。 */
  finishStream(): void {
    const controller = this.streamController
    const pending = this.streamPending
    if (!controller || pending === null) return
    controller.enqueue(new TextEncoder().encode(pending))
    controller.close()
    this.streamController = null
    this.streamPending = null
  }

  private json(data: unknown, status = 200): Response {
    return new Response(JSON.stringify({ data, error: null, request_id: 'req_stub' }), {
      status,
      headers: { 'content-type': 'application/json', 'x-request-id': 'req_stub' }
    })
  }

  private error(
    error: { code: string; message: string },
    status: number,
    details?: Record<string, number | string>,
    retryable = false
  ): Response {
    return new Response(
      JSON.stringify({
        data: null,
        error: { code: error.code, message: error.message, retryable, details },
        request_id: 'req_stub'
      }),
      { status, headers: { 'content-type': 'application/json', 'x-request-id': 'req_stub' } }
    )
  }

  callsWith(method: string, path: string): RecordedCall[] {
    return this.calls.filter((call) => call.method === method && call.path === path)
  }
}
