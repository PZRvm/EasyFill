import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LoginInput } from '@shared/contracts/auth'
import type { FieldDraftStreamEvent } from '@shared/contracts/generation-stream'
import {
  cleanupSummarySchema,
  fieldDraftStreamPushSchema,
  fillTaskStateSchema
} from '@shared/contracts/task'
import { closeDatabase, openDatabase } from '../database'
import { getTaskById } from '../database/repositories/task-repository'
import type { SafeStorageAdapter } from './backend-client/credential-store'
import { EasyFillService } from './easyfill-service'
import type { EasyFillDialogs } from './easyfill-service'
import { computeFileSetHash } from './analysis-mock-engine'
import { buildFormSchema, readWorkbook } from './form-schema'

// EasyFillService real 模式分派与映射层集成测试【阶段 5 步骤 10 / SSE 流式改造批次·
// 步骤 8 / 阶段 6 步骤 11 填表接线】：以注入桩 fetch 模拟 Flask 信封（登录/任务域
// 端点/SSE 事件流），配合确定性 safeStorage 桩，覆盖 real|mock 分派的关键语义：
// 1. real 登录经后端（login_name 映射、Session 构造、Token 落 credential-store、
//    任务域请求携带 Bearer 头）；
// 2. 生成任务 real 全链路【SSE 批次重构】：prepare（createTask 幂等键 + remote_task_id
//    落库 + multipart 整批上传）→ confirm 触发（202 受理即回 analyzing 快照）→ 后台
//    SSE 订阅（delta 累积入 StreamSession 并推事件出口）→ done 复用写盘/指纹对账/
//    产物登记/completed 落库；
// 3. 同输入重试幂等命中；重新执行改提示词 → 新指纹 → 再次 createTask；
// 4. 失败路径：触发失败（信封错误，confirmTask 拒绝）；流内 error 事件（failed 落库）；
//    cancelled 事件（cancelled 终态）；产物指纹不一致 → 拒绝登记；
// 5. 填表任务 real 全链路【阶段 6 步骤 11】：prepare 远程登记（form_fill + 目标表在
//    前整批上传）→ analyze（真实读取目标表构建 Form Schema 随请求提交）→ 分析泵
//    SSE（status 推进步骤条、done 决策写五表）→ awaiting_user_input/awaiting_confirmation；
//    恢复对账、取消优先、审核确认真实写入链路（写入 → resume → 产物登记 → completed）。
//
// 填表链路的目标表为入库的场景1夹具（真实 xlsx，readWorkbook 真实解析）。

const validLogin: LoginInput = { account: 'demo@easyfill.local', password: 'password123' }
const HASH_64 = 'a'.repeat(64)

/** base64url 编码（JWT 段构造）。 */
const b64url = (value: unknown): string =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')

/** 三段式 JWT 桩（签名段任意；auth-api 只读 payload.sub）。 */
const STUB_JWT = `hdr.${b64url({ sub: 'user-backend-1', token_id: 'tok-1' })}.sig`

/** 确定性 safeStorage 桩：前缀标记的可逆变换，保证存取经过适配器边界。 */
const fakeSafeStorage: SafeStorageAdapter = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
  decryptString: (encrypted) => {
    const text = encrypted.toString('utf8')
    if (!text.startsWith('enc:')) throw new Error('密文无法解密')
    return text.slice(4)
  }
}

/** 服务端 Provider Binding 四元组载荷（snake_case）。 */
const BINDING_PAYLOAD = {
  provider_id: 'mock',
  model_id: 'easyfill-direct-mock-v1',
  adapter_version: '1.0.0',
  capability_version: 'direct-context-v1'
}

