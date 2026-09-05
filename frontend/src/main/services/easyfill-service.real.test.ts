import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LoginInput } from '@shared/contracts/auth'
import { closeDatabase, openDatabase } from '../database'
import { getTaskById } from '../database/repositories/task-repository'
import type { SafeStorageAdapter } from './backend-client/credential-store'
import { EasyFillService } from './easyfill-service'
import type { EasyFillDialogs } from './easyfill-service'
import { computeFileSetHash } from './analysis-mock-engine'

// EasyFillService real 模式分派与映射层集成测试【阶段 5 步骤 10 / SSE 流式改造批次·步骤 8】：
// 以注入桩 fetch 模拟 Flask 信封（登录/任务域端点/SSE 事件流），配合确定性 safeStorage 桩，
// 覆盖 real|mock 分派的关键语义：
// 1. real 登录经后端（login_name 映射、Session 构造、Token 落 credential-store、
//    任务域请求携带 Bearer 头）；
// 2. 生成任务 real 全链路【SSE 批次重构】：prepare（createTask 幂等键 + remote_task_id
//    落库 + multipart 整批上传）→ confirm 触发（202 受理即回 analyzing 快照）→ 后台
//    SSE 订阅（delta 累积入 StreamSession 并推事件出口）→ done 复用写盘/指纹对账/
//    产物登记/completed 落库；
// 3. 同输入重试幂等命中；重新执行改提示词 → 新指纹 → 再次 createTask；
// 4. 失败路径：触发失败（信封错误，confirmTask 拒绝）；流内 error 事件（failed 落库）；
//    cancelled 事件（cancelled 终态）；产物指纹不一致 → 拒绝登记；
// 5. 填表任务在 real 模式保持全 Mock（除登录外零任务域 HTTP）。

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

/** 远程任务状态视图（GET /api/tasks/{id}）。 */
const STATUS_PAYLOAD = {
  task_id: 'remote-task-1',
  client_task_id: 'task-direct-1',
  status: 'files_received',
  task_type: 'generate',
  analysis_version: 1,
  error_code: null,
  prompt_hash: HASH_64,
  file_set_hash: HASH_64,
  provider_binding: BINDING_PAYLOAD,
  created_at: '2026-09-04T10:00:00',
  updated_at: '2026-09-04T10:05:00'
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
        prompt?: string
      }
      const fingerprint = `${body.client_task_id}|${body.file_set_hash}|${body.prompt ?? ''}`
      const idempotent = this.seenFingerprints.has(fingerprint)
      this.seenFingerprints.add(fingerprint)
      return this.json({
        task_id: 'remote-task-1',
        client_task_id: body.client_task_id,
        status: 'created',
        task_type: 'generate',
        analysis_version: 1,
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
      return this.json(STATUS_PAYLOAD)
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
    if (url.pathname === '/api/tasks/remote-task-1/events' && method === 'GET') {
      return this.eventStreamResponse(init)
    }
    return this.error({ code: 'NOT_FOUND', message: `桩未覆盖：${method} ${url.pathname}` }, 404)
  }

  /**
   * 组装 SSE 流响应：事件序 meta → status×4 → delta×N → 终态（done/error/cancelled）。
   * 事件 id 与 delta 载荷 seq 同值、单调递增（对齐服务端冻结契约）。
   */
  private eventStreamResponse(init?: RequestInit): Response {
    const encoder = new TextEncoder()
    const markdown = this.generateMarkdown
    const contentHash =
      this.artifactHashOverride ?? createHash('sha256').update(markdown, 'utf8').digest('hex')
    let seq = 0
    const block = (event: string, data: (seq: number) => unknown): string => {
      seq += 1
      return `event: ${event}\nid: ${seq}\ndata: ${JSON.stringify(data(seq))}\n\n`
    }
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
      last_seq: seq
    }))
    const cancelledBlock = block('cancelled', () => ({ last_seq: seq }))

    let pre: string[]
    let terminal: string | null
    switch (this.streamMode) {
      case 'error':
        pre = [...head]
        terminal = errorBlock
        break
      case 'cancelled':
        pre = [...head]
        terminal = cancelledBlock
        break
      case 'hanging':
        pre = [...head, ...deltaBlocks]
        terminal = null
        break
      default:
        pre = [...head, ...deltaBlocks]
        terminal = doneBlock
    }
    // holdDone：success 模式下先推非终态事件保持连接（供测试断言"快照含已累积文本"）。
    const pendingTerminal = this.holdDone && terminal !== null ? terminal : null
    const blocks =
      pendingTerminal !== null ? pre : [...pre, ...(terminal !== null ? [terminal] : [])]

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (const text of blocks) controller.enqueue(encoder.encode(text))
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
  await writeFile(targetPath, 'target-workbook-bytes', 'utf8')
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
    // createTask 请求体：client_task_id=本地任务 ID、task_type、file_set_hash、prompt 原文
    const createBody = JSON.parse(
      String(backend.callsWith('POST', '/api/tasks')[0]?.body)
    ) as Record<string, unknown>
    expect(createBody).toMatchObject({
      client_task_id: taskId,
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

describe('real 模式：填表任务保持 Mock', () => {
  it('填表全链路走本地 Mock 引擎，除登录外零任务域后端请求', async () => {
    // 对话框脚本：第一次选目标表，第二次选来源（填表链路需要目标表）。
    // 对话框在文件动作时才被调用（惰性），故路径经可变夹具桥接：setupReal 返回后填充。
    let openCount = 0
    const fixture = { sourcePath: '', targetPath: '' }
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
    const { service, backend, sourcePath, targetPath } = await setupReal({ dialogs: scripted })
    fixture.sourcePath = sourcePath
    fixture.targetPath = targetPath

    const draft = service.createTaskDraft({ taskType: 'form_fill', name: 'real 填表任务' })
    await service.setTargetFile(draft.taskId)
    await service.addSourceFiles(draft.taskId)
    await service.prepareTaskFiles(draft.taskId)
    const analyzed = service.analyzeTask(draft.taskId)

    // Mock 决策与 Form Schema（本地引擎），除登录外零任务域后端调用
    expect(analyzed.decisions.length).toBeGreaterThan(0)
    expect(analyzed.formSchema).toBeDefined()
    expect(backend.calls.map((call) => call.path)).toEqual(['/api/auth/login'])
  })
})
