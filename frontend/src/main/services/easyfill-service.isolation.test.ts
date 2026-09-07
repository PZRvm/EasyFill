import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LoginInput } from '@shared/contracts/auth'
import { reviewInputSchema } from '@shared/contracts/task'
import { closeDatabase, openDatabase } from '../database'
import type { SafeStorageAdapter } from './backend-client/credential-store'
import { EasyFillService } from './easyfill-service'
import type { EasyFillDialogs } from './easyfill-service'
import { computeFileSetHash } from './analysis-mock-engine'
import { buildFormSchema, readWorkbook } from './form-schema'

// 新任务隔离负向验收【阶段 8 步骤 7】：同目标表的两个任务先后推进，断言第二个
// 任务的上传 / 分析载荷只含它自己的文件与提示词——零任务一字段值痕迹；并补
// 「历史只读复现零写路径」与「同 fieldId finalValue 互不影响」负向断言。
//
// 断言层选择说明：
// - real 链路在注入 fetch 桩（BackendClient 传输层之下）断言 multipart 文件清单
//   与 analyze 请求体——这是"载荷"最靠外的可观测边界，且不需要触碰
//   easyfill-service / analysis-mock-engine（两者步骤 3 已定稿，本文件只读消费）；
// - mock 链路引擎入参是 analyzeTask 透传的当前任务 sourceFiles，引擎会把收到的
//   fileName/sourceId 原样回嵌进每个候选来源引用——因此断言决策产物的来源引用
//   零任务一痕迹，等价于断言引擎入参零任务一痕迹，无需 spy 或改动引擎。
//
// 两类工作区（real / mock）各自独立临时目录与数据库，绝不触碰真实 userData。

const validLogin: LoginInput = { account: 'demo@easyfill.local', password: 'password123' }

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

/** 场景1目标表夹具（真实 xlsx；两任务共用同一目标表——同 fieldId 的关键前提）。 */
const TARGET_FIXTURE_PATH = join(
  import.meta.dirname,
  'form-schema',
  'fixtures',
  'scenario1-target.xlsx'
)
/** 夹具稳定字段锚点（两任务共用目标表 → 契约层 fieldId 相同）。 */
const GOLDEN_FIELD_B3 = 'field-申请表-B3'

interface RecordedCall {
  method: string
  path: string
  body: string | FormData | null
}

/** 按 remote id 分派的远端任务状态（create 时登记，供 events/status 组装）。 */
interface StubRemoteTask {
  clientTaskId: string
  analysisFields: Record<string, unknown>[]
}

/**
 * 隔离用例专用注入桩：只实现 login / create / upload / analyze / events / status /
 * resume 七个端点（比既有 real 测试的 StubBackend 精简），按 remote id 分派载荷，
 * 记录全部调用供负向断言（multipart 文件清单与请求体原文）。
 */
class IsolationStubBackend {
  readonly calls: RecordedCall[] = []
  private remoteSeq = 0
  private readonly tasks = new Map<string, StubRemoteTask>()