/** 远程任务状态视图基础载荷（GET /api/tasks/{id}；task_type 与 analysis_result 动态注入）。 */
const STATUS_PAYLOAD = {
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

/** 场景1目标表夹具（真实 xlsx，readWorkbook/buildFormSchema 真实解析的目标表）。 */
const TARGET_FIXTURE_PATH = join(
  import.meta.dirname,
  'form-schema',
  'fixtures',
  'scenario1-target.xlsx'
)
/** 夹具识别产物的稳定字段 id 锚点（与 build-form-schema.test 的黄金断言一致）。 */
const GOLDEN_FIELD_B3 = 'field-申请表-B3'
/** 服务端来源引用夹具（指向本任务声明来源 source-1 / 来源.txt）。 */
const SERVER_SOURCE_REF = {
  source_id: 'source-1',
  file_name: '来源.txt',
  location: { sheet: '个人信息', range: 'B4:B8' },
  excerpt: '姓名：张明远'
}

/** 服务端 Confirmed 决策条目（snake_case；requires_review=false → 无需人工处理）。 */
function confirmedServerDecision(fieldId: string, label: string): Record<string, unknown> {
  return confirmedServerDecisionWithValue(fieldId, label, '张明远')
}

/**
 * 指定终值的服务端 Confirmed 决策条目【阶段 8 步骤 3】：构造真实校验器可检出的
 * 决策集（非法电话值 / 超长值等）时按需注入 proposed_value。
 */
function confirmedServerDecisionWithValue(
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
function inferredServerDecision(fieldId: string, label: string): Record<string, unknown> {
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
class StubBackend {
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
      auth: headers['authorization'] ?? null,
      body: (init?.body as string | FormData | null) ?? null
    })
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

interface RealWorkspace {
  rootDir: string
  sourcePath: string
  targetPath: string
  dbPath: string
  service: EasyFillService
  backend: StubBackend
}

const activeWorkspaces: RealWorkspace[] = []
let envBackup: { connection?: string; baseUrl?: string } | null = null

/** 建立 real 模式工作区：环境变量注入 + 已登录服务（登录本身经桩后端）。 */
async function setupReal(options: { dialogs?: EasyFillDialogs } = {}): Promise<RealWorkspace> {
  // real 模式注入：与 E2E 相同的构造期环境变量通道，备份并在 afterEach 恢复
  envBackup = {
    connection: process.env['EASYFILL_BACKEND_CONNECTION'],
    baseUrl: process.env['EASYFILL_FLASK_BASE_URL']
  }
  process.env['EASYFILL_BACKEND_CONNECTION'] = 'real'
  process.env['EASYFILL_FLASK_BASE_URL'] = 'http://127.0.0.1:15973'

  const rootDir = await mkdtemp(join(tmpdir(), 'easyfill-real-'))
  const userFiles = join(rootDir, 'user-files')
  await mkdir(userFiles, { recursive: true })
  const sourcePath = join(userFiles, '来源.txt')
  const targetPath = join(userFiles, '目标表.xlsx')
  await writeFile(sourcePath, '来源材料正文：实习与成绩要点……', 'utf8')
  // 填表链路的目标表必须是真实 xlsx（analyzeTask 会 readWorkbook 真实解析）
  await writeFile(targetPath, await readFile(TARGET_FIXTURE_PATH))
  const dbPath = join(rootDir, 'easyfill.db')
  const backend = new StubBackend()
  const defaultDialogs: EasyFillDialogs = {
    showOpenDialog: async () => ({ canceled: false, filePaths: [sourcePath] }),
    showSaveDialog: async () => ({ canceled: false, filePath: join(rootDir, 'export.md') })
  }
  const service = new EasyFillService({
    dbPath,
    tasksRootDir: rootDir,
    libraryRootDir: join(rootDir, 'library'),
    dialogs: options.dialogs ?? defaultDialogs,
    fetch: backend.fetch,
    safeStorage: fakeSafeStorage
  })
  await service.login(validLogin)
  const workspace: RealWorkspace = {
    rootDir,
    sourcePath,
    targetPath,
    dbPath,
    service,
    backend
  }
  activeWorkspaces.push(workspace)
  return workspace
}

afterEach(async () => {
  let workspace = activeWorkspaces.pop()
  while (workspace) {
    workspace.service.close()
    if (workspace.rootDir) await rm(workspace.rootDir, { recursive: true, force: true })
    workspace = activeWorkspaces.pop()
  }
  if (envBackup) {
    const restore: Array<[string, string | undefined]> = [
      ['EASYFILL_BACKEND_CONNECTION', envBackup.connection],
      ['EASYFILL_FLASK_BASE_URL', envBackup.baseUrl]
    ]
    for (const [key, value] of restore) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    envBackup = null
  }
})

/** 建立生成草稿并加入一份来源（走到 prepare 前一刻）。 */
async function driveGenerateDraft(
  service: EasyFillService,
  prompt = '汇总这些材料的实习与成绩要点'
): Promise<string> {
  const draft = service.createTaskDraft({ taskType: 'generate', name: 'real 生成任务', prompt })
  await service.addSourceFiles(draft.taskId)
  return draft.taskId
}

/** 经第二个连接读取 fill_task.remote_task_id（服务持有自己的连接，WAL 支持双连接）。 */
function readRemoteTaskId(dbPath: string, taskId: string): string | null {
  const db = openDatabase(dbPath)
  try {
    return getTaskById(db, taskId).remoteTaskId
  } finally {
    closeDatabase(db)
  }
}

/**
 * 等待任务到达指定状态【SSE 流式改造批次】：confirmTask 受理（202）即返回
 * analyzing 快照，done/error/cancelled 终态由后台 SSE 订阅落库，需轮询等待。
 */
async function waitForTaskStatus(
  service: EasyFillService,
  taskId: string,
  status: string,
  timeoutMs = 2_000
): Promise<void> {
  await vi.waitFor(
    () => {
      if (service.getTask(taskId).status !== status) {
        throw new Error(
          `任务 ${taskId} 尚未到达 ${status}（当前 ${service.getTask(taskId).status}）`
        )
      }
    },
    { timeout: timeoutMs, interval: 10 }
  )
}

/**
 * 建立填表草稿并完成目标表（真实 xlsx）与来源选择【阶段 6 步骤 11】：
 * 对话框脚本第 1 次选目标表、其后选来源（路径经可变夹具桥接，setupReal 返回后填充）。
 */
async function setupFormFillWorkspace(): Promise<RealWorkspace & { taskId: string }> {
  let openCount = 0
  const fixture = { targetPath: '', sourcePath: '' }
  const scripted: EasyFillDialogs = {
    showOpenDialog: async () => {
      openCount += 1
      return {
        canceled: false,
        filePaths: openCount === 1 ? [fixture.targetPath] : [fixture.sourcePath]
      }
    },
    showSaveDialog: async () => ({ canceled: true })
  }
  const workspace = await setupReal({ dialogs: scripted })
  fixture.targetPath = workspace.targetPath
  fixture.sourcePath = workspace.sourcePath
  const draft = workspace.service.createTaskDraft({ taskType: 'form_fill', name: 'real 填表任务' })
  await workspace.service.setTargetFile(draft.taskId)
  await workspace.service.addSourceFiles(draft.taskId)
  return { ...workspace, taskId: draft.taskId }
}

/** 场景1夹具的黄金 Form Schema（真实模块构建，供请求体与决策 field_id 对齐断言）。 */
async function goldenFormSchema(): Promise<{
  fields: Array<{ id: string; label: string }>
}> {
  const workbook = await readWorkbook(await readFile(TARGET_FIXTURE_PATH), '目标表.xlsx')
  return buildFormSchema('golden-expect', workbook)
}

/**
 * 驱动填表链路至 awaiting_confirmation【阶段 7 步骤 6】：按 golden 字段 id 注入
 * Confirmed 服务端决策（proposed_value='张明远'），直达最终审核态。
 */
async function driveToConfirmation(
  fieldIds: string[]
): Promise<RealWorkspace & { taskId: string }> {
  const workspace = await setupFormFillWorkspace()
  const golden = await goldenFormSchema()
  const byId = new Map(golden.fields.map((field) => [field.id, field]))
  workspace.backend.analysisFields = fieldIds.map((fieldId) => {
    const field = byId.get(fieldId)
    if (!field) throw new Error(`golden 夹具字段不存在：${fieldId}`)
    return confirmedServerDecision(field.id, field.label)
  })
  await workspace.service.prepareTaskFiles(workspace.taskId)
  await workspace.service.analyzeTask(workspace.taskId)
  await waitForTaskStatus(workspace.service, workspace.taskId, 'awaiting_confirmation')
  return { ...workspace, taskId: workspace.taskId }
}

/**
 * 驱动填表链路至 awaiting_confirmation（自定义服务端决策载荷版【阶段 8 步骤 3】）：
 * 构造真实校验器可检出的决策集（非法电话 / 超长值）时直接注入完整 snake_case 条目。
 */
async function driveToConfirmationWithDecisions(
  decisions: Record<string, unknown>[]
): Promise<RealWorkspace & { taskId: string }> {
  const workspace = await setupFormFillWorkspace()
  workspace.backend.analysisFields = decisions
  await workspace.service.prepareTaskFiles(workspace.taskId)
  await workspace.service.analyzeTask(workspace.taskId)
  await waitForTaskStatus(workspace.service, workspace.taskId, 'awaiting_confirmation')
  return { ...workspace, taskId: workspace.taskId }
}

/** 经第二连接统计 validation_issue 行数（校验 issues 落库/先删后插断言用）。 */
function countValidationIssues(dbPath: string, taskId: string): number {
  const db = openDatabase(dbPath)
  try {
    const row = db
      .prepare('SELECT COUNT(*) AS c FROM validation_issue WHERE task_id = ?')
      .get(taskId) as { c: number }
    return row.c
  } finally {
    closeDatabase(db)
  }
}

/** 读取指定类型的全部报告 JSON 产物正文（按产物行 path_ref 定位，顺序即版本序）。 */
async function readReportJsonFiles(
  rootDir: string,
  dbPath: string,
  taskId: string
): Promise<unknown[]> {
  const refs = readArtifactPathRefsOf(dbPath, taskId, 'report')
  const contents: unknown[] = []
  for (const ref of refs) {
    contents.push(JSON.parse(await readFile(join(rootDir, ref), 'utf8')))
  }
  return contents
}

/** 经第二连接读取指定类型产物的 path_ref 列表（输出/报告文件定位用）。 */
function readArtifactPathRefsOf(dbPath: string, taskId: string, artifactType: string): string[] {
  const db = openDatabase(dbPath)
  try {
    const rows = db
      .prepare('SELECT path_ref FROM task_artifact WHERE task_id = ? AND artifact_type = ?')
      .all(taskId, artifactType) as Array<{ path_ref: string }>
    return rows.map((row) => row.path_ref)
  } finally {
    closeDatabase(db)
  }
}

/** 经第二连接读取 user_action 行（overwrite_confirmed 审计断言用，按时间序）。 */
function readUserActionsOf(
  dbPath: string,
  taskId: string
): Array<{ action: string; detail_json: string | null; analysis_version_id: string | null }> {
  const db = openDatabase(dbPath)
  try {
    return db
      .prepare(
        'SELECT action, detail_json, analysis_version_id FROM user_action WHERE task_id = ? ORDER BY created_at ASC, rowid ASC'
      )
      .all(taskId) as Array<{
      action: string
      detail_json: string | null
      analysis_version_id: string | null
    }>
  } finally {
    closeDatabase(db)
  }
}

/** 已记录 resume 请求的解析后请求体（载荷断言用）。 */
function resumeBodies(backend: StubBackend): Array<{
  analysis_version: number
  fields: Array<{ field_id: string; action: string; final_value?: string; user_modified: boolean }>
  output: { file_name: string; content_hash: string }
}> {
  return backend
    .callsWith('POST', '/api/tasks/remote-task-1/resume')
    .map((call) => JSON.parse(String(call.body)))
}

/** 经第二连接统计五表行数（决策/候选/来源/表单字段，按任务聚合跨版本全量）。 */
function countDecisionTables(
  dbPath: string,
  taskId: string
): { decisions: number; candidates: number; references: number; formFields: number } {
  const db = openDatabase(dbPath)
  try {
    const count = (sql: string): number => (db.prepare(sql).get(taskId) as { c: number }).c
    return {
      decisions: count(
        `SELECT COUNT(*) AS c FROM field_decision fd
         JOIN analysis_version av ON av.id = fd.analysis_version_id
         WHERE av.task_id = ?`
      ),
      candidates: count(
        `SELECT COUNT(*) AS c FROM field_candidate fc
         JOIN field_decision fd ON fd.id = fc.decision_id
         JOIN analysis_version av ON av.id = fd.analysis_version_id
         WHERE av.task_id = ?`
      ),
      references: count(
        // 来源引用经 decision 直连或 candidate 间接关联两形态（表级 CHECK 二选一），
        // 以 COALESCE 归一到所属决策的分析版本再按任务聚合。
        `SELECT COUNT(*) AS c FROM source_reference sr
         LEFT JOIN field_decision direct ON direct.id = sr.decision_id
         LEFT JOIN field_candidate fc ON fc.id = sr.candidate_id
         LEFT JOIN field_decision viaCandidate ON viaCandidate.id = fc.decision_id
         JOIN analysis_version av
           ON av.id = COALESCE(direct.analysis_version_id, viaCandidate.analysis_version_id)
         WHERE av.task_id = ?`
      ),
      formFields: count(
        `SELECT COUNT(*) AS c FROM form_field ff
         JOIN form_schema fs ON fs.id = ff.form_schema_id
         JOIN analysis_version av ON av.id = fs.analysis_version_id
         WHERE av.task_id = ?`
      )
    }
  } finally {
    closeDatabase(db)
  }
}

describe('real 模式：注册登录分派', () => {
  it('登录经后端 /api/auth/login（login_name 映射），会话取 JWT sub，任务域请求携带 Bearer 头', async () => {
    const { service, backend } = await setupReal()
    // setupReal 已登录：断言请求形状与会话构造
    const loginCall = backend.callsWith('POST', '/api/auth/login')[0]
    expect(loginCall).toBeDefined()
    expect(JSON.parse(String(loginCall?.body))).toEqual({
      login_name: 'demo@easyfill.local',
      password: 'password123'
    })
    expect(service.getSession()?.user).toEqual({
      id: 'user-backend-1',
      account: 'demo@easyfill.local',
      displayName: 'demo@easyfill.local'
    })

    // 任务域请求携带 Bearer Token（credential-store 加密存取回读）
    const taskId = await driveGenerateDraft(service)
    await service.prepareTaskFiles(taskId)
    const createCall = backend.callsWith('POST', '/api/tasks')[0]
    expect(createCall?.auth).toBe(`Bearer ${STUB_JWT}`)
  })

  it('登出：后端撤销成功后清会话，后续操作回 AUTH_REQUIRED', async () => {
    const { service } = await setupReal()
    await service.logout()
    expect(service.getSession()).toBe(null)
    expect(() => service.listTasks()).toThrow()
  })
})

describe('real 模式：生成任务全链路', () => {
  it('prepare：createTask 幂等键 + remote_task_id 落库 + multipart 整批上传', async () => {
    const { service, backend, dbPath } = await setupReal()
    const taskId = await driveGenerateDraft(service)
    const prepared = await service.prepareTaskFiles(taskId)

    // 远程调用序：createTask → upload（容量精算端点已移除，2026-09）
    expect(backend.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'POST /api/auth/login',
      'POST /api/tasks',
      'POST /api/tasks/remote-task-1/files'
    ])
    // createTask 请求体：client_task_id=安装隔离键（`${install_id}/${taskId}`，本地
    // task-direct-N 裸上送会跨安装互撞）、task_type、file_set_hash、prompt 原文
    const createBody = JSON.parse(
      String(backend.callsWith('POST', '/api/tasks')[0]?.body)
    ) as Record<string, unknown>
    expect(createBody).toMatchObject({
      client_task_id: expect.stringMatching(
        '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      ),
      task_type: 'generate',
      prompt: '汇总这些材料的实习与成绩要点'
    })
    expect(createBody['file_set_hash']).toBe(computeFileSetHash(prepared.sourceFiles ?? []))
    // 远程任务 ID 写入 fill_task.remote_task_id（可空列的真实后端关联）
    expect(readRemoteTaskId(dbPath, taskId)).toBe('remote-task-1')
    // multipart 上传：files 字段携带真实文件名与 text/plain 字节
    const uploadBody = backend.callsWith('POST', '/api/tasks/remote-task-1/files')[0]?.body
    expect(uploadBody).toBeInstanceOf(FormData)
    const uploaded = (uploadBody as FormData).getAll('files') as File[]
    expect(uploaded.map((file) => file.name)).toEqual(['来源.txt'])
    // 容量门禁已移除：上传完成回到 draft（文件就绪），无容量中转态与预算字段。
    expect(prepared.status).toBe('draft')
    expect(prepared.sourceFiles?.every((file) => file.status === 'ready')).toBe(true)
  })

  it('confirm 触发：202 受理即回 analyzing 快照；SSE done 后复用产物登记路径落盘并 completed', async () => {
    const { service, backend } = await setupReal()
    const taskId = await driveGenerateDraft(service, '生成项目摘要')
    await service.prepareTaskFiles(taskId)
    const triggered = await service.confirmTask(taskId)
    // 触发返回快照即回：analyzing 态（Renderer 马上可导航进度页），15s 超时不再作用于生成本体。
    expect(triggered).toMatchObject({ status: 'analyzing', progress: 70 })
    expect(triggered.steps.find((step) => step.id === 'generate-output')).toMatchObject({
      status: 'running'
    })
    // 受理后 Main 立即建立 SSE 订阅（鉴权头与既有端点同源）。订阅在后台泵内发起，
    // 触发返回时可能尚未建连，按调用记录轮询等待。
    await vi.waitFor(
      () => {
        if (backend.callsWith('GET', '/api/tasks/remote-task-1/events').length === 0) {
          throw new Error('SSE 订阅尚未建立')
        }
      },
      { timeout: 2_000, interval: 10 }
    )
    const streamCalls = backend.callsWith('GET', '/api/tasks/remote-task-1/events')
    expect(streamCalls[0]?.auth).toBe(`Bearer ${STUB_JWT}`)

    // generate 请求体重新提交 prompt 原文（服务端按创建指纹比对一致性）
    const generateBody = JSON.parse(
      String(backend.callsWith('POST', '/api/tasks/remote-task-1/generate')[0]?.body)
    )
    expect(generateBody).toEqual({ prompt: '生成项目摘要' })

    // done 终态对账：completed + markdown 产物（写盘/指纹对账/登记路径复用）。
    await waitForTaskStatus(service, taskId, 'completed')
    const completed = service.getTask(taskId)
    expect(completed.status).toBe('completed')
    expect(completed.artifacts).toHaveLength(1)
    expect(completed.artifacts?.[0]).toMatchObject({
      artifactType: 'markdown',
      version: 1,
      fileName: '生成结果-v1.md'
    })
    // 正文读取回服务端 Markdown（readArtifactContent 既有路径）
    const artifactId = completed.artifacts?.[0]?.artifactId as string
    await expect(service.readArtifactContent(taskId, artifactId)).resolves.toMatchObject({
      text: backend.generateMarkdown,
      truncated: false
    })
  })

  it('流中 delta 推送与 watch 快照：快照含已累积文本，订阅出口收到契约事件，终态后保留可读', async () => {
    const { service, backend } = await setupReal()
    backend.holdDone = true
    const taskId = await driveGenerateDraft(service)
    await service.prepareTaskFiles(taskId)

    const events: Array<{ taskId: string; event: string }> = []
    const unsubscribe = service.onGenerationStreamEvent((eventTaskId, event) => {
      events.push({ taskId: eventTaskId, event: event.event })
    })
    await service.confirmTask(taskId)

    // 非终态事件已推送：watch 快照携带已累积文本与当前阶段（断线恢复/中途进入进度页依赖）。
    await vi.waitFor(
      () => {
        if ((service.watchGeneration(taskId)?.text.length ?? 0) === 0) {
          throw new Error('快照尚未累积任何文本')
        }
      },
      { timeout: 2_000, interval: 10 }
    )
    const midSnapshot = service.watchGeneration(taskId)
    expect(midSnapshot).toMatchObject({
      task_id: taskId,
      phase: 'validate',
      text: '第一段增量：任务提示词已确认。第二段增量：实习要点整理。第三段增量：成绩要点整理。'
    })
    expect(events.filter((item) => item.event === 'delta')).toHaveLength(3)
    expect(events[0]).toEqual({ taskId, event: 'meta' })
    unsubscribe()

    // 补发 done：终态落库 + 快照保留可读（文本不变），清理入口移除会话。
    backend.finishStream()
    await waitForTaskStatus(service, taskId, 'completed')
    expect(service.watchGeneration(taskId)).toMatchObject({
      phase: 'validate',
      text: midSnapshot?.text
    })
    service.disposeGenerationStream(taskId)
    expect(service.watchGeneration(taskId)).toBeNull()
  })

  it('同输入重试：createTask 幂等命中（idempotent=true），整批重传后链路完整走通', async () => {
    const { service, backend } = await setupReal()
    const taskId = await driveGenerateDraft(service)
    await service.prepareTaskFiles(taskId)
    // 模拟"失败/取消后同输入重试"：取消回到可编辑态，再次 prepare（renderer 重试路径）
    service.cancelTask(taskId)
    const reprepared = await service.prepareTaskFiles(taskId)
    expect(reprepared.status).toBe('draft')

    // 两次 createTask 同指纹（服务端幂等命中不产生新版本），upload 允许重传
    expect(backend.callsWith('POST', '/api/tasks')).toHaveLength(2)
    expect(backend.callsWith('POST', '/api/tasks/remote-task-1/files')).toHaveLength(2)
    await service.confirmTask(taskId)
    await waitForTaskStatus(service, taskId, 'completed')
  })

  it('重新执行改提示词：本地新版本 + 再次 createTask 携带新 prompt（服务端 restart_version 对应）', async () => {
    const { service, backend } = await setupReal()
    const taskId = await driveGenerateDraft(service, '第一版提示词')
    await service.prepareTaskFiles(taskId)
    await service.confirmTask(taskId)
    await waitForTaskStatus(service, taskId, 'completed')

    // 重新执行：改提示词 → 客户端版本推进（草稿 v1 → 加来源 v2 → 改提示词 v3）
    // → 再次 prepare 以新指纹 createTask（服务端 restart_version 对应）
    service.startRerun(taskId)
    const rerun = service.updateTaskPrompt(taskId, '第二版提示词')
    expect(rerun.analysisVersion).toBe(3)
    await service.prepareTaskFiles(taskId)
    await service.confirmTask(taskId)
    await waitForTaskStatus(service, taskId, 'completed')

    const prompts = backend
      .callsWith('POST', '/api/tasks')
      .map((call) => (JSON.parse(String(call.body)) as { prompt?: string }).prompt)
    expect(prompts).toEqual(['第一版提示词', '第二版提示词'])
    const completed = service.getTask(taskId)
    expect(completed.status).toBe('completed')
    // 两个版本的 markdown 产物都登记（版本=存量+1 语义，旧版本保留）
    expect(completed.artifacts?.filter((item) => item.artifactType === 'markdown')).toHaveLength(2)
  })

  it('上传失败（FILE_UNSUPPORTED）：映射为 TASK_FILE_READ_FAILED + 文件级失败 + 重试恢复', async () => {
    const { service, backend } = await setupReal()
    backend.uploadError = {
      code: 'FILE_UNSUPPORTED',
      message: '来源文件类型不在支持范围内',
      status: 400
    }
    const taskId = await driveGenerateDraft(service)
    await expect(service.prepareTaskFiles(taskId)).rejects.toMatchObject({
      code: 'TASK_FILE_READ_FAILED',
      retryable: true
    })
    const failed = service.getTask(taskId)
    expect(failed.status).toBe('failed')
    expect(failed.sourceFiles?.[0]).toMatchObject({ status: 'failed' })

    // 重试：文件回 pending、回 draft（对齐 mock 读取失败恢复路径），重传后走通
    backend.uploadError = null
    const retried = service.retryTask(taskId)
    expect(retried.status).toBe('draft')
    await service.prepareTaskFiles(taskId)
    await service.confirmTask(taskId)
    await waitForTaskStatus(service, taskId, 'completed')
    expect(service.getTask(taskId).status).toBe('completed')
  })

  it('适配失败携带 details.file_name 时只标记元凶文件，其余文件不陪绑', async () => {
    // 两份来源（一份文字、一份"图片"）：复刻"图片类文件 MarkItDown 提不出文本"
    // 的真实场景，服务端 400 在 details.file_name 里点名元凶。
    const extraDir = await mkdtemp(join(tmpdir(), 'easyfill-culprit-'))
    const textPath = join(extraDir, '有文字材料.txt')
    const imagePath = join(extraDir, '图片材料.jpg')
    await writeFile(textPath, '可读正文内容', 'utf8')
    await writeFile(imagePath, 'fake-jpeg-bytes', 'utf8')
    const { service, backend } = await setupReal({
      dialogs: {
        showOpenDialog: async () => ({ canceled: false, filePaths: [textPath, imagePath] }),
        showSaveDialog: async () => ({ canceled: true, filePath: '' })
      }
    })
    backend.uploadError = {
      code: 'FILE_UNREADABLE',
      message: '来源文件无法读取：适配产出为空或不包含可读内容',
      status: 400,
      details: { file_name: '图片材料.jpg' }
    }
    const draft = service.createTaskDraft({
      taskType: 'generate',
      name: '定位测试',
      prompt: '汇总'
    })
    await service.addSourceFiles(draft.taskId)
    await expect(service.prepareTaskFiles(draft.taskId)).rejects.toMatchObject({
      code: 'TASK_FILE_READ_FAILED',
      retryable: true
    })
    const failed = service.getTask(draft.taskId)
    expect(failed.status).toBe('failed')
    const byName = new Map((failed.sourceFiles ?? []).map((file) => [file.fileName, file]))
    // 元凶文件红字点名（消息如实透传服务端文案）；无辜文件保持 pending 等待重试。
    expect(byName.get('图片材料.jpg')).toMatchObject({
      status: 'failed',
      error: { message: '来源文件无法读取：适配产出为空或不包含可读内容' }
    })
    expect(byName.get('有文字材料.txt')).toMatchObject({ status: 'pending' })
    await rm(extraDir, { recursive: true, force: true })
  })

  it('流内 error 事件（PROVIDER_TIMEOUT）：failed 态定位 generate-output 步骤，错误码经映射保留', async () => {
    const { service, backend } = await setupReal()
    backend.streamMode = 'error'
    backend.streamError = {
      code: 'PROVIDER_TIMEOUT',
      message: 'Provider 调用超时',
      retryable: true
    }
    const taskId = await driveGenerateDraft(service)
    await service.prepareTaskFiles(taskId)
    // 受理成功（202）后失败才出现在事件流中：confirmTask 本身不拒绝。
    const triggered = await service.confirmTask(taskId)
    expect(triggered.status).toBe('analyzing')
    await waitForTaskStatus(service, taskId, 'failed')
    const failed = service.getTask(taskId)
    expect(failed.status).toBe('failed')
    expect(failed.error).toMatchObject({ code: 'PROVIDER_TIMEOUT', retryable: true })
    expect(failed.steps.find((step) => step.id === 'generate-output')).toMatchObject({
      status: 'failed'
    })
  })

  it('触发失败（POST /generate 失败信封）：confirmTask 拒绝并落 failed（受理前失败面）', async () => {
    const { service, backend } = await setupReal()
    backend.generateError = {
      code: 'PROVIDER_TIMEOUT',
      message: 'Provider 调用超时',
      status: 504,
      retryable: true
    }
    const taskId = await driveGenerateDraft(service)
    await service.prepareTaskFiles(taskId)
    await expect(service.confirmTask(taskId)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })
    const failed = service.getTask(taskId)
    expect(failed.status).toBe('failed')
    expect(failed.steps.find((step) => step.id === 'generate-output')).toMatchObject({
      status: 'failed'
    })
    // 受理失败：不建立 SSE 订阅，也不登记流式会话。
    expect(backend.callsWith('GET', '/api/tasks/remote-task-1/events')).toHaveLength(0)
    expect(service.watchGeneration(taskId)).toBeNull()
  })

  it('流内 cancelled 事件：任务终态 cancelled（取消终态）', async () => {
    const { service, backend } = await setupReal()
    backend.streamMode = 'cancelled'
    const taskId = await driveGenerateDraft(service)
    await service.prepareTaskFiles(taskId)
    await service.confirmTask(taskId)
    await waitForTaskStatus(service, taskId, 'cancelled')
    const cancelled = service.getTask(taskId)
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.error).toMatchObject({ code: 'TASK_CANCELLED' })
    // 取消终态不登记任何产物。
    expect(cancelled.artifacts ?? []).toHaveLength(0)
  })

  it('生成阶段适配失败携带 file_name：只标记元凶文件，其余文件回 pending', async () => {
    // 两份来源，触发时服务端报元凶（复刻扫描件适配为空的场景定位链路；
    // SSE 批次下该失败面发生在 202 受理前——POST /generate 的失败信封）。
    const extraDir = await mkdtemp(join(tmpdir(), 'easyfill-gen-culprit-'))
    const textPath = join(extraDir, '有文字材料.txt')
    const imageishPath = join(extraDir, '扫描材料.txt')
    await writeFile(textPath, '可读正文内容', 'utf8')
    await writeFile(imageishPath, '另一份正文', 'utf8')
    const { service, backend } = await setupReal({
      dialogs: {
        showOpenDialog: async () => ({
          canceled: false,
          filePaths: [textPath, imageishPath]
        }),
        showSaveDialog: async () => ({ canceled: true })
      }
    })
    backend.generateError = {
      code: 'FILE_UNREADABLE',
      message: '来源文件无法读取：适配产出为空或不包含可读内容',
      status: 400,
      retryable: false,
      details: { file_name: '扫描材料.txt' }
    }
    const draft = service.createTaskDraft({
      taskType: 'generate',
      name: '定位任务',
      prompt: '汇总'
    })
    await service.addSourceFiles(draft.taskId)
    await service.prepareTaskFiles(draft.taskId)

    await expect(service.confirmTask(draft.taskId)).rejects.toMatchObject({
      code: 'TASK_FILE_READ_FAILED',
      retryable: true
    })
    const failed = service.getTask(draft.taskId)
    expect(failed.status).toBe('failed')
    const byName = new Map((failed.sourceFiles ?? []).map((file) => [file.fileName, file]))
    expect(byName.get('扫描材料.txt')).toMatchObject({
      status: 'failed',
      error: { message: '来源文件无法读取：适配产出为空或不包含可读内容' }
    })
    expect(byName.get('有文字材料.txt')).toMatchObject({ status: 'pending' })
    await rm(extraDir, { recursive: true, force: true })
  })

  it('产物指纹与服务端不一致：done 对账失败，按生成产物无效失败，不登记半可信产物', async () => {
    const { service, backend } = await setupReal()
    backend.artifactHashOverride = 'b'.repeat(64)
    const taskId = await driveGenerateDraft(service)
    await service.prepareTaskFiles(taskId)
    // 受理成功、done 事件照常推送，指纹对账在终态落库时失败。
    await service.confirmTask(taskId)
    await waitForTaskStatus(service, taskId, 'failed')
    const failed = service.getTask(taskId)
    expect(failed.status).toBe('failed')
    expect(failed.error).toMatchObject({ code: 'GENERATION_OUTPUT_INVALID' })
    // 任务失败且未登记任何产物（孤儿产物文件已回收）
    expect(failed.artifacts ?? []).toHaveLength(0)
  })
})