  /** 指定远端任务的 done 决策载荷（analyze 前配置，任务隔离断言的关键注入面）。 */
  setAnalysisFields(remoteTaskId: string, fields: Record<string, unknown>[]): void {
    const task = this.tasks.get(remoteTaskId)
    if (!task) throw new Error(`远端任务未登记：${remoteTaskId}`)
    task.analysisFields = fields
  }

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    this.calls.push({
      method,
      path: url.pathname,
      body: (init?.body as string | FormData | null) ?? null
    })
    if (url.pathname === '/api/auth/login' && method === 'POST') {
      return this.json({ token: STUB_JWT, expires_at: '2026-09-05T00:00:00' })
    }
    if (url.pathname === '/api/tasks' && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as {
        client_task_id: string
        task_type: string
        file_set_hash: string
        prompt?: string
      }
      // 每次 create 派生独立 remote id：两任务的上传/分析调用按 id 天然分流。
      this.remoteSeq += 1
      const remoteTaskId = `remote-task-${this.remoteSeq}`
      this.tasks.set(remoteTaskId, { clientTaskId: body.client_task_id, analysisFields: [] })
      return this.json({
        task_id: remoteTaskId,
        client_task_id: body.client_task_id,
        status: 'created',
        task_type: body.task_type,
        analysis_version: 1,
        file_set_hash: body.file_set_hash,
        prompt_hash: 'a'.repeat(64),
        provider_binding: BINDING_PAYLOAD,
        idempotent: false,
        created_at: '2026-09-07T10:00:00'
      })
    }
    const remoteMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)(\/.*)?$/)
    if (remoteMatch) {
      const remoteTaskId = remoteMatch[1]
      const suffix = remoteMatch[2] ?? ''
      const task = this.tasks.get(remoteTaskId)
      if (!task) return this.error({ code: 'TASK_NOT_FOUND', message: '任务不存在' }, 404)
      if (suffix === '/files' && method === 'POST') {
        // 上传回执按 multipart 实际清单组装（file_count 与 files 同源，不虚构）。
        const form = (init?.body as FormData | null) ?? new FormData()
        const files = (form.getAll('files') as File[]).map((file) => ({
          file_name: file.name,
          mime_type: file.type || 'application/octet-stream',
          size_bytes: file.size,
          content_hash: 'a'.repeat(64)
        }))
        return this.json({
          task_id: remoteTaskId,
          status: 'files_received',
          file_count: files.length,
          files
        })
      }
      if (suffix === '/analyze' && method === 'POST') {
        return this.json({
          task_id: remoteTaskId,
          status: 'analyzing',
          stream_path: `/api/tasks/${remoteTaskId}/events`,
          analysis_version: 1
        })
      }
      if (suffix === '/events' && method === 'GET') {
        return this.analysisStream(remoteTaskId, task.analysisFields)
      }
      if (suffix === '' && method === 'GET') {
        return this.json({
          task_id: remoteTaskId,
          client_task_id: task.clientTaskId,
          status: 'analyzed',
          task_type: 'form_fill',
          analysis_version: 1,
          error_code: null,
          prompt_hash: 'a'.repeat(64),
          file_set_hash: 'a'.repeat(64),
          provider_binding: BINDING_PAYLOAD,
          created_at: '2026-09-07T10:00:00',
          updated_at: '2026-09-07T10:05:00'
        })
      }
      if (suffix === '/resume' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { analysis_version: number }
        return this.json({
          task_id: remoteTaskId,
          status: 'completed',
          analysis_version: body.analysis_version
        })
      }
    }
    return this.error({ code: 'NOT_FOUND', message: `桩未覆盖：${method} ${url.pathname}` }, 404)
  }

  /** 填表分析 SSE 流：meta → status×4 → done（决策载荷按远端任务注入）。 */
  private analysisStream(remoteTaskId: string, fields: Record<string, unknown>[]): Response {
    let seq = 0
    const block = (event: string, data: unknown): string => {
      seq += 1
      return `event: ${event}\nid: ${seq}\ndata: ${JSON.stringify(data)}\n\n`
    }
    const text = [
      block('meta', {
        request_id: `req-analysis-${remoteTaskId}`,
        task_id: remoteTaskId,
        analysis_version: 1,
        provider: { provider_id: 'mock', model_id: 'easyfill-direct-mock-v1' },
        replayed: false
      }),
      ...(['verify_files', 'adapt_inputs', 'analyze_output', 'validate'] as const).map((phase) =>
        block('status', { phase, started_at: '2026-09-07T10:00:00+08:00' })
      ),
      block('done', {
        result: {
          task_id: remoteTaskId,
          status: 'analyzed',
          analysis_version: 1,
          fields
        }
      })
    ].join('')
    return new Response(new TextEncoder().encode(text), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' }
    })
  }

  callsWith(method: string, path: string): RecordedCall[] {
    return this.calls.filter((call) => call.method === method && call.path === path)
  }

  private json(data: unknown, status = 200): Response {
    return new Response(JSON.stringify({ data, error: null, request_id: 'req_stub' }), {
      status,
      headers: { 'content-type': 'application/json', 'x-request-id': 'req_stub' }
    })
  }

  private error(error: { code: string; message: string }, status: number): Response {
    return new Response(
      JSON.stringify({
        data: null,
        error: { code: error.code, message: error.message, retryable: false },
        request_id: 'req_stub'
      }),
      { status, headers: { 'content-type': 'application/json', 'x-request-id': 'req_stub' } }
    )
  }
}