describe('real 模式：填表任务全链路【阶段 6 步骤 11】', () => {
  it('prepare：createTask form_fill（无提示词不上送 prompt 键）+ 上传清单目标表在前含全部来源', async () => {
    const { service, backend, taskId } = await setupFormFillWorkspace()
    const prepared = await service.prepareTaskFiles(taskId)

    // createTask 请求体：task_type=form_fill；client_task_id 带安装隔离前缀（见生成侧
    // 同款注释）；填表提示词选填（缺省不上送键）
    const createBody = JSON.parse(
      String(backend.callsWith('POST', '/api/tasks')[0]?.body)
    ) as Record<string, unknown>
    expect(createBody).toMatchObject({
      client_task_id: expect.stringMatching(
        '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      ),
      task_type: 'form_fill'
    })
    expect('prompt' in createBody).toBe(false)
    expect(createBody['file_set_hash']).toBe(
      computeFileSetHash([prepared.targetFile!, ...(prepared.sourceFiles ?? [])])
    )
    // 上传清单：目标表在前 + 来源（analyze 阶段以 file_name 引用整批）
    const uploadBody = backend.callsWith('POST', '/api/tasks/remote-task-1/files')[0]?.body
    expect(uploadBody).toBeInstanceOf(FormData)
    const uploaded = (uploadBody as FormData).getAll('files') as File[]
    expect(uploaded.map((file) => file.name)).toEqual(['目标表.xlsx', '来源.txt'])
    // 产出与 mock 口径对齐：draft + progress 24 + prepare-files completed
    expect(prepared).toMatchObject({ status: 'draft', progress: 24 })
    expect(prepared.steps.find((step) => step.id === 'prepare-files')).toMatchObject({
      status: 'completed'
    })
  })

  it('prepare 失败（上传 FILE_UNREADABLE 点名目标表）：元凶标记 + 步骤定位 prepare-files，重试恢复', async () => {
    const { service, backend, taskId } = await setupFormFillWorkspace()
    backend.uploadError = {
      code: 'FILE_UNREADABLE',
      message: '目标文件无法读取：文件可能已损坏或已加密',
      status: 400,
      details: { file_name: '目标表.xlsx' }
    }
    await expect(service.prepareTaskFiles(taskId)).rejects.toMatchObject({
      code: 'TASK_FILE_READ_FAILED',
      retryable: true
    })
    const failed = service.getTask(taskId)
    expect(failed.status).toBe('failed')
    expect(failed.steps.find((step) => step.id === 'prepare-files')).toMatchObject({
      status: 'failed'
    })
    // 元凶标记：目标表红字点名，来源保持 pending 等待重试
    expect(failed.targetFile).toMatchObject({ status: 'failed' })
    expect(failed.sourceFiles?.[0]).toMatchObject({ status: 'pending' })

    // 同输入重试：幂等 createTask + 整批重传后走通
    backend.uploadError = null
    const retried = service.retryTask(taskId)
    expect(retried.status).toBe('draft')
    await service.prepareTaskFiles(taskId)
    await service.analyzeTask(taskId)
    await waitForTaskStatus(service, taskId, 'awaiting_confirmation')
  })

  it('analyze：触发前真实读取目标表构建 Form Schema 随请求提交；202 受理即回 analyzing 快照', async () => {
    const { service, backend, taskId } = await setupFormFillWorkspace()
    await service.prepareTaskFiles(taskId)
    const golden = await goldenFormSchema()
    backend.analysisFields = [
      confirmedServerDecision(golden.fields[0]!.id, golden.fields[0]!.label)
    ]

    const triggered = await service.analyzeTask(taskId)
    // 触发返回快照即回：analyzing 态（progress 56、direct-analysis running，镜像 mock started）
    expect(triggered).toMatchObject({ status: 'analyzing', progress: 56 })
    expect(triggered.steps.find((step) => step.id === 'direct-analysis')).toMatchObject({
      status: 'running'
    })
    // analyze 请求体：客户端构建的 Form Schema（snake_case 声明）+ 目标表 + 来源声明
    const analyzeBody = JSON.parse(
      String(backend.callsWith('POST', '/api/tasks/remote-task-1/analyze')[0]?.body)
    ) as {
      form_schema: { workbook_name: string; schema_version: string; fields: Array<{ id: string }> }
      target_file_name: string
      sources: Array<{ source_id: string; file_name: string }>
      output_schema_version: string
      prompt?: string
    }
    expect(analyzeBody.form_schema).toMatchObject({
      workbook_name: '目标表.xlsx',
      schema_version: 'form-schema-v1'
    })
    expect(analyzeBody.form_schema.fields).toHaveLength(golden.fields.length)
    expect(analyzeBody.form_schema.fields[0]).toMatchObject({ id: golden.fields[0]!.id })
    expect(analyzeBody.target_file_name).toBe('目标表.xlsx')
    expect(analyzeBody.sources).toEqual([{ source_id: 'source-1', file_name: '来源.txt' }])
    expect(analyzeBody.output_schema_version).toBe('analysis-output-v1')
    expect(analyzeBody.prompt).toBeUndefined()
    await waitForTaskStatus(service, taskId, 'awaiting_confirmation')
  })

  it('触发失败（POST /analyze 失败信封）：analyzeTask 拒绝并落 failed 定位 direct-analysis，无 SSE 订阅', async () => {
    const { service, backend, taskId } = await setupFormFillWorkspace()
    backend.analyzeError = {
      code: 'FORM_SCHEMA_INVALID',
      message: 'Form Schema 声明与上传文件不一致',
      status: 400,
      retryable: false
    }
    await service.prepareTaskFiles(taskId)
    await expect(service.analyzeTask(taskId)).rejects.toMatchObject({
      code: 'FORM_SCHEMA_INVALID',
      retryable: false
    })
    const failed = service.getTask(taskId)
    expect(failed.status).toBe('failed')
    expect(failed.steps.find((step) => step.id === 'direct-analysis')).toMatchObject({
      status: 'failed'
    })
    // 受理失败：不建立 SSE 订阅
    expect(backend.callsWith('GET', '/api/tasks/remote-task-1/events')).toHaveLength(0)
  })

  it('done 决策写五表：field_decision/field_candidate/source_reference/form_field 行数与载荷，awaiting_confirmation', async () => {
    const { service, backend, dbPath, taskId } = await setupFormFillWorkspace()
    const golden = await goldenFormSchema()
    backend.analysisFields = [
      confirmedServerDecision(golden.fields[0]!.id, golden.fields[0]!.label),
      inferredServerDecision(golden.fields[1]!.id, golden.fields[1]!.label)
    ]
    await service.prepareTaskFiles(taskId)
    await service.analyzeTask(taskId)
    await waitForTaskStatus(service, taskId, 'awaiting_user_input')

    // 五表行数：2 决策（1 Confirmed + 1 Inferred）；候选 2 + 来源引用 3
    // （Confirmed 候选来源 1 + 直接来源 1 + Inferred 候选来源 1）；表单字段 = 夹具全量识别
    expect(countDecisionTables(dbPath, taskId)).toEqual({
      decisions: 2,
      candidates: 2,
      references: 3,
      formFields: golden.fields.length
    })
    // 聚合读回：决策载荷含来源定位（location 五形态之一 sheet/range）与 requiresReview
    const task = service.getTask(taskId)
    expect(task.formSchema?.fields).toHaveLength(golden.fields.length)
    const confirmed = task.decisions.find((decision) => decision.status === 'Confirmed')
    expect(confirmed).toMatchObject({
      fieldId: golden.fields[0]!.id,
      proposedValue: '张明远',
      // Confirmed 的 proposed_value 同时提升为终值：审核页必填非空门禁依赖
      // finalValue，与 mock 引擎 buildDecisions 的口径对齐（缺失会误判"仍为空"）
      finalValue: '张明远',
      requiresReview: false
    })
    expect(confirmed?.candidates[0]?.sources[0]).toMatchObject({
      sourceId: 'source-1',
      fileName: '来源.txt',
      location: { sheet: '个人信息', range: 'B4:B8' },
      excerpt: '姓名：张明远'
    })
    expect(task.decisions.find((decision) => decision.status === 'Inferred')).toMatchObject({
      requiresReview: true
    })
    expect(task.steps.find((step) => step.id === 'human-review')).toMatchObject({
      status: 'running'
    })
  })

  it('done 决策全部无需复核：状态推进 awaiting_confirmation（与 awaiting_user_input 分叉）', async () => {
    const { service, backend, taskId } = await setupFormFillWorkspace()
    const golden = await goldenFormSchema()
    backend.analysisFields = [
      confirmedServerDecision(golden.fields[0]!.id, golden.fields[0]!.label)
    ]
    await service.prepareTaskFiles(taskId)
    await service.analyzeTask(taskId)
    await waitForTaskStatus(service, taskId, 'awaiting_confirmation')
    expect(service.getTask(taskId)).toMatchObject({ status: 'awaiting_confirmation', progress: 82 })
  })

  it('status 事件推进 presentation：validate 到达后 progress 76、validate-output running（done 挂起中段断言）', async () => {
    const { service, backend, taskId } = await setupFormFillWorkspace()
    backend.analysisHoldDone = true
    await service.prepareTaskFiles(taskId)
    await service.analyzeTask(taskId)
    // 四个 status 事件送达但 done 挂起：presentation 推进到 validate-output running
    await vi.waitFor(
      () => {
        if (service.getTask(taskId).progress !== 76) {
          throw new Error(`progress 尚未推进（当前 ${service.getTask(taskId).progress}）`)
        }
      },
      { timeout: 2_000, interval: 10 }
    )
    const mid = service.getTask(taskId)
    expect(mid.status).toBe('analyzing')
    expect(mid.steps.find((step) => step.id === 'validate-output')).toMatchObject({
      status: 'running'
    })
    expect(mid.steps.find((step) => step.id === 'direct-analysis')).toMatchObject({
      status: 'completed'
    })
    // 补发 done：终态对账 awaiting_confirmation
    backend.finishStream()
    await waitForTaskStatus(service, taskId, 'awaiting_confirmation')
  })

  it('状态变更推送【用户实测反馈 2026-09-06】：分析泵后台落库即发射，done 后含 awaiting_* 终态', async () => {
    const { service, backend, taskId } = await setupFormFillWorkspace()
    const golden = await goldenFormSchema()
    backend.analysisFields = [
      confirmedServerDecision(golden.fields[0]!.id, golden.fields[0]!.label)
    ]
    const changes: Array<{ taskId: string; status: string }> = []
    const unsubscribe = service.onTaskStateChanged((changedTaskId, status) => {
      changes.push({ taskId: changedTaskId, status })
    })
    await service.prepareTaskFiles(taskId)
    await service.analyzeTask(taskId)
    await waitForTaskStatus(service, taskId, 'awaiting_confirmation')
    unsubscribe()

    // 触发路径（Renderer 主动）不发射；泵内 status 推进发射 analyzing（步骤条
    // 不回退守卫会吞掉不推进的早期 phase），done 终态发射 awaiting_confirmation
    expect(changes.every((change) => change.taskId === taskId)).toBe(true)
    expect(changes.at(-1)).toMatchObject({ taskId, status: 'awaiting_confirmation' })
    expect(changes.filter((change) => change.status === 'analyzing').length).toBeGreaterThanOrEqual(
      1
    )
  })

  it('状态变更推送：流内 error → failed 也发射（失败页即时可见）', async () => {
    const { service, backend, taskId } = await setupFormFillWorkspace()
    backend.streamMode = 'error'
    backend.streamError = {
      code: 'PROVIDER_TIMEOUT',
      message: 'Provider 调用超时',
      retryable: true
    }
    const statuses: string[] = []
    const unsubscribe = service.onTaskStateChanged((_changedTaskId, status) => {
      statuses.push(status)
    })
    await service.prepareTaskFiles(taskId)
    await service.analyzeTask(taskId)
    await waitForTaskStatus(service, taskId, 'failed')
    unsubscribe()
    // 流式推进的 analyzing 推送 + 终态 failed（触发路径不发射）
    expect(statuses.length).toBeGreaterThanOrEqual(1)
    expect(statuses.every((status) => status === 'analyzing' || status === 'failed')).toBe(true)
    expect(statuses.at(-1)).toBe('failed')
  })

  it('流内 error 事件：failed 落库，错误码经映射保留，步骤定位 direct-analysis', async () => {
    const { service, backend, taskId } = await setupFormFillWorkspace()
    backend.streamMode = 'error'
    backend.streamError = {
      code: 'PROVIDER_TIMEOUT',
      message: 'Provider 调用超时',
      retryable: true
    }
    await service.prepareTaskFiles(taskId)
    await service.analyzeTask(taskId)
    await waitForTaskStatus(service, taskId, 'failed')
    const failed = service.getTask(taskId)
    expect(failed.error).toMatchObject({ code: 'PROVIDER_TIMEOUT', retryable: true })
    expect(failed.steps.find((step) => step.id === 'direct-analysis')).toMatchObject({
      status: 'failed'
    })
    expect(failed.decisions).toHaveLength(0)
  })

  it('流内 cancelled 事件：cancelled 终态（无半成品决策）', async () => {
    const { service, backend, taskId } = await setupFormFillWorkspace()
    backend.streamMode = 'cancelled'
    await service.prepareTaskFiles(taskId)
    await service.analyzeTask(taskId)
    await waitForTaskStatus(service, taskId, 'cancelled')
    const cancelled = service.getTask(taskId)
    expect(cancelled.error).toMatchObject({ code: 'TASK_CANCELLED', retryable: true })
    expect(cancelled.decisions).toHaveLength(0)
  })

  it('重新执行核验：分析失败 → 重试改提示词 → 新指纹 createTask → 新版本完整重跑', async () => {
    const { service, backend, dbPath, taskId } = await setupFormFillWorkspace()
    const golden = await goldenFormSchema()
    // 第一轮：流内失败（failed 可重试，零半成品决策）
    backend.streamMode = 'error'
    await service.prepareTaskFiles(taskId)
    await service.analyzeTask(taskId)
    await waitForTaskStatus(service, taskId, 'failed')
    expect(countDecisionTables(dbPath, taskId).decisions).toBe(0)

    // 重新执行链路【与生成路径同一语义】：retry 回 draft → 改提示词（本地版本 +1）
    // → prepare 以新指纹幂等 createTask（服务端 restart_version 对应）→ 完整重跑
    backend.streamMode = 'success'
    service.retryTask(taskId)
    const rerun = service.updateTaskPrompt(taskId, '重点核对证件与联系方式')
    expect(rerun.analysisVersion).toBe(4)
    await service.prepareTaskFiles(taskId)
    backend.analysisFields = [
      confirmedServerDecision(golden.fields[0]!.id, golden.fields[0]!.label)
    ]
    await service.analyzeTask(taskId)
    await waitForTaskStatus(service, taskId, 'awaiting_confirmation')

    // 两次 createTask 的提示词指纹不同：第一次无 prompt 键（填表选填），第二次带新原文
    const prompts = backend
      .callsWith('POST', '/api/tasks')
      .map((call) => (JSON.parse(String(call.body)) as { prompt?: string }).prompt)
    expect(prompts).toEqual([undefined, '重点核对证件与联系方式'])
    // 新版本决策落五表（旧失败版本零决策，无残留）
    const task = service.getTask(taskId)
    expect(task).toMatchObject({ status: 'awaiting_confirmation', analysisVersion: 4 })
    expect(task.decisions[0]).toMatchObject({ fieldId: golden.fields[0]!.id })
    expect(countDecisionTables(dbPath, taskId).decisions).toBe(1)
  })

  it('恢复对账：事件流致命失败（404）+ 远端 analyzed（GET analysis_result）→ 补写决策而非误报失败', async () => {
    const { service, backend, dbPath, taskId } = await setupFormFillWorkspace()
    const golden = await goldenFormSchema()
    backend.eventsFatal = true
    // GET 状态恢复通道：analyzed + 决策快照（done 事件窗口期丢失的兜底形态）
    backend.analysisStatusResult = {
      fields: [confirmedServerDecision(golden.fields[0]!.id, golden.fields[0]!.label)]
    }
    await service.prepareTaskFiles(taskId)
    await service.analyzeTask(taskId)
    // 泵体致命失败 → 对账发现远端已完成 → 补写决策推进审核态
    await waitForTaskStatus(service, taskId, 'awaiting_confirmation')
    expect(service.getTask(taskId).decisions).toHaveLength(1)
    expect(countDecisionTables(dbPath, taskId).decisions).toBe(1)
    // 对账确实消费了 GET 状态通道
    expect(backend.callsWith('GET', '/api/tasks/remote-task-1').length).toBeGreaterThan(0)
  })

  it('恢复对账失败兜底：远端未完成时按失败映射落库（不静默断流）', async () => {
    const { service, backend, taskId } = await setupFormFillWorkspace()
    backend.eventsFatal = true
    await service.prepareTaskFiles(taskId)
    await service.analyzeTask(taskId)
    await waitForTaskStatus(service, taskId, 'failed')
    expect(service.getTask(taskId).error).toMatchObject({ code: 'TASK_NOT_FOUND' })
  })

  it('本地取消优先不复活：取消后事件流失败且远端 analyzed，终态保持 cancelled 且零决策', async () => {
    const { service, backend, taskId } = await setupFormFillWorkspace()
    const golden = await goldenFormSchema()
    // 事件流门：resolve 前 /events 不返回（确定性制造"取消发生在失败到达前"的时序）
    let releaseEvents: () => void = () => undefined
    backend.eventsGate = new Promise<void>((resolve) => {
      releaseEvents = resolve
    })
    backend.analysisStatusResult = {
      fields: [confirmedServerDecision(golden.fields[0]!.id, golden.fields[0]!.label)]
    }
    await service.prepareTaskFiles(taskId)
    await service.analyzeTask(taskId)
    // 订阅已建立（请求被门挂起）→ 本地取消（终态落库 + 泵中止）
    await vi.waitFor(
      () => {
        if (backend.callsWith('GET', '/api/tasks/remote-task-1/events').length === 0) {
          throw new Error('SSE 订阅尚未建立')
        }
      },
      { timeout: 2_000, interval: 10 }
    )
    const cancelled = service.cancelTask(taskId)
    expect(cancelled.status).toBe('cancelled')
    // 放行事件流：404 致命失败触发对账，但本地已终态（cancelled 优先，不复活）
    backend.eventsFatal = true
    releaseEvents()
    await vi.waitFor(
      () => {
        if (backend.eventsResponded === 0) throw new Error('事件流尚未返回')
      },
      { timeout: 2_000, interval: 10 }
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(service.getTask(taskId)).toMatchObject({ status: 'cancelled' })
    expect(service.getTask(taskId).decisions).toHaveLength(0)
  })

  it('审核确认真实写入：submitReview 冻结 final_value 后确认产出真实 xlsx 并 completed', async () => {
    const workspace = await driveToConfirmation([GOLDEN_FIELD_B3])
    const { service, taskId, rootDir } = workspace
    // 风险处理交互正常生效：人工补值冻结本地 final_value（field_decision 五表）
    const reviewed = service.submitReview(taskId, {
      decisions: [{ fieldId: GOLDEN_FIELD_B3, action: 'manual_input', value: '人工核定的值' }]
    })
    expect(reviewed).toMatchObject({ status: 'awaiting_confirmation' })
    expect(reviewed.decisions[0]).toMatchObject({ finalValue: '人工核定的值', userModified: true })

    // 原件副本字节快照（OUT-002：写入前后原件不可变断言的对照基准）
    const originalPath = join(
      rootDir,
      readArtifactPathRefsOf(workspace.dbPath, taskId, 'original_excel')[0]!
    )
    const originalBefore = await readFile(originalPath)

    const confirmed = await service.confirmTask(taskId)
    expect(confirmed).toMatchObject({ status: 'completed', progress: 100 })

    // 原件字节前后不变；输出是确定性路径上的真实新文件且值已落位
    expect(await readFile(originalPath)).toEqual(originalBefore)
    const outputPath = join(rootDir, 'tasks', taskId, 'outputs', 'filled_v3_1.xlsx')
    const outputBytes = await readFile(outputPath)
    const outputBook = await readWorkbook(outputBytes, '目标表_已填写.xlsx')
    const cellC3 = outputBook.sheets
      .find((sheet) => sheet.name === '申请表')
      ?.cells.find((cell) => cell.address === 'C3')
    expect(cellC3?.value).toBe('人工核定的值')

    // 产物登记两行：output_excel（buildFilledOutputFileName 命名）+ report。
    // issues 断言【阶段 8 步骤 3 改写】：confirm 已执行真实校验序列（validateFill
    // 值规则 + validateWriteConsistency 读回核对）——合法决策 + 写入一致时如实为
    // 空清单，并逐项核对报告统计（人工修改单字段的已知决策集）。
    expect(confirmed.artifacts?.map((artifact) => artifact.artifactType)).toEqual([
      'original_excel',
      'output_excel',
      'report'
    ])
    expect(confirmed.outputFileName).toBe('目标表_已填写.xlsx')
    expect(confirmed.validationIssues).toEqual([])
    const reportArtifact = confirmed.artifacts?.find(
      (artifact) => artifact.artifactType === 'report'
    )
    const reportText = await readFile(
      join(rootDir, readArtifactPathRefsOf(workspace.dbPath, taskId, 'report')[0]!),
      'utf8'
    )
    expect(reportArtifact?.fileName).toBe('目标表_报告.json')
    expect(JSON.parse(reportText)).toMatchObject({
      taskId,
      // 单字段人工修改（manual_input）：recognized=1、suggested=0（Confirmed 但
      // userModified=true）、userModified=1、risks=0（真实校验零命中）
      recognized: 1,
      suggested: 0,
      userModified: 1,
      inferred: 0,
      missing: 0,
      conflicts: 0,
      risks: 0,
      issues: []
    })
  })

  it('存量任务兜底【实测修复】：无 original_excel 产物行时按目标文件副本回查仍可确认写入', async () => {
    // 阶段 7 波次 3 之前 prepare 的存量 real 任务没有登记原件产物行（修复只对
    // 之后的 prepare 生效，用户实测任务卡在"找不到可用的原件副本"）——确认链路
    // 应按目标文件行回查任务目录副本（mock 分支同款口径），链路完整走通。
    const workspace = await driveToConfirmation([GOLDEN_FIELD_B3])
    const { service, taskId, rootDir } = workspace
    // 模拟存量任务：剥掉 prepare 登记的全部产物行（目标文件副本仍在磁盘）
    const db = openDatabase(workspace.dbPath)
    db.prepare('DELETE FROM task_artifact WHERE task_id = ?').run(taskId)
    closeDatabase(db)

    const confirmed = await service.confirmTask(taskId)
    expect(confirmed).toMatchObject({ status: 'completed', progress: 100 })
    // 写入产物照常落位（原件字节来源=目标文件任务副本）
    const outputPath = join(rootDir, 'tasks', taskId, 'outputs', 'filled_v3_1.xlsx')
    const outputBook = await readWorkbook(await readFile(outputPath), '目标表_已填写.xlsx')
    const cellC3 = outputBook.sheets
      .find((sheet) => sheet.name === '申请表')
      ?.cells.find((cell) => cell.address === 'C3')
    expect(cellC3?.value).toBe('张明远')
  })
})

// ===== 阶段 7 步骤 6：real 模式审核确认真实链路（写入 → resume → 产物登记 → completed） =====
describe('real 模式：审核确认真实写入链路', () => {
  it('确认成功：resume 上送最小字段集与输出事实（accept 形态），产物登记 output_excel + report 两行', async () => {
    const workspace = await driveToConfirmation([GOLDEN_FIELD_B3])
    const { service, backend, taskId, rootDir, dbPath } = workspace
    const confirmed = await service.confirmTask(taskId)

    expect(confirmed).toMatchObject({ status: 'completed', analysisVersion: 3 })
    // resume 载荷：analysis_version 为服务端计数器当前值（GET 状态权威来源，
    // 与本地"输入集合语义"版本 3 解耦）；fields 只带最小字段集（无
    // label/candidates/sources 等展示事实）；output 携带文件名与内容指纹
    const outputPath = join(rootDir, 'tasks', taskId, 'outputs', 'filled_v3_1.xlsx')
    const outputHash = createHash('sha256')
      .update(await readFile(outputPath))
      .digest('hex')
    expect(resumeBodies(backend)).toEqual([
      {
        analysis_version: 1,
        fields: [
          {
            field_id: GOLDEN_FIELD_B3,
            action: 'accept',
            final_value: '张明远',
            user_modified: false
          }
        ],
        output: { file_name: '目标表_已填写.xlsx', content_hash: outputHash }
      }
    ])
    // 产物行与内容指纹一致（output_excel 的登记 Hash = 磁盘文件 SHA-256）
    expect(readArtifactPathRefsOf(dbPath, taskId, 'output_excel')).toEqual([
      `tasks/${taskId}/outputs/filled_v3_1.xlsx`
    ])
    const artifactHash = (() => {
      const db = openDatabase(dbPath)
      try {
        const row = db
          .prepare(
            "SELECT content_hash FROM task_artifact WHERE task_id = ? AND artifact_type = 'output_excel'"
          )
          .get(taskId) as { content_hash: string }
        return row.content_hash
      } finally {
        closeDatabase(db)
      }
    })()
    expect(artifactHash).toBe(outputHash)
    expect(backend.resumeAcceptCount).toBe(1)
  })

  it('resume 字段组装：人工修改回传 manual_input，空终值回传 keep_empty（不发空字符串）', async () => {
    const workspace = await setupFormFillWorkspace()
    const golden = await goldenFormSchema()
    // B3（必填）人工补值、B6（选填、已有值）保持为空 → awaiting_confirmation
    workspace.backend.analysisFields = [
      inferredServerDecision(GOLDEN_FIELD_B3, golden.fields[0]!.label),
      // B6（证件类型）为选填字段：决策 required=false 才允许 keep_empty 通过门禁
      { ...inferredServerDecision('field-申请表-B6', '证件类型'), required: false }
    ]
    await workspace.service.prepareTaskFiles(workspace.taskId)
    await workspace.service.analyzeTask(workspace.taskId)
    await waitForTaskStatus(workspace.service, workspace.taskId, 'awaiting_user_input')
    workspace.service.submitReview(workspace.taskId, {
      decisions: [
        { fieldId: GOLDEN_FIELD_B3, action: 'manual_input', value: '人工核定的值' },
        { fieldId: 'field-申请表-B6', action: 'keep_empty' }
      ]
    })
    const confirmed = await workspace.service.confirmTask(workspace.taskId)
    expect(confirmed.status).toBe('completed')

    const [body] = resumeBodies(workspace.backend)
    expect(body?.fields).toEqual([
      {
        field_id: GOLDEN_FIELD_B3,
        action: 'manual_input',
        final_value: '人工核定的值',
        user_modified: true
      },
      { field_id: 'field-申请表-B6', action: 'keep_empty', user_modified: true }
    ])
    // keep_empty 条目不携带 final_value 键（extra=forbid 服务端冻结口径）
    expect('final_value' in (body?.fields[1] ?? {})).toBe(false)
  })

  it('覆盖确认留痕：已有值被覆盖字段落 user_action（overwrite_confirmed + fields 清单 + 版本关联）', async () => {
    // B6 模板已有值“居民身份证”，Confirmed 终值“张明远”≠旧值 → 覆盖留痕
    const workspace = await driveToConfirmation([GOLDEN_FIELD_B3, 'field-申请表-B6'])
    const { service, taskId, dbPath } = workspace
    await service.confirmTask(taskId)

    const auditRows = readUserActionsOf(dbPath, taskId).filter(
      (row) => row.action === 'overwrite_confirmed'
    )
    expect(auditRows).toHaveLength(1)
    expect(JSON.parse(auditRows[0]!.detail_json!)).toEqual({ fields: ['field-申请表-B6'] })
    expect(auditRows[0]!.analysis_version_id).not.toBeNull()
  })

  it('无覆盖字段不落审计行；覆盖留痕后状态快照仍通过契约 Schema（activities 过滤契约外动作）', async () => {
    // B3 无模板已有值 → 确认成功但零 overwrite_confirmed 行
    const noOverwrite = await driveToConfirmation([GOLDEN_FIELD_B3])
    await noOverwrite.service.confirmTask(noOverwrite.taskId)
    expect(
      readUserActionsOf(noOverwrite.dbPath, noOverwrite.taskId).filter(
        (row) => row.action === 'overwrite_confirmed'
      )
    ).toHaveLength(0)

    // 覆盖场景：审计行存在，但组装态 activities 只含契约动作、整态可过 IPC 边界校验
    const overwrite = await driveToConfirmation([GOLDEN_FIELD_B3, 'field-申请表-B6'])
    const confirmed = await overwrite.service.confirmTask(overwrite.taskId)
    expect(confirmed.activities?.map((activity) => activity.action)).toEqual(['result_generated'])
    expect(() => fillTaskStateSchema.parse(confirmed)).not.toThrow()
    // 审计行保留在 user_action 表（不被读回过滤抹除）
    expect(
      readUserActionsOf(overwrite.dbPath, overwrite.taskId).filter(
        (row) => row.action === 'overwrite_confirmed'
      )
    ).toHaveLength(1)
  })

  it('写入失败停留态：原件副本损坏 → EXCEL_WRITE_FAILED（可重试）、任务停留 awaiting_confirmation、无产物行、不触发 resume', async () => {
    const workspace = await driveToConfirmation([GOLDEN_FIELD_B3])
    const { service, taskId, rootDir, dbPath, backend } = workspace
    // 直接破坏原件产物物理副本（写入器的字节来源），制造文件级写入失败
    const originalPath = join(rootDir, readArtifactPathRefsOf(dbPath, taskId, 'original_excel')[0]!)
    await writeFile(originalPath, 'not-a-zip-bytes')

    await expect(service.confirmTask(taskId)).rejects.toMatchObject({
      code: 'EXCEL_WRITE_FAILED',
      retryable: true
    })
    // 停留审核态：决策冻结不回退、无产物行、未伪造 completed、未上送 resume
    const after = service.getTask(taskId)
    expect(after).toMatchObject({ status: 'awaiting_confirmation' })
    expect(after.decisions[0]).toMatchObject({ finalValue: '张明远' })
    expect(
      after.artifacts?.filter((artifact) => artifact.artifactType === 'output_excel')
    ).toHaveLength(0)
    expect(readArtifactPathRefsOf(dbPath, taskId, 'output_excel')).toHaveLength(0)
    expect(backend.callsWith('POST', '/api/tasks/remote-task-1/resume')).toHaveLength(0)
  })

  it('resume 传输失败停留态：Excel 已生成并保留在确定性路径，错误信息说明可重试', async () => {
    const workspace = await driveToConfirmation([GOLDEN_FIELD_B3])
    const { service, taskId, rootDir, dbPath, backend } = workspace
    backend.resumeTransportFailure = true

    await expect(service.confirmTask(taskId)).rejects.toMatchObject({
      code: 'BACKEND_UNREACHABLE',
      retryable: true,
      message: expect.stringContaining('Excel 已生成，提交服务端确认失败')
    })
    // 任务停留 awaiting_confirmation、无产物行；已写输出文件保留（OUT-002 失败保留语义）
    expect(service.getTask(taskId)).toMatchObject({ status: 'awaiting_confirmation' })
    expect(readArtifactPathRefsOf(dbPath, taskId, 'output_excel')).toHaveLength(0)
    const outputPath = join(rootDir, 'tasks', taskId, 'outputs', 'filled_v3_1.xlsx')
    const retained = await readFile(outputPath)
    // 输出是真实写入产物：值已落位（readWorkbook 归一化读回 C3）
    const book = await readWorkbook(retained, '目标表_已填写.xlsx')
    expect(
      book.sheets.find((sheet) => sheet.name === '申请表')?.cells.find((c) => c.address === 'C3')
        ?.value
    ).toBe('张明远')
  })

  it('同版本重试复用：resume 失败后重试成功，已写输出文件字节不变（跳过重写）且产物 Hash 与磁盘一致', async () => {
    const workspace = await driveToConfirmation([GOLDEN_FIELD_B3])
    const { service, taskId, rootDir, dbPath, backend } = workspace
    const outputPath = join(rootDir, 'tasks', taskId, 'outputs', 'filled_v3_1.xlsx')

    // 第一次：传输失败（输出已写、未收口）
    backend.resumeTransportFailure = true
    await expect(service.confirmTask(taskId)).rejects.toMatchObject({ retryable: true })
    const firstBytes = await readFile(outputPath)

    // 第二次：恢复网络重试确认 → completed
    backend.resumeTransportFailure = false
    const confirmed = await service.confirmTask(taskId)
    expect(confirmed).toMatchObject({ status: 'completed' })

    // 幂等复用：输出文件未被重写（exceljs zip 时间戳会导致重写字节漂移，逐字节
    // 相等即证明跳过重写），产物登记的 Hash 与磁盘文件一致
    const secondBytes = await readFile(outputPath)
    expect(secondBytes.equals(firstBytes)).toBe(true)
    const outputArtifact = confirmed.artifacts?.find(
      (artifact) => artifact.artifactType === 'output_excel'
    )
    const db = openDatabase(dbPath)
    let registeredHash = ''
    try {
      const row = db
        .prepare(
          "SELECT content_hash FROM task_artifact WHERE task_id = ? AND artifact_type = 'output_excel'"
        )
        .get(taskId) as { content_hash: string }
      registeredHash = row.content_hash
    } finally {
      closeDatabase(db)
    }
    expect(registeredHash).toBe(createHash('sha256').update(secondBytes).digest('hex'))
    expect(outputArtifact?.fileName).toBe('目标表_已填写.xlsx')
    expect(backend.resumeAcceptCount).toBe(1)
  })

  it('服务端守卫拒绝直传：409 TASK_INVALID_STATE 原码原消息穿透，停留审核态且输出保留', async () => {
    const workspace = await driveToConfirmation([GOLDEN_FIELD_B3])
    const { service, taskId, rootDir, backend } = workspace
    backend.resumeError = {
      code: 'TASK_INVALID_STATE',
      message: '任务状态不允许确认',
      status: 409,
      retryable: false
    }

    await expect(service.confirmTask(taskId)).rejects.toMatchObject({
      code: 'TASK_INVALID_STATE',
      retryable: false,
      message: '任务状态不允许确认'
    })
    expect(service.getTask(taskId)).toMatchObject({ status: 'awaiting_confirmation' })
    // 输出已写保留；未伪造 completed
    expect(existsSync(join(rootDir, 'tasks', taskId, 'outputs', 'filled_v3_1.xlsx'))).toBe(true)
    expect(
      service
        .getTask(taskId)
        .artifacts?.filter((artifact) => artifact.artifactType === 'output_excel')
    ).toHaveLength(0)
  })

  it('重开 v2：completed → awaiting_confirmation → 改值再确认 → 新版本产物（确定性路径递增）+ 二次 resume', async () => {
    const workspace = await driveToConfirmation([GOLDEN_FIELD_B3])
    const { service, taskId, rootDir, backend } = workspace
    await service.confirmTask(taskId)

    // 重开审核：回到 awaiting_confirmation，改值再确认
    const reopened = service.reopenTaskReview(taskId)
    expect(reopened).toMatchObject({ status: 'awaiting_confirmation', progress: 88 })
    service.submitReview(taskId, {
      decisions: [{ fieldId: GOLDEN_FIELD_B3, action: 'manual_input', value: '第二版值' }]
    })
    const confirmedV2 = await service.confirmTask(taskId)

    // 新产物版本 v2：命名带 _v2、确定性路径 filled_v3_2.xlsx、二次 resume（append 语义）
    expect(confirmedV2).toMatchObject({ status: 'completed' })
    expect(confirmedV2.outputFileName).toBe('目标表_已填写_v2.xlsx')
    const v2Path = join(rootDir, 'tasks', taskId, 'outputs', 'filled_v3_2.xlsx')
    const book = await readWorkbook(await readFile(v2Path), '目标表_已填写_v2.xlsx')
    expect(
      book.sheets.find((sheet) => sheet.name === '申请表')?.cells.find((c) => c.address === 'C3')
        ?.value
    ).toBe('第二版值')
    const bodies = resumeBodies(backend)
    expect(bodies).toHaveLength(2)
    expect(bodies[1]?.fields[0]).toMatchObject({
      field_id: GOLDEN_FIELD_B3,
      action: 'manual_input',
      final_value: '第二版值'
    })
    expect(backend.resumeAcceptCount).toBe(2)
    // 旧版本产物保留（版本只增不改）：v1 与 v2 输出并存
    expect(confirmedV2.artifacts?.filter((a) => a.artifactType === 'output_excel')).toHaveLength(2)
  })

  // completed 后直接重跑【阶段 7 步骤 7，阶段 6 偏离⑪收口】：成功版本（completed）
  // 经 startRerun 回 draft 编辑态 → 改提示词派生新版本 → prepare 以新指纹幂等
  // createTask（服务端 restart_version 对应）→ 完整重跑至审核态；旧版本产物
  // （output_excel/report）由不可变语义原样保留可查。既有用例只覆盖"failed →
  // retry → 改输入"起点，本用例补齐 completed 起点的同一链路。
  it('completed 后直接重跑：startRerun → 改提示词新版本 → 新指纹 createTask → 完整重跑，旧版本产物保留', async () => {
    const workspace = await driveToConfirmation([GOLDEN_FIELD_B3])
    const { service, backend, taskId, rootDir, dbPath } = workspace
    const confirmed = await service.confirmTask(taskId)
    expect(confirmed).toMatchObject({ status: 'completed', analysisVersion: 3 })
    expect(confirmed.artifacts?.filter((a) => a.artifactType === 'output_excel')).toHaveLength(1)
    expect(confirmed.artifacts?.filter((a) => a.artifactType === 'report')).toHaveLength(1)

    // 直接重跑：completed → startRerun 回 draft 编辑态（分析版本不动，产物原样保留）
    const rerun = service.startRerun(taskId)
    expect(rerun).toMatchObject({ status: 'draft', analysisVersion: 3 })
    expect(rerun.artifacts?.filter((a) => a.artifactType === 'output_excel')).toHaveLength(1)

    // 改提示词：applyPromptChanged 派生新 Analysis Version（本地 v4）
    const changed = service.updateTaskPrompt(taskId, '第二版提示词：重跑口径')
    expect(changed).toMatchObject({ status: 'draft', analysisVersion: 4 })

    // 重新 prepare：幂等 createTask 携带新提示词指纹（与首轮无 prompt 键区分）
    await service.prepareTaskFiles(taskId)
    const prompts = backend
      .callsWith('POST', '/api/tasks')
      .map((call) => (JSON.parse(String(call.body)) as { prompt?: string }).prompt)
    expect(prompts).toEqual([undefined, '第二版提示词：重跑口径'])

    // 完整重跑至审核态：新版本决策落五表
    await service.analyzeTask(taskId)
    await waitForTaskStatus(service, taskId, 'awaiting_confirmation')
    const after = service.getTask(taskId)
    expect(after).toMatchObject({ status: 'awaiting_confirmation', analysisVersion: 4 })
    expect(after.decisions[0]).toMatchObject({ fieldId: GOLDEN_FIELD_B3 })

    // 第二轮确认：新产物版本 v2（确定性路径 filled_v4_2.xlsx）+ 二次 resume（v4）
    const confirmedV2 = await service.confirmTask(taskId)
    expect(confirmedV2).toMatchObject({ status: 'completed', analysisVersion: 4 })
    expect(confirmedV2.outputFileName).toBe('目标表_已填写_v2.xlsx')
    expect(readArtifactPathRefsOf(dbPath, taskId, 'output_excel')).toEqual([
      `tasks/${taskId}/outputs/filled_v3_1.xlsx`,
      `tasks/${taskId}/outputs/filled_v4_2.xlsx`
    ])
    // 旧版本产物保留可查：v1 输出与报告磁盘文件仍存在，产物行跨版本全量读出
    expect(existsSync(join(rootDir, 'tasks', taskId, 'outputs', 'filled_v3_1.xlsx'))).toBe(true)
    expect(existsSync(join(rootDir, 'tasks', taskId, 'outputs', 'filled_v4_2.xlsx'))).toBe(true)
    expect(confirmedV2.artifacts?.filter((a) => a.artifactType === 'report')).toHaveLength(2)
    // resume 版本序列为服务端计数器（首轮 1；改提示词重跑后 restart_version=2），
    // 与本地版本序列 [3, 4] 解耦——analysis_version 权威来源的回归锁定。
    expect(resumeBodies(backend).map((body) => body.analysis_version)).toEqual([1, 2])
  })
})

// ===== 风险字段 AI 草稿批次·步骤 4：real 模式草稿触发、草稿泵与推送 =====
describe('real 模式：字段草稿流（field-draft）', () => {
  /**
   * 驱动填表链路至 awaiting_user_input 并返回首个 golden 字段（Inferred 决策，
   * requiresReview=true）——草稿触发的目标字段（服务端守卫为"字段存在于检查点"）。
   */
  async function driveToRiskReview(): Promise<{
    service: EasyFillService
    backend: StubBackend
    taskId: string
    fieldId: string
  }> {
    const workspace = await setupFormFillWorkspace()
    const golden = await goldenFormSchema()
    workspace.backend.analysisFields = [
      inferredServerDecision(golden.fields[0]!.id, golden.fields[0]!.label)
    ]
    await workspace.service.prepareTaskFiles(workspace.taskId)
    await workspace.service.analyzeTask(workspace.taskId)
    await waitForTaskStatus(workspace.service, workspace.taskId, 'awaiting_user_input')
    return {
      service: workspace.service,
      backend: workspace.backend,
      taskId: workspace.taskId,
      fieldId: golden.fields[0]!.id
    }
  }

  it('触发：multipart 重传来源副本与声明约束；泵收束 done、推送负载过契约、快照终态保留且任务状态零变化', async () => {
    const { service, backend, taskId, fieldId } = await driveToRiskReview()
    const before = service.getTask(taskId)
    const field = before.formSchema?.fields.find((item) => item.id === fieldId)

    const pushes: Array<{ taskId: string; fieldId: string; event: FieldDraftStreamEvent }> = []
    const unsubscribe = service.onFieldDraftStreamEvent((pushTaskId, pushFieldId, event) => {
      pushes.push({ taskId: pushTaskId, fieldId: pushFieldId, event })
    })
    const ack = await service.generateFieldDraft(taskId, fieldId)
    // 回执：fieldId + 远端绑定字段（requestId 供泵绑定流防错接、streamPath 直交订阅）
    expect(ack).toEqual({
      fieldId,
      requestId: 'req-field-draft-1',
      streamPath: '/api/tasks/remote-task-1/events'
    })

    // multipart 载荷：files = 全部来源副本重传（不含目标表），request 域为冻结
    // 声明约束 JSON（可选约束按本地 Form Schema 事实上送，缺省键整体省略）。
    const triggerCall = backend.callsWith('POST', '/api/tasks/remote-task-1/field-draft')[0]
    const form = triggerCall?.body as FormData
    expect(form).toBeInstanceOf(FormData)
    const uploaded = form.getAll('files') as File[]
    expect(uploaded.map((file) => file.name)).toEqual(['来源.txt'])
    await expect(uploaded[0]!.text()).resolves.toBe('来源材料正文：实习与成绩要点……')
    const requestJson = JSON.parse(String(form.get('request'))) as Record<string, unknown>
    expect(requestJson['field_id']).toBe(fieldId)
    if (field?.maxLength !== undefined) {
      expect(requestJson['max_length']).toBe(field.maxLength)
    } else {
      expect('max_length' in requestJson).toBe(false)
    }

    // 泵收束：草稿流订阅建立 → done 终态（快照 status='done'，draftText 为权威终值）
    await vi.waitFor(
      () => {
        if (service.watchFieldDraft(taskId)?.status !== 'done') {
          throw new Error('草稿会话尚未到达 done 终态')
        }
      },
      { timeout: 2_000, interval: 10 }
    )
    expect(service.watchFieldDraft(taskId)).toMatchObject({
      taskId,
      fieldId,
      status: 'done',
      draftText: backend.fieldDraftText
    })

    // 推送事件序对齐冻结契约：meta → status×2 → delta×N（12 字符/段）→ done；
    // 事件全部归属本任务与目标字段，每条负载过 fieldDraftStreamPushSchema。
    const deltaCount = Math.ceil(backend.fieldDraftText.length / 12)
    expect(pushes.map((item) => item.event.event)).toEqual([
      'meta',
      'status',
      'status',
      ...Array.from({ length: deltaCount }, () => 'delta'),
      'done'
    ])
    expect(pushes.every((item) => item.taskId === taskId && item.fieldId === fieldId)).toBe(true)
    for (const push of pushes) {
      expect(() => fieldDraftStreamPushSchema.parse(push)).not.toThrow()
    }
    unsubscribe()

    // 任务状态零变化：草稿是纯辅助动作，不落库、不改聚合快照（逐字段全等）。
    expect(service.getTask(taskId)).toEqual(before)
    // 终态保留：done 后快照仍可读（页面 reload 恢复显示），dispose 清理后为 null。
    expect(service.watchFieldDraft(taskId)).toMatchObject({ status: 'done' })
    service.disposeFieldDraftStream(taskId)
    expect(service.watchFieldDraft(taskId)).toBeNull()
  })

  it('request_id 防错接防御：首条 meta 与回执不一致即判错收束（合成 error 推送、后续事件不再入会）', async () => {
    const { service, backend, taskId, fieldId } = await driveToRiskReview()
    const before = service.getTask(taskId)
    // 模拟"重连跨总线替换错流"：流内 meta 的 request_id 与 202 回执不同源。
    backend.fieldDraftStreamRequestId = 'req-other-bus'

    const kinds: string[] = []
    const unsubscribe = service.onFieldDraftStreamEvent((_pushTaskId, _pushFieldId, event) => {
      kinds.push(event.event)
    })
    const ack = await service.generateFieldDraft(taskId, fieldId)
    expect(ack.requestId).toBe('req-field-draft-1')
    await vi.waitFor(
      () => {
        if (service.watchFieldDraft(taskId)?.status !== 'error') {
          throw new Error('草稿会话尚未判错收束')
        }
      },
      { timeout: 2_000, interval: 10 }
    )
    unsubscribe()

    // 事件序：meta（已入会广播）→ 本地合成 error；判错后订阅收束，流内其余
    // status/delta/done 事件不再进入会话（错接的增量绝不能写进本会话）。
    expect(kinds).toEqual(['meta', 'error'])
    expect(service.watchFieldDraft(taskId)).toMatchObject({ status: 'error', draftText: '' })
    // 任务状态零变化（判错收束同样不产生任务级副作用）。
    expect(service.getTask(taskId)).toEqual(before)
  })

  it('本地守卫：非风险处理态拒绝（TASK_STATE_MISMATCH）、字段未命中拒绝、在跑会话二次触发本地拒绝（与后端仲裁双保险）', async () => {
    const workspace = await setupFormFillWorkspace()
    const { service, backend, taskId } = workspace
    const golden = await goldenFormSchema()

    // draft 态（文件就绪未分析）：状态守卫拒绝，不发起远程触发。
    await service.prepareTaskFiles(taskId)
    await expect(service.generateFieldDraft(taskId, golden.fields[0]!.id)).rejects.toMatchObject({
      code: 'TASK_STATE_MISMATCH'
    })
    expect(backend.callsWith('POST', '/api/tasks/remote-task-1/field-draft')).toHaveLength(0)

    // 推进至 awaiting_user_input：字段未命中守卫（fieldId 不在检查点决策中）。
    backend.analysisFields = [inferredServerDecision(golden.fields[0]!.id, golden.fields[0]!.label)]
    await service.analyzeTask(taskId)
    await waitForTaskStatus(service, taskId, 'awaiting_user_input')
    await expect(
      service.generateFieldDraft(taskId, 'field-not-in-checkpoint')
    ).rejects.toMatchObject({ code: 'TASK_FIELD_NOT_FOUND' })

    // 在跑会话并发守卫：/events 请求被门挂起（202 已受理、会话已登记、无终态），
    // 第二次触发被本地拒绝（同码同义于服务端 409 仲裁）。
    let releaseEvents: () => void = () => undefined
    backend.eventsGate = new Promise<void>((resolve) => {
      releaseEvents = resolve
    })
    const first = await service.generateFieldDraft(taskId, golden.fields[0]!.id)
    expect(first.requestId).toBe('req-field-draft-1')
    await expect(service.generateFieldDraft(taskId, golden.fields[0]!.id)).rejects.toMatchObject({
      code: 'TASK_INVALID_STATE',
      details: { reason: 'field_draft_in_progress' }
    })

    // 收尾：放行事件流并等待终态（保证后台泵收束后再清理工作区）。
    releaseEvents()
    await vi.waitFor(
      () => {
        if (service.watchFieldDraft(taskId)?.status !== 'done') {
          throw new Error('草稿会话尚未到达 done 终态')
        }
      },
      { timeout: 2_000, interval: 10 }
    )
  })

  it('触发失败（POST /field-draft 409 异字段仲裁）：拒绝抛错且不登记会话、不建立新订阅、任务状态零变化', async () => {
    const { service, backend, taskId, fieldId } = await driveToRiskReview()
    const before = service.getTask(taskId)
    backend.fieldDraftError = {
      code: 'TASK_INVALID_STATE',
      message: '已有其他字段草稿正在生成',
      status: 409,
      retryable: false,
      details: { reason: 'field_draft_in_progress' }
    }
    const eventsCallsBefore = backend.callsWith('GET', '/api/tasks/remote-task-1/events').length
    await expect(service.generateFieldDraft(taskId, fieldId)).rejects.toMatchObject({
      code: 'TASK_INVALID_STATE',
      retryable: false
    })
    // 受理失败：无会话、无推送出口事件、不新增 SSE 订阅（分析泵既有订阅不重复）。
    expect(service.watchFieldDraft(taskId)).toBeNull()
    expect(backend.callsWith('GET', '/api/tasks/remote-task-1/events')).toHaveLength(
      eventsCallsBefore
    )
    // 任务状态零变化（触发失败不产生任务级副作用，可安全重试）。
    expect(service.getTask(taskId)).toEqual(before)
  })
})

// ===== 阶段 8 步骤 3：real 链路统一校验、报告统计与清理摘要 =====
describe('real 模式：confirm 校验序列与统一报告（阶段 8 步骤 3）', () => {
  it('校验执行与统计逐项：非法电话 warning + 证件号码超长 error 进报告，issues 落 validation_issue 表', async () => {
    // 已知决策集：B3 合法姓名（零命中）、B4 证件号码 19 字（>maxLength=18 → length
    // error）、B10 联系电话非号码形态（标签启发式 → format warning）。
    const workspace = await driveToConfirmationWithDecisions([
      confirmedServerDecisionWithValue(GOLDEN_FIELD_B3, '姓名*', '张明远'),
      confirmedServerDecisionWithValue(
        'field-申请表-B4',
        '证件号码*（18位）',
        '110101200001011234X5'
      ),
      confirmedServerDecisionWithValue('field-申请表-B10', '联系电话（≤11位）', '见个人简历')
    ])
    const { service, taskId, rootDir, dbPath } = workspace

    const confirmed = await service.confirmTask(taskId)
    // 校验 issue 不阻断完成：任务照常 completed，用户可"返回审核"修正。
    expect(confirmed).toMatchObject({ status: 'completed', progress: 100 })

    // 报告统计逐项断言（每个数字与构造的决策集一一对应）：
    // 三字段全 Confirmed 且未被人工修改 → suggested=3、userModified=0；
    // 非空终值 → missing=0；无 Conflict/Inferred 决策；risks=issues 数=2。
    expect(confirmed.report).toMatchObject({
      recognized: 3,
      suggested: 3,
      userModified: 0,
      inferred: 0,
      missing: 0,
      conflicts: 0,
      risks: 2,
      completionRate: 100,
      sourceCoverageRate: 100
    })
    // 真实校验器输出：类型/严重度/字段定位逐条可断（message 从宽：非空即可）。
    expect(
      confirmed.validationIssues?.map((issue) => ({
        fieldId: issue.fieldId,
        type: issue.type,
        severity: issue.severity
      }))
    ).toEqual([
      { fieldId: 'field-申请表-B4', type: 'length', severity: 'error' },
      { fieldId: 'field-申请表-B10', type: 'format', severity: 'warning' }
    ])
    for (const issue of confirmed.validationIssues ?? []) {
      expect(issue.message.length).toBeGreaterThan(0)
    }
    // 零误报：写入器真实写入成功 → write_consistency 无命中。
    expect(confirmed.validationIssues?.some((issue) => issue.type === 'write_consistency')).toBe(
      false
    )

    // issues 经既有先删后插通道落 validation_issue 表（该活动版本恰 2 行）。
    expect(countValidationIssues(dbPath, taskId)).toBe(2)
    // 报告 JSON 产物快照与状态同源（issues 全量 + 统计一致）。
    const [reportJson] = await readReportJsonFiles(rootDir, dbPath, taskId)
    expect(reportJson).toMatchObject({
      risks: 2,
      issues: [
        { fieldId: 'field-申请表-B4', type: 'length', severity: 'error' },
        { fieldId: 'field-申请表-B10', type: 'format', severity: 'warning' }
      ]
    })
  })

  it('无问题路径：合法决策集 + 写入一致 → issues 恒空且统计一致（零误报回归）', async () => {
    const workspace = await driveToConfirmationWithDecisions([
      confirmedServerDecisionWithValue(GOLDEN_FIELD_B3, '姓名*', '张明远'),
      confirmedServerDecisionWithValue('field-申请表-B5', '就读院校*', '某某大学')
    ])
    const { service, taskId, dbPath } = workspace

    const confirmed = await service.confirmTask(taskId)
    expect(confirmed).toMatchObject({ status: 'completed' })
    expect(confirmed.validationIssues).toEqual([])
    expect(confirmed.report).toMatchObject({
      recognized: 2,
      suggested: 2,
      userModified: 0,
      inferred: 0,
      missing: 0,
      conflicts: 0,
      risks: 0,
      completionRate: 100,
      sourceCoverageRate: 100
    })
    expect(countValidationIssues(dbPath, taskId)).toBe(0)
  })

  it('重开审核修正：v1 带电话 warning → 修正后 v2 报告为新版本且 risks 清零（先删后插，v1 快照保留）', async () => {
    const workspace = await driveToConfirmationWithDecisions([
      confirmedServerDecisionWithValue(GOLDEN_FIELD_B3, '姓名*', '张明远'),
      confirmedServerDecisionWithValue('field-申请表-B10', '联系电话（≤11位）', '见个人简历')
    ])
    const { service, taskId, rootDir, dbPath } = workspace

    const v1 = await service.confirmTask(taskId)
    expect(v1.report?.risks).toBe(1)
    expect(v1.report?.issues[0]).toMatchObject({
      fieldId: 'field-申请表-B10',
      type: 'format',
      severity: 'warning'
    })
    expect(countValidationIssues(dbPath, taskId)).toBe(1)

    // 返回审核 → 修正电话值 → 再确认：新产物版本（report v2），报告按新决策重算。
    service.reopenTaskReview(taskId)
    service.submitReview(taskId, {
      decisions: [{ fieldId: 'field-申请表-B10', action: 'manual_input', value: '13800000000' }]
    })
    const v2 = await service.confirmTask(taskId)
    expect(v2).toMatchObject({ status: 'completed' })
    // v2 报告为新版本：issues 清零、统计按"1 建议采纳 + 1 人工修改"重算。
    expect(v2.validationIssues).toEqual([])
    expect(v2.report).toMatchObject({ risks: 0, recognized: 2, suggested: 1, userModified: 1 })
    expect(v2.reportRef).toBe(`report://${taskId}-v2`)
    expect(v2.artifacts?.filter((artifact) => artifact.artifactType === 'report')).toHaveLength(2)
    // 先删后插：validation_issue 表只剩 v2 的空集（0 行），旧 v1 行被替换。
    expect(countValidationIssues(dbPath, taskId)).toBe(0)
    // v1 报告 JSON 快照原样保留（版本只增不改）：仍含当时的 warning。
    const reports = await readReportJsonFiles(rootDir, dbPath, taskId)
    expect(reports).toHaveLength(2)
    expect(reports[0]).toMatchObject({ risks: 1 })
    expect(reports[1]).toMatchObject({ risks: 0 })
  })

  it('幂等复用消费 compareCellValue：终值仅空白差异的重试语义等价复用既有输出（字节不变）', async () => {
    const workspace = await driveToConfirmation([GOLDEN_FIELD_B3])
    const { service, backend, taskId, rootDir } = workspace
    const outputPath = join(rootDir, 'tasks', taskId, 'outputs', 'filled_v3_1.xlsx')

    // 第一次：人工输入带首尾空白的值，resume 传输失败（输出已写、未收口）。
    service.submitReview(taskId, {
      decisions: [{ fieldId: GOLDEN_FIELD_B3, action: 'manual_input', value: '  人工核定的值  ' }]
    })
    backend.resumeTransportFailure = true
    await expect(service.confirmTask(taskId)).rejects.toMatchObject({ retryable: true })
    const firstBytes = await readFile(outputPath)

    // 第二次：审核改为去空白同值 → 确认成功。非空终值走 compareCellValue 语义等价
    //（string 口径 trim 后相等）→ 跳过重写复用既有输出，产物字节逐字节不变。
    backend.resumeTransportFailure = false
    service.submitReview(taskId, {
      decisions: [{ fieldId: GOLDEN_FIELD_B3, action: 'manual_input', value: '人工核定的值' }]
    })
    const confirmed = await service.confirmTask(taskId)
    expect(confirmed).toMatchObject({ status: 'completed' })
    expect((await readFile(outputPath)).equals(firstBytes)).toBe(true)
    expect(backend.resumeAcceptCount).toBe(1)
    // 写入一致性核对按语义等价判定：去空白终值与带空白写入面不构成 issue。
    expect(confirmed.validationIssues).toEqual([])
    expect(confirmed.report?.risks).toBe(0)
  })
})

describe('real 模式：清理范围摘要 getCleanupSummary（阶段 8 步骤 3）', () => {
  it('real 有行：temporary_files 摘要映射为契约 camelCase（naive 北京墙钟补 +08:00，带偏移形态透传）', async () => {
    const { service, backend, taskId } = await setupFormFillWorkspace()
    await service.prepareTaskFiles(taskId)
    // 桩后端回显两条登记行：一条 naive 北京墙钟（后端 models.beijing_now 落库语义
    // 的 isoform），一条已带偏移——分别断言补偏移与原样透传。
    backend.statusTemporaryFiles = [
      {
        file_name: '目标表.xlsx',
        is_target: true,
        cleanup_status: 'pending',
        expires_at: '2026-09-08T10:00:00'
      },
      {
        file_name: '来源.txt',
        is_target: false,
        cleanup_status: 'deleted',
        expires_at: '2026-09-07T18:00:00+08:00'
      }
    ]

    const summary = await service.getCleanupSummary(taskId)
    // 本地事实：目标表 + 一份来源共 2 行文件，prepare 登记的 1 份原件产物。
    expect(summary.localFileCount).toBe(2)
    expect(summary.localArtifactCount).toBe(1)
    expect(summary.remoteFiles).toEqual([
      {
        fileName: '目标表.xlsx',
        isTarget: true,
        cleanupStatus: 'pending',
        expiresAt: '2026-09-08T10:00:00+08:00'
      },
      {
        fileName: '来源.txt',
        isTarget: false,
        cleanupStatus: 'deleted',
        expiresAt: '2026-09-07T18:00:00+08:00'
      }
    ])
    // 契约形状（含带偏移 ISO 的 expiresAt）可通过 IPC 出口 Schema。
    expect(() => cleanupSummarySchema.parse(summary)).not.toThrow()
  })

  it('real 无登记行：服务端省略 temporary_files 键 → remoteFiles 为空数组（与降级 null 区分）', async () => {
    const { service, taskId } = await setupFormFillWorkspace()
    await service.prepareTaskFiles(taskId)
    const summary = await service.getCleanupSummary(taskId)
    expect(summary.remoteFiles).toEqual([])
    expect(() => cleanupSummarySchema.parse(summary)).not.toThrow()
  })

  it('real 查询失败：远端不可达 → remoteFiles 如实为 null（本地计数仍返回，不伪造状态）', async () => {
    const { service, backend, taskId } = await setupFormFillWorkspace()
    await service.prepareTaskFiles(taskId)
    backend.statusFetchFailure = true

    const summary = await service.getCleanupSummary(taskId)
    expect(summary).toEqual({ localFileCount: 2, localArtifactCount: 1, remoteFiles: null })
  })
})