/** 待清理工作区（real 与 mock 共用同一注销逻辑）。 */
interface Workspace {
  rootDir: string
  dbPath: string
  service: EasyFillService
  restoreEnv: () => void
}

const activeWorkspaces: Workspace[] = []
let envBackup: { connection?: string; baseUrl?: string } | null = null

afterEach(async () => {
  let workspace = activeWorkspaces.pop()
  while (workspace) {
    workspace.service.close()
    await rm(workspace.rootDir, { recursive: true, force: true })
    workspace.restoreEnv()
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

/** real 模式注入（构造期环境变量通道，与既有 real 测试同口径）。 */
function enterRealMode(): () => void {
  envBackup = {
    connection: process.env['EASYFILL_BACKEND_CONNECTION'],
    baseUrl: process.env['EASYFILL_FLASK_BASE_URL']
  }
  process.env['EASYFILL_BACKEND_CONNECTION'] = 'real'
  process.env['EASYFILL_FLASK_BASE_URL'] = 'http://127.0.0.1:15974'
  return () => {
    if (envBackup?.connection === undefined) delete process.env['EASYFILL_BACKEND_CONNECTION']
    else process.env['EASYFILL_BACKEND_CONNECTION'] = envBackup?.connection
    if (envBackup?.baseUrl === undefined) delete process.env['EASYFILL_FLASK_BASE_URL']
    else process.env['EASYFILL_FLASK_BASE_URL'] = envBackup?.baseUrl
  }
}

/**
 * 服务端 Confirmed 决策条目（snake_case；终值按用例注入以便负向断言区分两任务）。
 * 来源引用按任务自己的来源文件名声明（Confirmed 必须至少携带一个来源引用）。
 */
function confirmedDecision(
  fieldId: string,
  label: string,
  value: string,
  sourceFileName: string
): Record<string, unknown> {
  const sourceRef = { source_id: 'source-1', file_name: sourceFileName }
  return {
    field_id: fieldId,
    label,
    required: true,
    status: 'Confirmed',
    proposed_value: value,
    candidates: [{ value, sources: [sourceRef], confidence: 0.98 }],
    sources: [sourceRef],
    user_modified: false,
    requires_review: false
  }
}

/** 等待任务到达指定状态（real 分析泵在后台推进，终态落库需轮询）。 */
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

/** 经第二连接统计指定表的行数（只读负向断言的 before/after 观察点）。 */
function countRows(dbPath: string, sql: string, ...params: unknown[]): number {
  const db = openDatabase(dbPath)
  try {
    return (db.prepare(sql).get(...params) as { c: number }).c
  } finally {
    closeDatabase(db)
  }
}

describe('新任务隔离负向验收（real 模式）【阶段 8 步骤 7】', () => {
  it('完成任务一后驱动任务二：上传/分析载荷只含任务二文件与提示词，零任务一痕迹', async () => {
    // ---- 工作区：两任务共用同一目标表（真实 xlsx），来源与提示词各自独立 ----
    const restoreEnv = enterRealMode()
    const rootDir = await mkdtemp(join(tmpdir(), 'easyfill-isolation-real-'))
    const userFiles = join(rootDir, 'user-files')
    await mkdir(userFiles, { recursive: true })
    const targetPath = join(userFiles, '目标表.xlsx')
    const sourceAPath = join(userFiles, '来源A.txt')
    const sourceBPath = join(userFiles, '来源B.txt')
    await writeFile(targetPath, await readFile(TARGET_FIXTURE_PATH))
    await writeFile(sourceAPath, '任务一来源材料正文：只属于任务一的独占内容', 'utf8')
    await writeFile(sourceBPath, '任务二来源材料正文：只属于任务二的独占内容', 'utf8')
    const backend = new IsolationStubBackend()
    // 对话框脚本（按消费顺序）：任务一目标表 → 任务一来源A → 任务二目标表 → 任务二来源B。
    let openCount = 0
    const dialogPlan = [[targetPath], [sourceAPath], [targetPath], [sourceBPath]] as ReadonlyArray<
      readonly string[]
    >
    const dialogs: EasyFillDialogs = {
      showOpenDialog: async () => {
        const batch = dialogPlan[openCount] ?? []
        openCount += 1
        return { canceled: batch.length === 0, filePaths: [...batch] }
      },
      showSaveDialog: async () => ({ canceled: true })
    }
    const service = new EasyFillService({
      dbPath: join(rootDir, 'easyfill.db'),
      tasksRootDir: rootDir,
      libraryRootDir: join(rootDir, 'library'),
      dialogs,
      fetch: backend.fetch,
      safeStorage: fakeSafeStorage
    })
    await service.login(validLogin)
    activeWorkspaces.push({ rootDir, dbPath: join(rootDir, 'easyfill.db'), service, restoreEnv })
    const dbPath = join(rootDir, 'easyfill.db')

    // 黄金 Form Schema（真实模块构建，取 B3 锚点标签供决策载荷对齐）。
    const golden = buildFormSchema(
      'golden-isolation',
      await readWorkbook(await readFile(TARGET_FIXTURE_PATH), '目标表.xlsx')
    )
    const b3Label = golden.fields.find((field) => field.id === GOLDEN_FIELD_B3)?.label ?? '姓名'
    const TASK_ONE_VALUE = '任务一终值-张明远'
    const TASK_TWO_VALUE = '任务二终值-李逍遥'

    // ---- 任务一：完整走到 completed（分析 → 审核 → 确认） ----
    const draftOne = service.createTaskDraft({ taskType: 'form_fill', name: '隔离任务一' })
    await service.setTargetFile(draftOne.taskId)
    await service.addSourceFiles(draftOne.taskId)
    service.updateTaskPrompt(draftOne.taskId, '任务一提示词：整理A材料')
    await service.prepareTaskFiles(draftOne.taskId)
    backend.setAnalysisFields('remote-task-1', [
      confirmedDecision(GOLDEN_FIELD_B3, b3Label, TASK_ONE_VALUE, '来源A.txt')
    ])
    await service.analyzeTask(draftOne.taskId)
    await waitForTaskStatus(service, draftOne.taskId, 'awaiting_confirmation')
    const confirmedOne = await service.confirmTask(draftOne.taskId)
    expect(confirmedOne.status).toBe('completed')

    // ---- 任务二：同目标表、独立来源与提示词，驱动分析 ----
    const draftTwo = service.createTaskDraft({ taskType: 'form_fill', name: '隔离任务二' })
    await service.setTargetFile(draftTwo.taskId)
    await service.addSourceFiles(draftTwo.taskId)
    service.updateTaskPrompt(draftTwo.taskId, '任务二提示词：整理B材料')
    await service.prepareTaskFiles(draftTwo.taskId)
    backend.setAnalysisFields('remote-task-2', [
      confirmedDecision(GOLDEN_FIELD_B3, b3Label, TASK_TWO_VALUE, '来源B.txt')
    ])
    await service.analyzeTask(draftTwo.taskId)
    await waitForTaskStatus(service, draftTwo.taskId, 'awaiting_confirmation')

    // ---- 断言一：任务二的上传 multipart 只含自己的文件（目标表在前 + 来源B） ----
    const uploadOne = backend.callsWith('POST', '/api/tasks/remote-task-1/files')[0]?.body
    const uploadTwo = backend.callsWith('POST', '/api/tasks/remote-task-2/files')[0]?.body
    expect(uploadOne).toBeInstanceOf(FormData)
    expect(uploadTwo).toBeInstanceOf(FormData)
    expect((uploadOne as FormData).getAll('files').map((f) => (f as File).name)).toEqual([
      '目标表.xlsx',
      '来源A.txt'
    ])
    expect((uploadTwo as FormData).getAll('files').map((f) => (f as File).name)).toEqual([
      '目标表.xlsx',
      '来源B.txt'
    ])
    // 负向：任务二上传清单零任务一来源痕迹。
    const uploadTwoNames = (uploadTwo as FormData)
      .getAll('files')
      .map((f) => (f as File).name)
      .join(',')
    expect(uploadTwoNames).not.toContain('来源A')

    // ---- 断言二：任务二的 analyze 请求体零任务一痕迹 ----
    const analyzeOneBody = String(
      backend.callsWith('POST', '/api/tasks/remote-task-1/analyze')[0]?.body
    )
    const analyzeTwoBody = String(
      backend.callsWith('POST', '/api/tasks/remote-task-2/analyze')[0]?.body
    )
    const analyzeTwo = JSON.parse(analyzeTwoBody) as {
      form_schema: { workbook_name: string }
      target_file_name: string
      sources: Array<{ source_id: string; file_name: string }>
      prompt?: string
    }
    // 载荷 = 当前任务文件集 + 当前提示词：来源声明只有来源B，提示词是任务二的。
    expect(analyzeTwo.sources).toEqual([{ source_id: 'source-1', file_name: '来源B.txt' }])
    expect(analyzeTwo.target_file_name).toBe('目标表.xlsx')
    expect(analyzeTwo.form_schema.workbook_name).toBe('目标表.xlsx')
    expect(analyzeTwo.prompt).toBe('任务二提示词：整理B材料')
    // 负向：请求体原文不含任务一的来源名 / 提示词 / 决策终值（零字段值痕迹）。
    expect(analyzeTwoBody).not.toContain('来源A')
    expect(analyzeTwoBody).not.toContain('任务一提示词')
    expect(analyzeTwoBody).not.toContain(TASK_ONE_VALUE)
    // 对照组：任务一的请求体确实携带过这些痕迹（证明负向断言有效非空洞）。
    expect(analyzeOneBody).toContain('来源A')
    expect(analyzeOneBody).toContain('任务一提示词：整理A材料')

    // ---- 断言三：create 幂等键按任务隔离（client_task_id 与文件集指纹各自独立） ----
    const createOne = JSON.parse(String(backend.callsWith('POST', '/api/tasks')[0]?.body)) as {
      client_task_id: string
      file_set_hash: string
      prompt?: string
    }
    const createTwo = JSON.parse(String(backend.callsWith('POST', '/api/tasks')[1]?.body)) as {
      client_task_id: string
      file_set_hash: string
      prompt?: string
    }
    expect(createOne.client_task_id).not.toBe(createTwo.client_task_id)
    expect(createTwo.prompt).toBe('任务二提示词：整理B材料')
    const taskTwo = service.getTask(draftTwo.taskId)
    expect(createTwo.file_set_hash).toBe(
      computeFileSetHash([taskTwo.targetFile!, ...(taskTwo.sourceFiles ?? [])])
    )
    expect(createTwo.file_set_hash).not.toBe(createOne.file_set_hash)

    // ---- 断言四：同 fieldId 的 finalValue 互不影响（任务一不被任务二污染，反之亦然） ----
    const taskOneAfter = service.getTask(draftOne.taskId)
    expect(taskOneAfter.status).toBe('completed')
    expect(
      taskOneAfter.decisions.find((decision) => decision.fieldId === GOLDEN_FIELD_B3)?.finalValue
    ).toBe(TASK_ONE_VALUE)
    expect(
      taskTwo.decisions.find((decision) => decision.fieldId === GOLDEN_FIELD_B3)?.finalValue
    ).toBe(TASK_TWO_VALUE)

    // ---- 断言五：五表按任务隔离（任务二分析只给自己写决策行） ----
    const decisionsOf = (taskId: string): number =>
      countRows(
        dbPath,
        `SELECT COUNT(*) AS c FROM field_decision fd
         JOIN analysis_version av ON av.id = fd.analysis_version_id
         WHERE av.task_id = ?`,
        taskId
      )
    expect(decisionsOf(draftOne.taskId)).toBe(1)
    expect(decisionsOf(draftTwo.taskId)).toBe(1)
  })

  it('历史只读复现负向：listVersions/getVersionDetail 零写路径且不改变任务状态', async () => {
    // 复用上一用例的装配方式，但只需推进到两任务 analyzed/awaiting_confirmation。
    const restoreEnv = enterRealMode()
    const rootDir = await mkdtemp(join(tmpdir(), 'easyfill-isolation-readonly-'))
    const userFiles = join(rootDir, 'user-files')
    await mkdir(userFiles, { recursive: true })
    const targetPath = join(userFiles, '目标表.xlsx')
    const sourceAPath = join(userFiles, '来源A.txt')
    const sourceBPath = join(userFiles, '来源B.txt')
    await writeFile(targetPath, await readFile(TARGET_FIXTURE_PATH))
    await writeFile(sourceAPath, '任务一来源材料正文', 'utf8')
    await writeFile(sourceBPath, '任务二来源材料正文', 'utf8')
    const backend = new IsolationStubBackend()
    let openCount = 0
    const dialogPlan = [[targetPath], [sourceAPath], [targetPath], [sourceBPath]] as ReadonlyArray<
      readonly string[]
    >
    const dialogs: EasyFillDialogs = {
      showOpenDialog: async () => {
        const batch = dialogPlan[openCount] ?? []
        openCount += 1
        return { canceled: batch.length === 0, filePaths: [...batch] }
      },
      showSaveDialog: async () => ({ canceled: true })
    }
    const dbPath = join(rootDir, 'easyfill.db')
    const service = new EasyFillService({
      dbPath,
      tasksRootDir: rootDir,
      libraryRootDir: join(rootDir, 'library'),
      dialogs,
      fetch: backend.fetch,
      safeStorage: fakeSafeStorage
    })
    await service.login(validLogin)
    activeWorkspaces.push({ rootDir, dbPath, service, restoreEnv })

    const golden = buildFormSchema(
      'golden-readonly',
      await readWorkbook(await readFile(TARGET_FIXTURE_PATH), '目标表.xlsx')
    )
    const b3Label = golden.fields.find((field) => field.id === GOLDEN_FIELD_B3)?.label ?? '姓名'

    const draftOne = service.createTaskDraft({ taskType: 'form_fill', name: '只读任务一' })
    await service.setTargetFile(draftOne.taskId)
    await service.addSourceFiles(draftOne.taskId)
    await service.prepareTaskFiles(draftOne.taskId)
    backend.setAnalysisFields('remote-task-1', [
      confirmedDecision(GOLDEN_FIELD_B3, b3Label, '任务一终值', '来源A.txt')
    ])
    await service.analyzeTask(draftOne.taskId)
    await waitForTaskStatus(service, draftOne.taskId, 'awaiting_confirmation')

    const draftTwo = service.createTaskDraft({ taskType: 'form_fill', name: '只读任务二' })
    await service.setTargetFile(draftTwo.taskId)
    await service.addSourceFiles(draftTwo.taskId)
    await service.prepareTaskFiles(draftTwo.taskId)
    backend.setAnalysisFields('remote-task-2', [
      confirmedDecision(GOLDEN_FIELD_B3, b3Label, '任务二终值', '来源B.txt')
    ])
    await service.analyzeTask(draftTwo.taskId)
    await waitForTaskStatus(service, draftTwo.taskId, 'awaiting_confirmation')

    // 基线快照：两任务的版本/决策/校验问题行数与状态。
    const before = {
      oneVersions: countRows(
        dbPath,
        'SELECT COUNT(*) AS c FROM analysis_version WHERE task_id = ?',
        draftOne.taskId
      ),
      twoVersions: countRows(
        dbPath,
        'SELECT COUNT(*) AS c FROM analysis_version WHERE task_id = ?',
        draftTwo.taskId
      ),
      oneDecisions: countRows(
        dbPath,
        `SELECT COUNT(*) AS c FROM field_decision fd
         JOIN analysis_version av ON av.id = fd.analysis_version_id
         WHERE av.task_id = ?`,
        draftOne.taskId
      ),
      issues: countRows(dbPath, 'SELECT COUNT(*) AS c FROM validation_issue')
    }
    const versionsOne = await service.listVersions(draftOne.taskId)
    expect(versionsOne.length).toBeGreaterThan(0)
    // 版本列表按版本号降序返回（listTaskVersionSummaries 排序口径），首项即最新。
    const latestOne = versionsOne[0]!.analysisVersion

    // 全部只读查询路径（含失败路径）走一遍：版本列表、版本详情、错误口径。
    const detailOne = await service.getVersionDetail(draftOne.taskId, latestOne)
    expect(detailOne.decisions.map((decision) => decision.fieldId)).toContain(GOLDEN_FIELD_B3)
    const versionsTwo = await service.listVersions(draftTwo.taskId)
    await service.getVersionDetail(draftTwo.taskId, versionsTwo[0]!.analysisVersion)
    let missingVersion: unknown
    try {
      await service.getVersionDetail(draftOne.taskId, 99)
    } catch (error) {
      missingVersion = error
    }
    expect(missingVersion).toMatchObject({ code: 'TASK_NOT_FOUND' })

    // 负向断言：查询后零新增版本/决策/校验问题行，任务状态不被改变。
    expect(
      countRows(
        dbPath,
        'SELECT COUNT(*) AS c FROM analysis_version WHERE task_id = ?',
        draftOne.taskId
      )
    ).toBe(before.oneVersions)
    expect(
      countRows(
        dbPath,
        'SELECT COUNT(*) AS c FROM analysis_version WHERE task_id = ?',
        draftTwo.taskId
      )
    ).toBe(before.twoVersions)
    expect(
      countRows(
        dbPath,
        `SELECT COUNT(*) AS c FROM field_decision fd
         JOIN analysis_version av ON av.id = fd.analysis_version_id
         WHERE av.task_id = ?`,
        draftOne.taskId
      )
    ).toBe(before.oneDecisions)
    expect(countRows(dbPath, 'SELECT COUNT(*) AS c FROM validation_issue')).toBe(before.issues)
    expect(service.getTask(draftOne.taskId).status).toBe('awaiting_confirmation')
    expect(service.getTask(draftTwo.taskId).status).toBe('awaiting_confirmation')
  })
})

describe('新任务隔离负向验收（mock 模式）【阶段 8 步骤 7】', () => {
  it('任务二分析的决策来源引用只含任务二文件，任务一决策零痕迹且不受影响', async () => {
    // mock 工作区：不注入 fetch（默认 mock 连接），同一目标表 + 两套来源。
    const rootDir = await mkdtemp(join(tmpdir(), 'easyfill-isolation-mock-'))
    const userFiles = join(rootDir, 'user-files')
    await mkdir(userFiles, { recursive: true })
    const targetPath = join(userFiles, '奖学金申请.xlsx')
    const profilePath = join(userFiles, '个人信息.xlsx')
    const resumePath = join(userFiles, '个人简历.docx')
    const transcriptPath = join(userFiles, '成绩单.pdf')
    await writeFile(targetPath, 'target-workbook-bytes-v1', 'utf8')
    await writeFile(profilePath, 'profile-bytes', 'utf8')
    await writeFile(resumePath, 'resume-bytes', 'utf8')
    await writeFile(transcriptPath, 'transcript-bytes', 'utf8')
    const dbPath = join(rootDir, 'easyfill.db')
    let openCount = 0
    const dialogPlan = [
      [targetPath],
      [profilePath, resumePath],
      [targetPath],
      [transcriptPath]
    ] as ReadonlyArray<readonly string[]>
    const service = new EasyFillService({
      dbPath,
      tasksRootDir: rootDir,
      libraryRootDir: join(rootDir, 'library'),
      scenario: 'success',
      dialogs: {
        showOpenDialog: async () => {
          const batch = dialogPlan[openCount] ?? []
          openCount += 1
          return { canceled: batch.length === 0, filePaths: [...batch] }
        },
        showSaveDialog: async () => ({ canceled: true })
      },
      mockStreamIntervalMs: 0
    })
    service.login(validLogin)
    activeWorkspaces.push({ rootDir, dbPath, service, restoreEnv: () => undefined })

    // ---- 任务一：两份来源，走完 审核 → 确认（completed） ----
    const draftOne = service.createTaskDraft({ taskType: 'form_fill', name: 'mock 隔离任务一' })
    await service.setTargetFile(draftOne.taskId)
    await service.addSourceFiles(draftOne.taskId)
    await service.prepareTaskFiles(draftOne.taskId)
    await service.analyzeTask(draftOne.taskId)
    // 两任务同为 v3 字段集（草稿/目标/来源各 +1），同 fieldId 隔离在 mock 同样成立。
    service.submitReview(
      draftOne.taskId,
      reviewInputSchema.parse({
        decisions: [
          { fieldId: 'field-v3-phone', action: 'select_candidate', candidateIndex: 0 },
          { fieldId: 'field-v3-emergency-contact', action: 'manual_input', value: '李老师' },
          { fieldId: 'field-v3-project-summary', action: 'accept' }
        ]
      })
    )
    const confirmedOne = await service.confirmTask(draftOne.taskId)
    expect(confirmedOne.status).toBe('completed')
    const taskOneBefore = service.getTask(draftOne.taskId)

    // ---- 任务二：同一目标表、单份独立来源（成绩单.pdf） ----
    const draftTwo = service.createTaskDraft({ taskType: 'form_fill', name: 'mock 隔离任务二' })
    await service.setTargetFile(draftTwo.taskId)
    await service.addSourceFiles(draftTwo.taskId)
    await service.prepareTaskFiles(draftTwo.taskId)
    await service.analyzeTask(draftTwo.taskId)
    const taskTwo = service.getTask(draftTwo.taskId)

    // 文件集隔离：任务二只持有自己的目标表 + 来源。
    expect(taskTwo.sourceFiles?.map((file) => file.fileName)).toEqual(['成绩单.pdf'])

    // 断言：任务二决策的全部来源引用只指向任务二文件（引擎把收到的 sourceFiles
    // 原样回嵌进候选/直接来源——引用即入参的忠实回声）。
    const referencedNames = new Set<string>()
    for (const decision of taskTwo.decisions) {
      for (const reference of [
        ...(decision.sources ?? []),
        ...decision.candidates.flatMap((candidate) => candidate.sources),
        ...(decision.alternatives ?? []).flatMap((alternative) => alternative.sources)
      ]) {
        referencedNames.add(reference.fileName)
      }
    }
    expect(referencedNames).toEqual(new Set(['成绩单.pdf']))
    // 负向：任务二决策序列化后零任务一来源文件名痕迹。
    const taskTwoSerialized = JSON.stringify(taskTwo.decisions)
    expect(taskTwoSerialized).not.toContain('个人信息.xlsx')
    expect(taskTwoSerialized).not.toContain('个人简历.docx')

    // 断言：任务二分析不改写任务一（同 fieldId 的 finalValue 互不影响）。
    const taskOneAfter = service.getTask(draftOne.taskId)
    expect(taskOneAfter.status).toBe('completed')
    const phoneBefore = taskOneBefore.decisions.find(
      (decision) => decision.fieldId === 'field-v3-phone'
    )
    const phoneAfter = taskOneAfter.decisions.find(
      (decision) => decision.fieldId === 'field-v3-phone'
    )
    expect(phoneAfter?.finalValue).toBe(phoneBefore?.finalValue)
    expect(phoneAfter?.finalValue).toBe('13800000000')
    // 任务二同名 fieldId 是自己的新决策（Conflict 态、无终值），与任务一已定终值无关。
    const phoneTwo = taskTwo.decisions.find((decision) => decision.fieldId === 'field-v3-phone')
    expect(phoneTwo?.status).toBe('Conflict')
    expect(phoneTwo?.finalValue).toBeUndefined()

    // 断言：五表按任务隔离（两任务各 5 条决策行，互不串写）。
    const decisionsOf = (taskId: string): number =>
      countRows(
        dbPath,
        `SELECT COUNT(*) AS c FROM field_decision fd
         JOIN analysis_version av ON av.id = fd.analysis_version_id
         WHERE av.task_id = ?`,
        taskId
      )
    expect(decisionsOf(draftOne.taskId)).toBe(5)
    expect(decisionsOf(draftTwo.taskId)).toBe(5)
  })
})
