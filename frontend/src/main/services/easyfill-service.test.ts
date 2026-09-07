import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import ExcelJS from 'exceljs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loginInputSchema, type LoginInput } from '@shared/contracts/auth'
import { providerDescriptorSchema } from '@shared/contracts/provider'
import { appSettingsSchema } from '@shared/contracts/settings'
import { startupCheckResultSchema, type StartupServiceStatus } from '@shared/contracts/startup'
import {
  cleanupSummarySchema,
  fillTaskStateSchema,
  reviewInputSchema,
  taskFileSchema,
  type FillTaskState
} from '@shared/contracts/task'
import type {
  GenerationStreamEvent,
  FieldDraftStreamEvent
} from '@shared/contracts/generation-stream'
import { isEasyFillError, type EasyFillError } from '@shared/errors'
import { closeDatabase, openDatabase } from '../database'
import { createTask } from '../database/repositories/task-repository'
import { mockProvider } from '../mocks/mock-fixtures'
import {
  deleteLibraryEntry,
  getLibraryEntryById,
  insertLibraryEntry
} from '../database/repositories/library-repository'
import { EasyFillService } from './easyfill-service'
import type { EasyFillDialogs } from './easyfill-service'
import { buildFieldDraft, buildGenerationMarkdown, type MockScenario } from './analysis-mock-engine'

// EasyFillService 集成测试：真实 SQLite + 真实文件副本（全部落在临时目录，
// 绝不触碰真实 userData），对话框注入桩以覆盖取消与选中两条路径。
//
// 重点覆盖（计划步骤 6 要求）：
// 1. 同一路径先后构造两次服务的重启持久化（任务/文件/版本/决策/活动完整存在）；
// 2. FILE_SELECTION_CANCELLED（取消后无任何文件行残留）；
// 3. 场景注入失败路径（ai_timeout / file_read_failed）与
//    mock 时代行为等价；
// 4. prepare → check → analyze → review → confirm 全链路落库后 load 断言；
// 5. 未登录统一 AUTH_REQUIRED。
//
// 阶段 4 步骤 5 追加：生成任务闭环（类型分叉/markdown 产物/失败注入）、任务提示词
// 版本化（updateTaskPrompt）、重新执行（startRerun 新版本完整重跑与旧产物可读）、
// 产物正文读取（readArtifactContent 与 1MB 截断）、韧性三态（副本缺失 FILE_MISSING、
// 资料库回链 libraryOrigin 在库/已删）。

const validLogin: LoginInput = { account: 'demo@easyfill.local', password: 'password123' }

const REVIEW_INPUT = reviewInputSchema.parse({
  decisions: [
    { fieldId: 'field-v3-phone', action: 'select_candidate', candidateIndex: 0 },
    { fieldId: 'field-v3-emergency-contact', action: 'manual_input', value: '李老师' },
    { fieldId: 'field-v3-project-summary', action: 'accept' }
  ]
})

/** 对话框脚本：open 批次依次消费（耗尽后视为取消），save 固定返回目标路径。 */
interface DialogScript {
  open?: string[][]
  save?: string
}

function scriptedDialogs(script: DialogScript): EasyFillDialogs {
  let openIndex = 0
  return {
    showOpenDialog: async () => {
      const batch = script.open?.[openIndex] ?? []
      openIndex += 1
      return { canceled: batch.length === 0, filePaths: batch }
    },
    showSaveDialog: async () => ({ canceled: !script.save, filePath: script.save })
  }
}

const cancelledDialogs: EasyFillDialogs = {
  showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
  showSaveDialog: async () => ({ canceled: true })
}

interface Workspace {
  rootDir: string
  targetPath: string
  profilePath: string
  resumePath: string
  transcriptPath: string
  /** 资料库副本根目录（setup 内创建的临时目录）：addSourceFilesFromLibrary 的装配来源。 */
  libraryDir: string
  service: EasyFillService
  /** 关闭当前服务后，在同一路径上重建并登录（模拟应用重启）；可覆盖场景。 */
  reopen: (dialogs?: EasyFillDialogs, scenario?: MockScenario) => EasyFillService
}

const activeWorkspaces: Workspace[] = []

async function createFile(dir: string, name: string, content: string): Promise<string> {
  const filePath = join(dir, name)
  await writeFile(filePath, content, 'utf8')
  return filePath
}

/** 建立临时工作区与已登录服务；默认对话框脚本：先选目标表，再加两份来源。 */
async function setup(
  options: {
    scenario?: MockScenario
    dialogs?: EasyFillDialogs
    /** 省略 libraryRootDir 装配（仅装配缺失分支用例使用，模拟生产注入遗漏）。 */
    omitLibraryRootDir?: boolean
    /** real 模式 HTTP 传输桩【阶段 5 步骤 9】：验证 mock|real 连接模式分派。 */
    fetch?: typeof globalThis.fetch
    /** mock 生成流事件间隔（默认 0 消除等待；离场中止用例注入小值观察泵停）。 */
    mockStreamIntervalMs?: number
  } = {}
): Promise<Workspace> {
  const rootDir = await mkdtemp(join(tmpdir(), 'easyfill-service-'))
  const userFiles = join(rootDir, 'user-files')
  await mkdir(userFiles, { recursive: true })
  const targetPath = await createFile(userFiles, '奖学金申请.xlsx', 'target-workbook-bytes-v1')
  const profilePath = await createFile(userFiles, '个人信息.xlsx', 'profile-bytes')
  const resumePath = await createFile(userFiles, '个人简历.docx', 'resume-bytes')
  const transcriptPath = await createFile(userFiles, '成绩单.pdf', 'transcript-bytes')
  // 资料库副本根（临时目录）：从资料库加入来源材料的装配前提，与任务副本目录隔离。
  const libraryDir = join(rootDir, 'library')
  await mkdir(libraryDir, { recursive: true })

  const dbPath = join(rootDir, 'easyfill.db')
  const defaultDialogs = scriptedDialogs({ open: [[targetPath], [profilePath, resumePath]] })
  const construct = (dialogs?: EasyFillDialogs, scenario?: MockScenario): EasyFillService =>
    new EasyFillService({
      dbPath,
      tasksRootDir: rootDir,
      libraryRootDir: options.omitLibraryRootDir ? undefined : libraryDir,
      scenario: scenario ?? options.scenario,
      dialogs: dialogs ?? options.dialogs ?? defaultDialogs,
      fetch: options.fetch,
      // SSE 流式改造批次：mock 生成走后台流泵，默认间隔 0 消除测试等待（生产 30ms）。
      mockStreamIntervalMs: options.mockStreamIntervalMs ?? 0
    })

  const service = construct()
  service.login(loginInputSchema.parse(validLogin))
  const workspace: Workspace = {
    rootDir,
    targetPath,
    profilePath,
    resumePath,
    transcriptPath,
    libraryDir,
    service,
    reopen: (dialogs, scenario) => {
      // 关闭旧连接再重建：模拟"应用退出后重新启动"，且保证测试结束只留一个连接。
      service.close()
      const reopened = construct(dialogs, scenario)
      reopened.login(loginInputSchema.parse(validLogin))
      workspace.service = reopened
      return reopened
    }
  }
  activeWorkspaces.push(workspace)
  return workspace
}

afterEach(async () => {
  let workspace = activeWorkspaces.pop()
  while (workspace) {
    workspace.service.close()
    await rm(workspace.rootDir, { recursive: true, force: true })
    workspace = activeWorkspaces.pop()
  }
})

function expectError(thrown: unknown): void {
  expect(isEasyFillError(thrown)).toBe(true)
}

/** 执行并捕获返回值（同步调用），便于 expectError 断言抛出的错误对象。 */
function tryCall(action: () => unknown): unknown {
  try {
    return action()
  } catch (error) {
    return error
  }
}

/** 异步版本：捕获 Promise 拒绝（同步 tryCall 会把未 await 的 Promise 当返回值漏掉）。 */
async function tryCallAsync(action: () => Promise<unknown>): Promise<unknown> {
  try {
    await action()
    return undefined
  } catch (error) {
    return error
  }
}

/**
 * 等待任务到达指定状态【SSE 流式改造批次】：mock/real 生成都在后台流泵推进，
 * confirmTask 受理即返回 analyzing 快照，终态落库需轮询等待（间隔 0 的泵在毫秒级完成）。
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

/** 建草稿并完成目标表与来源选择（默认版本推进到 3）。 */
async function driveFiles(service: EasyFillService): Promise<string> {
  const draft = service.createTaskDraft({ taskType: 'form_fill', name: '链路任务' })
  await service.setTargetFile(draft.taskId)
  await service.addSourceFiles(draft.taskId)
  return draft.taskId
}

/** 完整链路推进到 awaiting_user_input（容量复核已移除，准备后直接分析）。 */
async function driveToReview(service: EasyFillService): Promise<string> {
  const taskId = await driveFiles(service)
  await service.prepareTaskFiles(taskId)
  // analyzeTask 自阶段 6 步骤 11 起为 async（real 分支读表与触发是异步 I/O）：
  // mock 路径行为不变，仅调用侧补 await。
  await service.analyzeTask(taskId)
  return taskId
}

/** 预置资料库条目的输入：storageKey 为库内 POSIX 相对键，content 为副本文件内容。 */
interface SeededLibraryEntry {
  storageKey: string
  fileName: string
  extension: string
  mimeType: string
  content: string
  /** 归属 owner（默认当前登录用户 user-mock-001；跨 owner 用例显式传其他值）。 */
  ownerLocalId?: string
}

/**
 * 预置资料库条目：手工放置物理副本 + 第二连接构造 DB 行。
 * 选型说明（计划允许的两条路径中取简单者）：被测方法只消费"条目行 + 副本文件"，
 * 不经过上传链路本身；副本目录布局与上传语义已由 library 域自己的测试覆盖，
 * 这里无需引入 LibraryService 依赖，保持装配最小。
 */
async function seedLibraryEntry(ws: Workspace, seed: SeededLibraryEntry): Promise<string> {
  const absolute = join(ws.libraryDir, ...seed.storageKey.split('/'))
  await mkdir(dirname(absolute), { recursive: true })
  await writeFile(absolute, seed.content, 'utf8')
  const db = openDatabase(join(ws.rootDir, 'easyfill.db'))
  try {
    const entry = insertLibraryEntry(db, {
      ownerLocalId: seed.ownerLocalId ?? 'user-mock-001',
      name: seed.fileName,
      fileName: seed.fileName,
      extension: seed.extension,
      mimeType: seed.mimeType,
      sizeBytes: Buffer.byteLength(seed.content, 'utf8'),
      // 条目行的 contentHash 只是入库完整性记录：任务侧复制时重新计算 Hash，
      // 不消费该值，故此处用确定性占位即可。
      contentHash: `sha256-seed-${seed.storageKey}`,
      storageKey: seed.storageKey
    })
    return entry.entryId
  } finally {
    closeDatabase(db)
  }
}

describe('EasyFillService 重启持久化', () => {
  it('任务、文件、版本、决策、活动与产物在第二次构造后完整存在', async () => {
    const ws = await setup()
    const taskId = await driveToReview(ws.service)
    ws.service.submitReview(taskId, REVIEW_INPUT)
    const completed = await ws.service.confirmTask(taskId)
    expect(completed.status).toBe('completed')

    // 模拟重启：关闭连接后同一路径重建服务，并完成一次真实导出。
    ws.service.close()
    const restarted = ws.reopen(scriptedDialogs({ save: join(ws.rootDir, 'exported.xlsx') }))
    await restarted.exportTask(taskId, `${taskId}-artifact-1`)

    const tasks = restarted.listTasks()
    // 步骤 8 起任务列表为服务端分页信封：默认“全部”第 1 页、每页 20 条。
    expect(tasks).toMatchObject({ total: 1, page: 1, pageSize: 20 })
    expect(tasks.items.map((task) => task.taskId)).toEqual([taskId])
    const restored = restarted.getTask(taskId)
    // 重启后的返回状态必须继续通过公开契约 Schema。
    expect(() => fillTaskStateSchema.parse(restored)).not.toThrow()
    expect(restored).toMatchObject({
      status: 'completed',
      analysisVersion: 3,
      originalFileName: '奖学金申请.xlsx',
      outputFileName: '奖学金申请_已填写.xlsx',
      outputFileRef: `artifact://${taskId}-artifact-1`,
      reportRef: `report://${taskId}-v1`
    })
    // 文件集合：目标表 + 两份来源，全部 ready。
    expect(restored.targetFile).toMatchObject({ fileName: '奖学金申请.xlsx', status: 'ready' })
    expect(restored.sourceFiles?.map((file) => file.fileName)).toEqual([
      '个人信息.xlsx',
      '个人简历.docx'
    ])
    expect(restored.sourceFiles?.every((file) => file.status === 'ready')).toBe(true)
    // 分析结果：决策、FormSchema 与报告随活动版本行持久（字段 id 为 v3 全新集合）。
    expect(restored.decisions.map((decision) => decision.fieldId)).toEqual([
      'field-v3-name',
      'field-v3-school',
      'field-v3-phone',
      'field-v3-emergency-contact',
      'field-v3-project-summary'
    ])
    expect(restored.formSchema?.fields.map((field) => field.id)).toContain('field-v3-phone')
    expect(restored.report).toMatchObject({ taskId, recognized: 5, missing: 0 })
    // 产物：prepare 登记的原件 + confirm 生成的输出与报告。
    expect(restored.artifacts?.map((artifact) => artifact.artifactId)).toEqual([
      `${taskId}-original-v3`,
      `${taskId}-artifact-1`,
      `${taskId}-report-1`
    ])
    // 活动历史：三条审核保存 + 结果生成 + 导出。
    expect(restored.activities?.map((activity) => activity.action)).toEqual([
      'review_saved',
      'review_saved',
      'review_saved',
      'result_generated',
      'exported'
    ])
    // 物理文件：目标/来源/原件/输出共 5 份副本 + 1 份报告 JSON + 1 份导出文件。
    const copies = await readdir(join(ws.rootDir, 'tasks', taskId, 'files'))
    expect(copies).toHaveLength(5)
    const reports = await readdir(join(ws.rootDir, 'tasks', taskId, 'reports'))
    expect(reports).toHaveLength(1)
    const reportText = await readFile(
      join(ws.rootDir, 'tasks', taskId, 'reports', reports[0]),
      'utf8'
    )
    expect(JSON.parse(reportText)).toMatchObject({ taskId, recognized: 5 })
    const exported = await readFile(join(ws.rootDir, 'exported.xlsx'), 'utf8')
    // 输出 xlsx 是原件字节的占位副本（真实 Excel 写入属阶段 5）。
    expect(exported).toBe('target-workbook-bytes-v1')
  })
})

describe('EasyFillService 文件选择取消', () => {
  it('取消目标表与来源选择都返回 FILE_SELECTION_CANCELLED 且不写任何文件行', async () => {
    const ws = await setup({ dialogs: cancelledDialogs })
    const draft = ws.service.createTaskDraft({ taskType: 'form_fill', name: '取消路径任务' })

    let targetError: unknown
    try {
      await ws.service.setTargetFile(draft.taskId)
    } catch (error) {
      targetError = error
    }
    expectError(targetError)
    expect(targetError).toMatchObject({ code: 'FILE_SELECTION_CANCELLED', retryable: false })

    let sourceError: unknown
    try {
      await ws.service.addSourceFiles(draft.taskId)
    } catch (error) {
      sourceError = error
    }
    expectError(sourceError)
    expect(sourceError).toMatchObject({ code: 'FILE_SELECTION_CANCELLED' })

    // 取消不是失败：任务仍是初始草稿，无文件行、无版本推进、无物理副本。
    const task = ws.service.getTask(draft.taskId)
    expect(task).toMatchObject({ status: 'draft', analysisVersion: 1 })
    expect(task.targetFile).toBeUndefined()
    expect(task.sourceFiles).toBeUndefined()
    await expect(readdir(join(ws.rootDir, 'tasks', draft.taskId, 'files'))).rejects.toThrow()
  })
})

describe('EasyFillService 场景注入（与 mock 时代等价）', () => {
  it('ai_timeout：analyze 抛 PROVIDER_TIMEOUT，失败态持久且可重试回 draft', async () => {
    const ws = await setup({ scenario: 'ai_timeout' })
    const taskId = await driveFiles(ws.service)
    await ws.service.prepareTaskFiles(taskId)

    let analyzeError: unknown
    try {
      await ws.service.analyzeTask(taskId)
    } catch (error) {
      analyzeError = error
    }
    expectError(analyzeError)
    expect(analyzeError).toMatchObject({ code: 'PROVIDER_TIMEOUT', retryable: true })
    expect(ws.service.getTask(taskId)).toMatchObject({
      status: 'failed',
      decisions: [],
      error: { code: 'PROVIDER_TIMEOUT', retryable: true }
    })

    // 失败可重试：不改变输入版本与集合，回到文件就绪的 draft 状态。
    const retried = ws.service.retryTask(taskId)
    expect(retried).toMatchObject({ status: 'draft', analysisVersion: 3 })
    expect(retried.sourceFiles?.map((file) => file.status)).toEqual(['ready', 'ready'])
  })

  it('file_read_failed：首次 prepare 注入读取失败，重试后同版本确定性恢复', async () => {
    const ws = await setup({ scenario: 'file_read_failed' })
    const taskId = await driveFiles(ws.service)

    const firstFailure = await ws.service.prepareTaskFiles(taskId)
    const version = firstFailure.analysisVersion
    const fileIds = firstFailure.sourceFiles?.map((file) => file.id)
    expect(firstFailure).toMatchObject({ status: 'failed', progress: 18 })
    expect(firstFailure.error).toMatchObject({ code: 'TASK_FILE_READ_FAILED', retryable: true })
    expect(firstFailure.sourceFiles?.at(-1)).toMatchObject({ status: 'failed' })
    // 失败同样落库：读回保持一致。
    expect(ws.service.getTask(taskId)).toMatchObject({ status: 'failed' })

    const retried = ws.service.retryTask(taskId)
    expect(retried).toMatchObject({ status: 'draft', analysisVersion: version })
    expect(retried.sourceFiles?.every((file) => file.status === 'pending')).toBe(true)

    // 第二次 prepare 不再注入（task_event 持久标记），同版本确定性恢复。
    const recovered = await ws.service.prepareTaskFiles(taskId)
    expect(recovered).toMatchObject({ status: 'draft', analysisVersion: version })
    expect(recovered.sourceFiles?.map((file) => file.id)).toEqual(fileIds)
    expect(recovered.sourceFiles?.every((file) => file.status === 'ready')).toBe(true)
  })

  it('file_read_failed 注入标记随任务持久：重启后不会再次注入', async () => {
    const ws = await setup({ scenario: 'file_read_failed' })
    const taskId = await driveFiles(ws.service)
    await ws.service.prepareTaskFiles(taskId)

    ws.service.close()
    const restarted = ws.reopen()
    const retried = restarted.retryTask(taskId)
    expect(retried.status).toBe('draft')
    const recovered = await restarted.prepareTaskFiles(taskId)
    expect(recovered).toMatchObject({ status: 'draft' })
    expect(recovered.sourceFiles?.every((file) => file.status === 'ready')).toBe(true)
  })

  it('write_failure：确认抛 EXCEL_WRITE_FAILED（spec §4.13 收敛码），failed 态持久且重启后 retryable 还原', async () => {
    // 错误码收敛【阶段 7 步骤 6】：mock write_failure 场景的旧自造码已退役，场景
    // 语义（failed 态、文案、可重试）零漂移，仅码字符串对齐 spec 清单。
    const ws = await setup({ scenario: 'write_failure' })
    const taskId = await driveToReview(ws.service)
    ws.service.submitReview(taskId, REVIEW_INPUT)

    const error = await tryCallAsync(() => ws.service.confirmTask(taskId))
    expectError(error)
    expect(error).toMatchObject({
      code: 'EXCEL_WRITE_FAILED',
      message: 'Mock 写入失败，原始目标文件未被修改',
      retryable: true
    })
    // failed 态与错误一起落库，无输出产物行（演示链路失败零产物语义不变；
    // original_excel 原件行在 prepare 已登记，不计入输出产物口径）
    expect(ws.service.getTask(taskId)).toMatchObject({
      status: 'failed',
      error: { code: 'EXCEL_WRITE_FAILED', retryable: true }
    })
    expect(
      ws.service
        .getTask(taskId)
        .artifacts?.filter((artifact) => artifact.artifactType === 'output_excel')
    ).toHaveLength(0)

    // 重启读回：retryable 按收敛后的码还原（RETRYABLE_ERROR_CODES 表同批更新）
    ws.service.close()
    const restarted = ws.reopen()
    expect(restarted.getTask(taskId)).toMatchObject({
      status: 'failed',
      error: { code: 'EXCEL_WRITE_FAILED', retryable: true }
    })
  })
})

describe('EasyFillService 全链路与状态机', () => {
  it('prepare → analyze → review → confirm 逐步落库且状态通过公开 Schema', async () => {
    const ws = await setup()
    const draft = ws.service.createTaskDraft({ taskType: 'form_fill', name: '全链路任务' })
    expect(draft).toMatchObject({ status: 'draft', analysisVersion: 1 })
    expect(() => fillTaskStateSchema.parse(draft)).not.toThrow()

    const target = await ws.service.setTargetFile(draft.taskId)
    expect(target).toMatchObject({ role: 'target_workbook', status: 'pending' })
    expect(ws.service.getTask(draft.taskId).analysisVersion).toBe(2)

    const sources = await ws.service.addSourceFiles(draft.taskId)
    expect(sources.map((file) => file.sourceId)).toEqual(['source-1', 'source-2'])
    expect(ws.service.getTask(draft.taskId).analysisVersion).toBe(3)

    const prepared = await ws.service.prepareTaskFiles(draft.taskId)
    // 容量复核已移除：准备完成回到 draft（文件全部就绪），随后直接分析。
    expect(prepared).toMatchObject({ status: 'draft', progress: 24 })
    expect(prepared.targetFile?.status).toBe('ready')
    expect(() => fillTaskStateSchema.parse(prepared)).not.toThrow()

    const analyzed = await ws.service.analyzeTask(draft.taskId)
    expect(analyzed).toMatchObject({ status: 'awaiting_user_input', progress: 82 })
    expect(analyzed.decisions).toHaveLength(5)
    expect(analyzed.formSchema?.fields).toHaveLength(5)
    expect(() => fillTaskStateSchema.parse(analyzed)).not.toThrow()
    // 来源引用指向真实 sourceId 与文件名（快照来自受控副本元数据）。
    const conflict = analyzed.decisions.find((decision) => decision.status === 'Conflict')
    expect(conflict?.candidates[0]?.sources[0]).toMatchObject({
      sourceId: 'source-2',
      fileName: '个人简历.docx'
    })

    const reviewed = ws.service.submitReview(draft.taskId, REVIEW_INPUT)
    expect(reviewed).toMatchObject({ status: 'awaiting_confirmation', progress: 88 })
    expect(reviewed.activities?.map((activity) => activity.action)).toEqual([
      'review_saved',
      'review_saved',
      'review_saved'
    ])

    const confirmed = await ws.service.confirmTask(draft.taskId)
    expect(confirmed).toMatchObject({ status: 'completed', progress: 100 })
    expect(confirmed.outputFileName).toBe('奖学金申请_已填写.xlsx')
    expect(confirmed.artifacts?.map((artifact) => artifact.artifactId)).toEqual([
      `${draft.taskId}-original-v3`,
      `${draft.taskId}-artifact-1`,
      `${draft.taskId}-report-1`
    ])
    expect(() => fillTaskStateSchema.parse(confirmed)).not.toThrow()

    // reopen 后再次确认生成 v2 输出（文件名带 _v2 后缀，旧产物保留）。
    const reopened = ws.service.reopenTaskReview(draft.taskId)
    expect(reopened).toMatchObject({ status: 'awaiting_confirmation' })
    const confirmedV2 = await ws.service.confirmTask(draft.taskId)
    expect(confirmedV2.outputFileName).toBe('奖学金申请_已填写_v2.xlsx')
    expect(confirmedV2.artifacts).toHaveLength(5)
  })

  it('重复来源只复用一次，文件集合变化才递增 analysisVersion（对齐 mock）', async () => {
    // 三段 open 脚本：目标表、两份来源、再次选择同样两份来源（全部重复）。
    // 文件路径由 setup 创建后才能引用，因此用"关闭默认实例 + 带脚本重建"驱动。
    const ws = await setup()
    const dialogs = scriptedDialogs({
      open: [[ws.targetPath], [ws.profilePath, ws.resumePath], [ws.profilePath, ws.resumePath]]
    })
    ws.service.close()
    const service = ws.reopen(dialogs)

    const draft = service.createTaskDraft({ taskType: 'form_fill', name: '版本递进任务' })
    expect(draft.analysisVersion).toBe(1)
    await service.setTargetFile(draft.taskId)
    expect(service.getTask(draft.taskId).analysisVersion).toBe(2)
    const firstSources = await service.addSourceFiles(draft.taskId)
    expect(service.getTask(draft.taskId).analysisVersion).toBe(3)

    const duplicateSources = await service.addSourceFiles(draft.taskId)
    expect(duplicateSources.map((file) => file.contentHash)).toEqual(
      firstSources.map((file) => file.contentHash)
    )
    expect(service.getTask(draft.taskId).analysisVersion).toBe(3)

    await service.removeTaskFile(draft.taskId, duplicateSources[0].id)
    expect(service.getTask(draft.taskId).analysisVersion).toBe(4)
    expect(service.getTask(draft.taskId).sourceFiles?.map((file) => file.sourceId)).toEqual([
      'source-2'
    ])
  })

  it('文件集合变化后新版本的决策字段 id 全新，不与旧版本 form_field 冲突', async () => {
    // 分析成功后文件集合即锁定（mock 同语义），因此用 ai_timeout 在 v3 留下失败态，
    // 修改文件集合推进到 v5 后换回 success 场景重新分析，验证新版字段 id 全新。
    const ws = await setup({ scenario: 'ai_timeout' })
    const dialogs = scriptedDialogs({
      open: [[ws.targetPath], [ws.profilePath, ws.resumePath], [ws.transcriptPath]]
    })
    let service = ws.reopen(dialogs)

    const taskId = await driveFiles(service)
    await service.prepareTaskFiles(taskId)
    expectError(await tryCallAsync(() => service.analyzeTask(taskId)))
    expect(service.getTask(taskId)).toMatchObject({ status: 'failed' })

    // 失败态可修改文件集合：移除一份来源并补充新来源，版本推进到 5。
    const before = service.getTask(taskId)
    await service.removeTaskFile(taskId, before.sourceFiles?.at(-1)?.id ?? '')
    await service.addSourceFiles(taskId)
    expect(service.getTask(taskId).analysisVersion).toBe(5)
    service = ws.reopen(dialogs, 'success')

    await service.prepareTaskFiles(taskId)
    const reanalyzed = await service.analyzeTask(taskId)
    expect(reanalyzed.decisions.map((decision) => decision.fieldId)).toEqual([
      'field-v5-name',
      'field-v5-school',
      'field-v5-phone',
      'field-v5-emergency-contact',
      'field-v5-project-summary'
    ])
    expect(reanalyzed.formSchema?.fields.every((field) => field.id.startsWith('field-v5-'))).toBe(
      true
    )
  })

  it('取消仅允许进行态，取消后读回仍可重试', async () => {
    const ws = await setup()
    // 两轮完整的文件选择脚本：第一轮到审核态，第二轮建新任务验证取消。
    const service = ws.reopen(
      scriptedDialogs({
        open: [
          [ws.targetPath],
          [ws.profilePath, ws.resumePath],
          [ws.targetPath],
          [ws.profilePath, ws.resumePath]
        ]
      })
    )
    const reviewTaskId = await driveToReview(service)
    // awaiting_user_input 不可取消（对齐 mock）。
    let notCancellable: unknown
    try {
      service.cancelTask(reviewTaskId)
    } catch (error) {
      notCancellable = error
    }
    expectError(notCancellable)
    expect(notCancellable).toMatchObject({ code: 'TASK_NOT_CANCELLABLE' })

    const taskId = await driveFiles(service)
    await service.prepareTaskFiles(taskId)
    const cancelled = service.cancelTask(taskId)
    expect(cancelled).toMatchObject({ status: 'cancelled' })
    expect(cancelled.error).toMatchObject({ code: 'TASK_CANCELLED', retryable: true })
    // 读回（DB 往返）后 retryable 仍按错误码还原，重试门禁不被破坏。
    expect(service.getTask(taskId).error).toMatchObject({ retryable: true })
    const retried = service.retryTask(taskId)
    expect(retried).toMatchObject({ status: 'draft', analysisVersion: 3 })
  })

  it('删除任务清理行与任务目录，删除后读取报 TASK_NOT_FOUND', async () => {
    const ws = await setup()
    const taskId = await driveToReview(ws.service)
    await ws.service.deleteTask(taskId)

    let missing: unknown
    try {
      ws.service.getTask(taskId)
    } catch (error) {
      missing = error
    }
    expectError(missing)
    expect(missing).toMatchObject({ code: 'TASK_NOT_FOUND' })
    await expect(readdir(join(ws.rootDir, 'tasks', taskId))).rejects.toThrow()
    expect(ws.service.listTasks().items).toHaveLength(0)
  })
})

describe('EasyFillService 任务列表服务端分页', () => {
  it('filter 映射状态集合，LIMIT/OFFSET 分页并返回筛选总数', async () => {
    const ws = await setup()
    // 7 条草稿：契约页大小闭集下限为 5，第 2 页应只剩最新两条中的后两条。
    for (let index = 0; index < 7; index += 1) {
      ws.service.createTaskDraft({ taskType: 'form_fill', name: `分页任务 ${index + 1}` })
    }

    // 草稿（draft）属于 'pending' 筛选：第 2 页每页 5 条时仅剩最早的两条。
    const pendingPage = ws.service.listTasks({ filter: 'pending', page: 2, pageSize: 5 })
    expect(pendingPage).toMatchObject({ total: 7, page: 2, pageSize: 5 })
    expect(pendingPage.items.map((task) => task.name)).toEqual(['分页任务 2', '分页任务 1'])

    // 'active' 筛选下草稿无匹配：空页与零总数（filter→状态集合映射真实生效）。
    const activePage = ws.service.listTasks({ filter: 'active' })
    expect(activePage).toMatchObject({ total: 0, page: 1, pageSize: 20 })
    expect(activePage.items).toEqual([])

    // 缺省入参等价于“全部”第 1 页、每页 20 条（分页契约默认值）。
    expect(ws.service.listTasks()).toMatchObject({ total: 7, page: 1, pageSize: 20 })
  })
})

describe('EasyFillService 鉴权边界', () => {
  it('未登录时任务域方法统一 AUTH_REQUIRED', async () => {
    const ws = await setup()
    ws.service.logout()
    const invocations: Array<() => unknown> = [
      () => ws.service.listTasks(),
      () => ws.service.getTask('task-direct-1'),
      () => ws.service.createTaskDraft({ taskType: 'form_fill', name: '未登录' }),
      () => ws.service.updateTaskName('task-direct-1', '未登录改名')
    ]
    for (const invoke of invocations) {
      let captured: unknown
      try {
        invoke()
      } catch (error) {
        captured = error
      }
      expectError(captured)
      expect(captured).toMatchObject({ code: 'AUTH_REQUIRED', retryable: false })
    }
  })
})

// 步骤 9 真实化：启动检查探针、诊断存储统计与 settings 只读路径契约。
describe('EasyFillService 启动检查真实化', () => {
  it('默认场景：新 ID 枚举四项真实探针全部 ready，canContinue 为真', async () => {
    const ws = await setup()
    const result = await ws.service.checkStartup()

    // 严格契约通过：ID 枚举为 app-data / task-storage / client-capability / remote-provider。
    expect(() => startupCheckResultSchema.parse(result)).not.toThrow()
    expect(result.services.map((service) => service.id)).toEqual([
      'app-data',
      'task-storage',
      'client-capability',
      'remote-provider'
    ])
    expect(result.services.every((service) => service.status === 'ready')).toBe(true)
    expect(result.canContinue).toBe(true)
    // 文案如实：不出现 Mock 数据目录等遗留措辞。
    expect(result.services.every((service) => !service.message.includes('Mock 数据目录'))).toBe(
      true
    )
  })

  it('local_startup_failure 场景：三项本地服务 failed，canContinue 为假', async () => {
    const ws = await setup({ scenario: 'local_startup_failure' })
    const result = await ws.service.checkStartup()

    const statusOf = (id: string): StartupServiceStatus | undefined =>
      result.services.find((service) => service.id === id)?.status
    expect(statusOf('app-data')).toBe('failed')
    expect(statusOf('task-storage')).toBe('failed')
    expect(statusOf('client-capability')).toBe('failed')
    // 远程 Provider 不受本地注入影响。
    expect(statusOf('remote-provider')).toBe('ready')
    expect(result.canContinue).toBe(false)
  })

  it('ai_timeout 场景：仅 remote-provider 降级，canContinue 不受影响', async () => {
    const ws = await setup({ scenario: 'ai_timeout' })
    const result = await ws.service.checkStartup()

    expect(result.services.find((service) => service.id === 'remote-provider')?.status).toBe(
      'degraded'
    )
    expect(
      result.services
        .filter((service) => service.id !== 'remote-provider')
        .every((service) => service.status === 'ready')
    ).toBe(true)
    expect(result.canContinue).toBe(true)
  })
})

describe('EasyFillService 诊断与设置真实化', () => {
  it('getDiagnostics 从仓储与文件系统真实统计（任务数 / 条目数 / 存储占用）', async () => {
    const ws = await setup()
    await driveFiles(ws.service)

    // 通过同库文件的第二连接注入一条资料条目（WAL 支持同进程双连接）。
    const libraryDb = openDatabase(join(ws.rootDir, 'easyfill.db'))
    try {
      insertLibraryEntry(libraryDb, {
        ownerLocalId: 'user-mock-001',
        name: '本科成绩单',
        fileName: '成绩单.pdf',
        extension: '.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 348_160,
        contentHash: 'sha256-diagnostics-1',
        storageKey: 'library/2026/09/uuid.pdf'
      })
    } finally {
      closeDatabase(libraryDb)
    }

    const diagnostics = ws.service.getDiagnostics()
    expect(diagnostics.taskCount).toBe(1)
    expect(diagnostics.libraryEntryCount).toBe(1)
    // schemaVersion 来自迁移链末位版本（001+002+003 → v3）。
    expect(diagnostics.schemaVersion).toBe('sqlite-v3')
    // 任务副本目录非空：storageBytes 必大于纯库文件大小。
    expect(diagnostics.databaseSizeBytes).toBeGreaterThan(0)
    expect(diagnostics.storageBytes).toBeGreaterThan(diagnostics.databaseSizeBytes)
  })

  it('getSettings 返回真实数据根，updateSettings 只接受两项输入且不改路径', async () => {
    const ws = await setup()

    const settings = ws.service.getSettings()
    // localDataPath 从库文件所在目录（= 数据根）派生，且始终通过输出契约。
    expect(settings.localDataPath).toBe(ws.rootDir)
    expect(() => appSettingsSchema.parse(settings)).not.toThrow()

    ws.service.updateSettings({
      flaskBaseUrl: 'http://127.0.0.1:9000',
      backendConnection: 'real',
      autoCheckUpdates: false
    })
    expect(ws.service.getSettings()).toEqual({
      flaskBaseUrl: 'http://127.0.0.1:9000',
      backendConnection: 'real',
      autoCheckUpdates: false,
      localDataPath: ws.rootDir
    })

    // 纵深防御：直接调用携带 localDataPath 的输入在服务层同样被拒。
    const smuggled = {
      flaskBaseUrl: 'http://127.0.0.1:9000',
      backendConnection: 'real',
      autoCheckUpdates: false,
      localDataPath: '/private/other-path'
    } as unknown as Parameters<typeof ws.service.updateSettings>[0]
    expect(() => ws.service.updateSettings(smuggled)).toThrow()
    // 拒绝后路径真相不受影响。
    expect(ws.service.getSettings().localDataPath).toBe(ws.rootDir)
  })

  it('getProviderStatus 输出不含已退役的 maxContextTokens 且通过契约', async () => {
    const ws = await setup()
    const provider = await ws.service.getProviderStatus()

    expect('maxContextTokens' in provider.capabilities).toBe(false)
    expect(() => providerDescriptorSchema.parse(provider)).not.toThrow()
  })
})

// 连接模式分派【阶段 5 步骤 9】：mock 不发任何 HTTP 请求（文案明示）；real 真实探测
// /api/health 并经 provider-api 拉取 Descriptor，失败如实上报（不吞、不回落 Mock 夹具）。
describe('EasyFillService 连接模式分派（backendConnection）', () => {
  /** 组装成功信封 Response 桩（与后端真实输出同构）。 */
  function okResponse(data: unknown): Response {
    return new Response(JSON.stringify({ data, error: null, request_id: 'req_dispatch_1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }

  function asFetch(stub: ReturnType<typeof vi.fn>): typeof globalThis.fetch {
    return stub as unknown as typeof globalThis.fetch
  }

  it('mock 模式（默认）：getProviderStatus / checkStartup 均不发任何 HTTP 请求', async () => {
    const fetchStub = vi.fn()
    const ws = await setup({ fetch: asFetch(fetchStub) })

    // 默认连接模式来自 mockSettings 夹具。
    expect(ws.service.getSettings().backendConnection).toBe('mock')

    const provider = await ws.service.getProviderStatus()
    const startup = await ws.service.checkStartup()

    expect(provider.providerId).toBe(mockProvider.providerId)
    const remote = startup.services.find((service) => service.id === 'remote-provider')
    expect(remote?.status).toBe('ready')
    // 文案明示 Mock 模式，不冒充真实后端。
    expect(remote?.message).toContain('Mock 模式')
    expect(fetchStub).not.toHaveBeenCalled()
  })

  it('mock 模式场景注入：ai_timeout 仍按 degraded 口径展示（E2E 失败注入语义不变）', async () => {
    const fetchStub = vi.fn()
    const ws = await setup({ scenario: 'ai_timeout', fetch: asFetch(fetchStub) })

    const startup = await ws.service.checkStartup()

    const remote = startup.services.find((service) => service.id === 'remote-provider')
    expect(remote?.status).toBe('degraded')
    expect(remote?.message).toContain('Mock 模式')
    expect(fetchStub).not.toHaveBeenCalled()
  })

  it('real 模式：checkStartup 真实探测 /api/health，健康时 ready 且文案含服务地址', async () => {
    const fetchStub = vi.fn().mockResolvedValue(okResponse({ status: 'ok' }))
    const ws = await setup({ fetch: asFetch(fetchStub) })
    ws.service.updateSettings({
      flaskBaseUrl: 'http://127.0.0.1:5999',
      backendConnection: 'real',
      autoCheckUpdates: true
    })

    const startup = await ws.service.checkStartup()

    expect(fetchStub).toHaveBeenCalledTimes(1)
    expect(fetchStub).toHaveBeenCalledWith('http://127.0.0.1:5999/api/health', expect.anything())
    const remote = startup.services.find((service) => service.id === 'remote-provider')
    expect(remote?.status).toBe('ready')
    expect(remote?.message).toContain('http://127.0.0.1:5999')
    expect(startup.canContinue).toBe(true)
  })

  it('real 模式连接失败：remote-provider 置 failed 且消息携带错误码，canContinue 不受影响', async () => {
    const fetchStub = vi.fn().mockRejectedValue(new TypeError('fetch failed'))
    const ws = await setup({ fetch: asFetch(fetchStub) })
    ws.service.updateSettings({
      flaskBaseUrl: 'http://127.0.0.1:5999',
      backendConnection: 'real',
      autoCheckUpdates: true
    })

    const startup = await ws.service.checkStartup()

    const remote = startup.services.find((service) => service.id === 'remote-provider')
    expect(remote?.status).toBe('failed')
    expect(remote?.message).toContain('BACKEND_UNREACHABLE')
    expect(startup.canContinue).toBe(true)
    expect(() => startupCheckResultSchema.parse(startup)).not.toThrow()
  })

  it('real 模式：getProviderStatus 拉取远端 Descriptor；失败原样抛结构化错误（不回落 Mock 夹具）', async () => {
    // 步骤 10 起服务端 status 为脱敏子集形状（capabilities 布尔组、无 authModes），
    // 桩须按服务端契约构造；客户端 Descriptor 由 provider-api 映射补齐（authModes 空数组）。
    const remoteServerStatus = {
      providerId: 'remote-provider-1',
      displayName: '远端演示 Provider',
      adapterVersion: '1.0.0',
      capabilityVersion: 'direct-context-v1',
      modelId: 'remote-model-v1',
      health: 'healthy',
      authStatus: 'valid',
      checkedAt: '2026-09-04T00:00:00',
      capabilities: {
        structuredOutput: true,
        textInput: true,
        imageInput: false,
        nativeFileInput: true,
        supportedMimeTypes: ['application/pdf', 'text/plain'],
        maxFilesPerRequest: 8,
        maxFileBytes: 10_485_760,
        maxContext: 32_000,
        maxOutput: 4_000,
        supportsCancellation: true,
        supportsTemporaryFileDelete: true
      }
    }
    const fetchStub = vi.fn().mockResolvedValue(okResponse(remoteServerStatus))
    const ws = await setup({ fetch: asFetch(fetchStub) })
    ws.service.updateSettings({
      flaskBaseUrl: 'http://127.0.0.1:5999',
      backendConnection: 'real',
      autoCheckUpdates: true
    })

    const provider = await ws.service.getProviderStatus()
    expect(provider.providerId).toBe('remote-provider-1')
    expect(() => providerDescriptorSchema.parse(provider)).not.toThrow()
    expect(fetchStub).toHaveBeenCalledWith(
      'http://127.0.0.1:5999/api/provider/status',
      expect.anything()
    )

    // 失败路径：后端不可达 → 结构化错误原样抛出（数据诚实，不吞）。
    fetchStub.mockRejectedValue(new TypeError('fetch failed'))
    const error = await tryCallAsync(() => ws.service.getProviderStatus())
    expectError(error)
    expect((error as EasyFillError).code).toBe('BACKEND_UNREACHABLE')
  })
})

describe('EasyFillService 文件名标记注入（Provider 启动健康时的中途失败）', () => {
  it('来源文件名包含"模拟AI超时"标记：analyze 抛 PROVIDER_TIMEOUT（success 场景）', async () => {
    const base = await setup()
    // 构造带标记的来源文件与对应对话框脚本（场景保持 success，Provider 健康可建任务）。
    const markerPath = await createFile(
      join(base.rootDir, 'user-files'),
      '实习证明-模拟AI超时.pdf',
      'marker-bytes'
    )
    const ws = {
      ...base,
      service: base.reopen(scriptedDialogs({ open: [[base.targetPath], [markerPath]] }))
    }
    ws.service.login(validLogin)
    const taskId = await driveFiles(ws.service)
    await ws.service.prepareTaskFiles(taskId)

    let analyzeError: unknown
    try {
      await ws.service.analyzeTask(taskId)
    } catch (error) {
      analyzeError = error
    }
    expectError(analyzeError)
    expect(analyzeError).toMatchObject({ code: 'PROVIDER_TIMEOUT', retryable: true })
  })
})

// 阶段 2.5 步骤 2：从资料库加入来源材料的复制语义（fileName 快照、跨来源去重、
// 零联动互不影响、owner 隔离与装配错误分支）。
describe('EasyFillService 从资料库加入来源材料', () => {
  it('成功加入多个条目：fileName 为条目入库文件名、sourceId 连续编号、副本为独立 pathRef', async () => {
    const ws = await setup()
    const internshipId = await seedLibraryEntry(ws, {
      storageKey: '2026/09/seed-internship.docx',
      fileName: '实习证明.docx',
      extension: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      content: 'internship-bytes'
    })
    const awardId = await seedLibraryEntry(ws, {
      storageKey: '2026/09/seed-award.pdf',
      fileName: '获奖证书.pdf',
      extension: '.pdf',
      mimeType: 'application/pdf',
      content: 'award-bytes'
    })
    const draft = ws.service.createTaskDraft({ taskType: 'form_fill', name: '资料库来源任务' })

    const sources = await ws.service.addSourceFilesFromLibrary(draft.taskId, [
      internshipId,
      awardId
    ])

    // fileName 快照：条目入库文件名而非副本 UUID 名；extension/mimeType 取自副本
    // 存储键扩展名（白名单同源）。
    expect(sources.map((file) => file.fileName)).toEqual(['实习证明.docx', '获奖证书.pdf'])
    expect(sources.map((file) => file.extension)).toEqual(['.docx', '.pdf'])
    expect(sources.map((file) => file.sourceId)).toEqual(['source-1', 'source-2'])
    expect(sources.every((file) => file.taskId === draft.taskId && file.role === 'source')).toBe(
      true
    )
    for (const file of sources) expect(() => taskFileSchema.parse(file)).not.toThrow()

    // 复制即事实：任务目录生成独立 UUID 副本，库内原件内容不变。
    const copies = await readdir(join(ws.rootDir, 'tasks', draft.taskId, 'files'))
    expect(copies).toHaveLength(2)
    expect(copies.every((name) => !name.includes('实习证明'))).toBe(true)
    await expect(
      readFile(join(ws.libraryDir, '2026/09/seed-internship.docx'), 'utf8')
    ).resolves.toBe('internship-bytes')

    // 落库读回一致，版本从草稿 1 推进到 2（一次文件集合变化）。
    const task = ws.service.getTask(draft.taskId)
    expect(task.sourceFiles?.map((file) => file.fileName)).toEqual([
      '实习证明.docx',
      '获奖证书.pdf'
    ])
    expect(task.analysisVersion).toBe(2)
  })

  it('任一条目不存在抛 LIBRARY_ENTRY_NOT_FOUND，且零复制零写入无半写', async () => {
    const ws = await setup()
    const entryId = await seedLibraryEntry(ws, {
      storageKey: '2026/09/seed-existing.docx',
      fileName: '既有条目.docx',
      extension: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      content: 'existing-bytes'
    })
    const draft = ws.service.createTaskDraft({ taskType: 'form_fill', name: '半写防护任务' })

    let captured: unknown
    try {
      await ws.service.addSourceFilesFromLibrary(draft.taskId, [entryId, 'library-entry-missing'])
    } catch (error) {
      captured = error
    }
    expectError(captured)
    expect(captured).toMatchObject({ code: 'LIBRARY_ENTRY_NOT_FOUND', retryable: false })

    // 校验先于复制：来源集合未变、版本未推进、任务目录无任何副本。
    const task = ws.service.getTask(draft.taskId)
    expect(task.sourceFiles).toBeUndefined()
    expect(task.analysisVersion).toBe(1)
    await expect(readdir(join(ws.rootDir, 'tasks', draft.taskId, 'files'))).rejects.toThrow()
  })

  it('跨 owner 条目对当前用户不可见，错误与不存在一致（不泄露存在性）', async () => {
    const ws = await setup()
    const entryId = await seedLibraryEntry(ws, {
      storageKey: '2026/09/seed-foreign.pdf',
      fileName: '他人条目.pdf',
      extension: '.pdf',
      mimeType: 'application/pdf',
      content: 'foreign-bytes',
      ownerLocalId: 'other-owner-999'
    })
    const draft = ws.service.createTaskDraft({ taskType: 'form_fill', name: '跨用户隔离任务' })

    let captured: unknown
    try {
      await ws.service.addSourceFilesFromLibrary(draft.taskId, [entryId])
    } catch (error) {
      captured = error
    }
    expectError(captured)
    expect(captured).toMatchObject({ code: 'LIBRARY_ENTRY_NOT_FOUND', retryable: false })
    expect(ws.service.getTask(draft.taskId).sourceFiles).toBeUndefined()
  })

  it('与既有系统文件来源同 Hash 交叉去重：冗余副本即时清理、容量不重复累计', async () => {
    const ws = await setup()
    // 默认脚本驱动：target + 系统来源 source-1（个人信息.xlsx，profile-bytes）+ source-2。
    const taskId = await driveFiles(ws.service)
    const before = ws.service.getTask(taskId)
    const beforeCopies = await readdir(join(ws.rootDir, 'tasks', taskId, 'files'))

    // 条目名不同、副本内容与系统来源一致：加入时按重算 contentHash 去重。
    const entryId = await seedLibraryEntry(ws, {
      storageKey: '2026/09/seed-profile.xlsx',
      fileName: '个人信息-归档版.xlsx',
      extension: '.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      content: 'profile-bytes'
    })
    const sources = await ws.service.addSourceFilesFromLibrary(taskId, [entryId])

    // 返回全部来源：条目名不出现，Hash 集合与加入前一致（复用既有行）。
    expect(sources.map((file) => file.fileName)).toEqual(['个人信息.xlsx', '个人简历.docx'])
    expect(sources.map((file) => file.contentHash)).toEqual(
      before.sourceFiles?.map((file) => file.contentHash)
    )
    // 全部重复不递增版本；冗余副本已即时清理，任务目录副本数不变。
    expect(ws.service.getTask(taskId).analysisVersion).toBe(before.analysisVersion)
    const afterCopies = await readdir(join(ws.rootDir, 'tasks', taskId, 'files'))
    expect(afterCopies).toHaveLength(beforeCopies.length)

    // 就绪口径：全部文件可正常进入就绪（重复内容不产生任何额外障碍）。
    const prepared = await ws.service.prepareTaskFiles(taskId)
    expect(prepared.sourceFiles?.every((file) => file.status === 'ready')).toBe(true)
  })

  it('加入后删除资料库条目不影响任务材料（负向联动证明）', async () => {
    const ws = await setup()
    const storageKey = '2026/09/seed-internship.docx'
    const entryId = await seedLibraryEntry(ws, {
      storageKey,
      fileName: '实习证明.docx',
      extension: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      content: 'internship-bytes'
    })
    const draft = ws.service.createTaskDraft({ taskType: 'form_fill', name: '互不影响-删条目' })
    await ws.service.addSourceFilesFromLibrary(draft.taskId, [entryId])

    // 模拟资料库删除的净效果：行删除 + 物理副本删除（两表零外键零联动清理）。
    const db = openDatabase(join(ws.rootDir, 'easyfill.db'))
    try {
      expect(deleteLibraryEntry(db, 'user-mock-001', entryId)).not.toBeNull()
    } finally {
      closeDatabase(db)
    }
    await rm(join(ws.libraryDir, ...storageKey.split('/')), { force: true })

    // 任务材料仍在：DTO 与任务目录内的独立副本都原样保留。
    const task = ws.service.getTask(draft.taskId)
    expect(task.sourceFiles?.map((file) => file.fileName)).toEqual(['实习证明.docx'])
    const copies = await readdir(join(ws.rootDir, 'tasks', draft.taskId, 'files'))
    expect(copies).toHaveLength(1)
    await expect(
      readFile(join(ws.rootDir, 'tasks', draft.taskId, 'files', copies[0]), 'utf8')
    ).resolves.toBe('internship-bytes')
  })

  it('加入后删除任务不清理资料库副本与条目（零反向联动）', async () => {
    const ws = await setup()
    const storageKey = '2026/09/seed-internship.docx'
    const entryId = await seedLibraryEntry(ws, {
      storageKey,
      fileName: '实习证明.docx',
      extension: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      content: 'internship-bytes'
    })
    const draft = ws.service.createTaskDraft({ taskType: 'form_fill', name: '互不影响-删任务' })
    await ws.service.addSourceFilesFromLibrary(draft.taskId, [entryId])

    await ws.service.deleteTask(draft.taskId)

    // 资料库副本文件与条目行原样保留（任务目录清理不越界到资料库根）。
    await expect(readFile(join(ws.libraryDir, ...storageKey.split('/')), 'utf8')).resolves.toBe(
      'internship-bytes'
    )
    const db = openDatabase(join(ws.rootDir, 'easyfill.db'))
    try {
      expect(getLibraryEntryById(db, 'user-mock-001', entryId)).not.toBeNull()
    } finally {
      closeDatabase(db)
    }
  })

  it('文件集合不可编辑状态（awaiting_user_input）下加入被拒绝', async () => {
    const ws = await setup()
    const taskId = await driveToReview(ws.service)
    const entryId = await seedLibraryEntry(ws, {
      storageKey: '2026/09/seed-locked.docx',
      fileName: '锁定期条目.docx',
      extension: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      content: 'locked-bytes'
    })

    let captured: unknown
    try {
      await ws.service.addSourceFilesFromLibrary(taskId, [entryId])
    } catch (error) {
      captured = error
    }
    expectError(captured)
    expect(captured).toMatchObject({ code: 'TASK_FILES_LOCKED', retryable: false })
  })

  it('libraryRootDir 装配缺失时抛 INTERNAL_ERROR（装配错误不静默降级，且零复制）', async () => {
    // 生产 main/index.ts 恒注入 libraryRootDir；缺省只可能来自装配缺陷，须显式暴露。
    const ws = await setup({ omitLibraryRootDir: true })
    const entryId = await seedLibraryEntry(ws, {
      storageKey: '2026/09/seed-unassembled.pdf',
      fileName: '未装配条目.pdf',
      extension: '.pdf',
      mimeType: 'application/pdf',
      content: 'unassembled-bytes'
    })
    const draft = ws.service.createTaskDraft({ taskType: 'form_fill', name: '装配缺失任务' })

    let captured: unknown
    try {
      await ws.service.addSourceFilesFromLibrary(draft.taskId, [entryId])
    } catch (error) {
      captured = error
    }
    expectError(captured)
    expect(captured).toMatchObject({ code: 'INTERNAL_ERROR', retryable: false })
    expect(ws.service.getTask(draft.taskId).sourceFiles).toBeUndefined()
    await expect(readdir(join(ws.rootDir, 'tasks', draft.taskId, 'files'))).rejects.toThrow()
  })
})

// 审查修复轮（20260902123753）：批次回收、重复归一与 ENOENT 转译。
describe('EasyFillService 资料库来源审查修复', () => {
  it('重复 entryId 归一：同一文件只复制一次，结果与单次加入一致', async () => {
    const ws = await setup()
    const entryId = await seedLibraryEntry(ws, {
      storageKey: '2026/09/dup-normalize.pdf',
      fileName: '重复选择.pdf',
      extension: '.pdf',
      mimeType: 'application/pdf',
      content: 'duplicate-id-bytes'
    })
    const draft = ws.service.createTaskDraft({ taskType: 'form_fill', name: '重复条目任务' })

    const sources = await ws.service.addSourceFilesFromLibrary(draft.taskId, [
      entryId,
      entryId,
      entryId
    ])
    expect(sources).toHaveLength(1)
    expect(sources[0]).toMatchObject({ fileName: '重复选择.pdf' })
  })

  it('批次第 2 项复制失败：第 1 项已复制副本被回收，任务零文件零行', async () => {
    const ws = await setup()
    // 第 1 条目有物理副本，第 2 条目只有 DB 行、副本文件缺失（制造复制中途失败）。
    const okEntry = await seedLibraryEntry(ws, {
      storageKey: '2026/09/batch-ok.pdf',
      fileName: '批次第一项.pdf',
      extension: '.pdf',
      mimeType: 'application/pdf',
      content: 'batch-first-bytes'
    })
    const missingEntry = await seedLibraryEntry(ws, {
      storageKey: '2026/09/batch-missing.pdf',
      fileName: '批次第二项.pdf',
      extension: '.pdf',
      mimeType: 'application/pdf',
      content: 'batch-second-bytes'
    })
    await rm(join(ws.libraryDir, '2026/09/batch-missing.pdf'))
    const draft = ws.service.createTaskDraft({ taskType: 'form_fill', name: '批次失败任务' })

    // 物理副本缺失 → 复制阶段 ENOENT → 转译为 LIBRARY_ENTRY_NOT_FOUND（中文提示）。
    const thrown = await tryCallAsync(() =>
      ws.service.addSourceFilesFromLibrary(draft.taskId, [okEntry, missingEntry])
    )
    expectError(thrown)
    expect(thrown).toMatchObject({ code: 'LIBRARY_ENTRY_NOT_FOUND' })
    expect((thrown as EasyFillError).message).toContain('条目副本已不存在')

    // 第 1 项已复制的副本被批次回收：无 DB 行且 files 目录为空（零孤儿副本；
    // 目录本身由首次复制创建后留存，属任务目录骨架，任务删除时统一清理）。
    expect(ws.service.getTask(draft.taskId).sourceFiles).toBeUndefined()
    expect(await readdir(join(ws.rootDir, 'tasks', draft.taskId, 'files'))).toEqual([])
  })

  it('失效条目错误 details 携带失效 entryId（不含路径）', async () => {
    const ws = await setup()
    const validEntry = await seedLibraryEntry(ws, {
      storageKey: '2026/09/details-ok.pdf',
      fileName: '有效条目.pdf',
      extension: '.pdf',
      mimeType: 'application/pdf',
      content: 'details-bytes'
    })
    const draft = ws.service.createTaskDraft({ taskType: 'form_fill', name: '失效条目任务' })

    const thrown = await tryCallAsync(() =>
      ws.service.addSourceFilesFromLibrary(draft.taskId, [validEntry, 'entry-gone'])
    )
    expectError(thrown)
    expect(thrown).toMatchObject({
      code: 'LIBRARY_ENTRY_NOT_FOUND',
      retryable: false,
      details: { entryIds: 'entry-gone' }
    })
  })
})

// ===== 阶段 4 步骤 5：生成任务（taskType=generate）=====
describe('EasyFillService 生成任务闭环', () => {
  it('generate 允许无提示词建草稿（门禁在准备侧）；prepare 缺提示词拒绝；generate 任务 setTargetFile 拒绝', async () => {
    const ws = await setup()
    // 【用户实测反馈】先选文件后补提示词是合法顺序：建草稿不再要求提示词，
    // 完整性门禁收口在 prepareTaskFiles（准备文件侧的服务层第二道防线）。
    const draft = ws.service.createTaskDraft({ taskType: 'generate', name: '生成任务' })
    expect(draft.prompt).toBeUndefined()
    expect(draft.status).toBe('draft')

    // 准备侧拦截：远程登记会把 prompt 原文提交后端（generate 必带），空提示词
    // 在此前置拒绝，避免注定失败的远程调用；mock 模式同口径。
    const prepared = await tryCallAsync(() => ws.service.prepareTaskFiles(draft.taskId))
    expectError(prepared)
    expect(prepared).toMatchObject({ code: 'TASK_PROMPT_REQUIRED', retryable: false })

    const targetRejected = await tryCallAsync(() => ws.service.setTargetFile(draft.taskId))
    expectError(targetRejected)
    expect(targetRejected).toMatchObject({ code: 'TASK_TYPE_MISMATCH', retryable: false })
  })

  it('任务 ID 序号全表唯一：其他归属占用的编号不再被复用（修复 UNIQUE 主键冲突）', async () => {
    const ws = await setup()
    const first = ws.service.createTaskDraft({ taskType: 'form_fill', name: '任务一' })
    expect(first.taskId).toBe('task-direct-1')

    // 模拟账号切换前的残留：另一归属占用 task-direct-2（fill_task.id 是表级主键）。
    // 用独立连接直接插库，对齐"本地库跨账号共享同一批任务行"的生产形态。
    const db = openDatabase(join(ws.rootDir, 'easyfill.db'))
    try {
      createTask(db, { taskId: 'task-direct-2', ownerLocalId: 'owner-other', name: '他号任务' })
    } finally {
      closeDatabase(db)
    }

    // 旧实现按归属扫描（当前归属 max=1）会再次生成 task-direct-2 并以
    // UNIQUE constraint failed 崩溃；修复后全表扫描 → task-direct-3。
    const second = ws.service.createTaskDraft({
      taskType: 'generate',
      name: '任务二',
      prompt: '请汇总'
    })
    expect(second.taskId).toBe('task-direct-3')
  })

  it('修改任务名称：可编辑状态接受且不派生新版本；未变化不写库；非可编辑状态拒绝', async () => {
    const ws = await setup()
    const draft = ws.service.createTaskDraft({
      taskType: 'generate',
      name: '旧名称',
      prompt: '请汇总两份材料生成个人小结'
    })
    const beforeVersion = draft.analysisVersion

    // 未变化：直接返回当前快照，analysisVersion 与 updatedAt 保持不动。
    const unchanged = ws.service.updateTaskName(draft.taskId, '旧名称')
    expect(unchanged.name).toBe('旧名称')
    expect(unchanged.updatedAt).toBe(draft.updatedAt)

    // 实际改名：名称生效，但不派生新 Analysis Version（名称不参与输入指纹）。
    const renamed = ws.service.updateTaskName(draft.taskId, '新名称')
    expect(renamed.name).toBe('新名称')
    expect(renamed.analysisVersion).toBe(beforeVersion)
    expect(ws.service.getTask(draft.taskId).name).toBe('新名称')

    // 边界契约：空名称 / 超长名称在服务层即被 updateTaskNameInputSchema 拒绝
    // （直接调用抛 ZodError，IPC 边界会归一为统一错误信封；这里断言抛错即可）。
    expect(() => ws.service.updateTaskName(draft.taskId, '   ')).toThrow()
    expect(() => ws.service.updateTaskName(draft.taskId, 'x'.repeat(81))).toThrow()
  })

  it('生成任务创建→准备→容量→生成完成：markdown 产物登记、四步序列、正文可读', async () => {
    const ws = await setup()
    const service = ws.reopen(scriptedDialogs({ open: [[ws.profilePath, ws.resumePath]] }))

    const draft = service.createTaskDraft({
      taskType: 'generate',
      name: '生成任务',
      prompt: '请汇总两份材料生成个人小结'
    })
    // 草稿即落版本 1 行（prompt 唯一存储点），步骤条为生成四步序列。
    expect(draft).toMatchObject({ taskType: 'generate', status: 'draft', analysisVersion: 1 })
    expect(draft.prompt).toBe('请汇总两份材料生成个人小结')
    expect(draft.steps.map((step) => step.id)).toEqual([
      'adapt-inputs',
      'generate-output',
      'register-artifacts'
    ])
    expect(() => fillTaskStateSchema.parse(draft)).not.toThrow()

    const sources = await service.addSourceFiles(draft.taskId)
    expect(sources).toHaveLength(2)
    expect(service.getTask(draft.taskId).analysisVersion).toBe(2)

    // 准备：无目标表门槛（来源 ≥1 即可），不登记 original_excel 原件产物；
    // 容量复核已移除，准备完成回到 draft（文件就绪）。
    const prepared = await service.prepareTaskFiles(draft.taskId)
    expect(prepared).toMatchObject({ status: 'draft', progress: 24 })
    expect(prepared.sourceFiles?.every((file) => file.status === 'ready')).toBe(true)
    expect(prepared.artifacts ?? []).toEqual([])

    // 生成触发【SSE 流式改造批次】：confirmTask 受理即返回 analyzing 快照
    // （Renderer 马上可导航进度页），产物在后台流泵走完后落库。
    const triggered = await service.confirmTask(draft.taskId)
    expect(triggered).toMatchObject({ status: 'analyzing', progress: 70 })
    expect(triggered.steps.find((step) => step.id === 'generate-output')).toMatchObject({
      status: 'running'
    })
    await waitForTaskStatus(service, draft.taskId, 'completed')

    // 生成完成：completed + markdown 产物 + 全步骤完成；不产出 Form Schema 与决策。
    const completed = service.getTask(draft.taskId)
    expect(completed).toMatchObject({ status: 'completed', progress: 100 })
    expect(
      completed.artifacts?.map((artifact) => [
        artifact.artifactId,
        artifact.artifactType,
        artifact.fileName
      ])
    ).toEqual([[`${draft.taskId}-markdown-1`, 'markdown', '生成结果-v1.md']])
    expect(completed.steps.every((step) => step.status === 'completed')).toBe(true)
    expect(completed.decisions).toEqual([])
    expect(completed.formSchema).toBeUndefined()
    expect(() => fillTaskStateSchema.parse(completed)).not.toThrow()

    // 正文读取：markdown 文本回显提示词与来源清单（引擎确定性夹具）。
    const content = await service.readArtifactContent(draft.taskId, `${draft.taskId}-markdown-1`)
    expect(content.truncated).toBe(false)
    expect(content.text).toContain('请汇总两份材料生成个人小结')
    expect(content.text).toContain('个人简历.docx')
    // 物理文件真实落盘（reports/<uuid>.md）。
    const reports = await readdir(join(ws.rootDir, 'tasks', draft.taskId, 'reports'))
    expect(reports.some((name) => name.endsWith('.md'))).toBe(true)
  })

  it('生成失败注入（ai_timeout）：流内以 error 事件呈现 → failed 态持久；失败态可进入重执行并恢复', async () => {
    const ws = await setup({ scenario: 'ai_timeout' })
    const service = ws.reopen(scriptedDialogs({ open: [[ws.profilePath]] }))
    const draft = service.createTaskDraft({
      taskType: 'generate',
      name: '生成失败任务',
      prompt: '生成说明'
    })
    await service.addSourceFiles(draft.taskId)
    await service.prepareTaskFiles(draft.taskId)

    // 失败不再从 confirmTask 同步抛出（受理即返回），由后台流泵的 error 事件落库。
    const events: string[] = []
    const unsubscribe = service.onGenerationStreamEvent((_taskId, event) => {
      events.push(event.event)
    })
    const triggered = await service.confirmTask(draft.taskId)
    expect(triggered.status).toBe('analyzing')
    await waitForTaskStatus(service, draft.taskId, 'failed')
    unsubscribe()
    // 失败事件序：meta → status×3（终止于 generate_output，不谎报 validate）→ error。
    expect(events).toEqual(['meta', 'status', 'status', 'status', 'error'])
    const failed = service.getTask(draft.taskId)
    expect(failed).toMatchObject({ status: 'failed', error: { code: 'PROVIDER_TIMEOUT' } })
    expect(failed.steps.find((step) => step.id === 'generate-output')).toMatchObject({
      status: 'failed'
    })

    // 失败态可进入重执行编辑态（与 completed 同一入口门槛）。
    const rerun = service.startRerun(draft.taskId)
    expect(rerun).toMatchObject({ status: 'draft' })
    // 换回 success 场景后完整重跑（同输入集，版本不变）。
    const recovered = ws.reopen(scriptedDialogs({ open: [] }), 'success')
    await recovered.prepareTaskFiles(draft.taskId)
    await recovered.confirmTask(draft.taskId)
    await waitForTaskStatus(recovered, draft.taskId, 'completed')
    const completed = recovered.getTask(draft.taskId)
    expect(completed).toMatchObject({ status: 'completed' })
    expect(completed.artifacts?.map((artifact) => artifact.fileName)).toEqual(['生成结果-v1.md'])
  })

  it('填表链路不受影响：analyzeTask 对 generate 任务拒绝（TASK_TYPE_MISMATCH）', async () => {
    const ws = await setup()
    const service = ws.reopen(scriptedDialogs({ open: [[ws.profilePath]] }))
    const draft = service.createTaskDraft({
      taskType: 'generate',
      name: '不进填表分析',
      prompt: '生成说明'
    })
    await service.addSourceFiles(draft.taskId)
    await service.prepareTaskFiles(draft.taskId)
    const thrown = await tryCallAsync(() => service.analyzeTask(draft.taskId))
    expectError(thrown)
    expect(thrown).toMatchObject({ code: 'TASK_TYPE_MISMATCH' })
  })
})

// ===== SSE 流式改造批次·步骤 8：mock 生成流对等推送（StreamSession + 事件出口） =====
describe('EasyFillService 生成流（mock 对等推送与 StreamSession）', () => {
  it('mock 生成走同一 StreamSession 与推送出口：meta→status×4→delta×N→done，快照累积全文，终态落库 completed', async () => {
    const ws = await setup()
    const service = ws.reopen(scriptedDialogs({ open: [[ws.profilePath, ws.resumePath]] }))
    const draft = service.createTaskDraft({
      taskType: 'generate',
      name: '流式任务',
      prompt: '请汇总两份材料'
    })
    await service.addSourceFiles(draft.taskId)
    await service.prepareTaskFiles(draft.taskId)

    // 进程内订阅出口：主会话桥接 webContents.send 的等价消费方。
    const events: Array<{ taskId: string; event: GenerationStreamEvent }> = []
    const unsubscribe = service.onGenerationStreamEvent((taskId, event) => {
      events.push({ taskId, event })
    })
    const triggered = await service.confirmTask(draft.taskId)
    expect(triggered.status).toBe('analyzing')
    await waitForTaskStatus(service, draft.taskId, 'completed')
    unsubscribe()

    // 事件序与真实后端一致（进度不撒谎）：meta → status×3（verify/adapt/generate）
    // → delta×N → status(validate) → done；validate 位于模型调用之后，不得先于
    // delta 发布（backend test_generation_stream 契约同口径锁定）。
    const kinds = events.map((item) => item.event.event)
    expect(kinds[0]).toBe('meta')
    expect(kinds.slice(1, 4)).toEqual(['status', 'status', 'status'])
    expect(kinds.at(-2)).toBe('status')
    expect(kinds.at(-1)).toBe('done')
    expect(kinds.slice(4, -2).every((kind) => kind === 'delta')).toBe(true)
    const statuses = events
      .map((item) => item.event)
      .filter(
        (event): event is Extract<GenerationStreamEvent, { event: 'status' }> =>
          event.event === 'status'
      )
    expect(statuses.map((event) => event.data.phase)).toEqual([
      'verify_files',
      'adapt_inputs',
      'generate_output',
      'validate'
    ])
    // 事件全部归属本任务（多任务并发时不串流）。
    expect(events.every((item) => item.taskId === draft.taskId)).toBe(true)
    const deltaCount = events.filter((item) => item.event.event === 'delta').length
    expect(deltaCount).toBeGreaterThan(0)

    // done 载荷与旧同步响应同构：全文 + 指纹（本地 sha256 与写盘路径同源）。
    const state = service.getTask(draft.taskId)
    const markdown = buildGenerationMarkdown(state.sourceFiles ?? [], state.prompt ?? '', 1)
    const done = events.at(-1)?.event
    expect(done).toMatchObject({ event: 'done' })
    if (done?.event === 'done') {
      expect(done.data.result.markdown).toBe(markdown)
      expect(done.data.result.artifact_meta.character_count).toBe(markdown.length)
    }

    // 终态后快照保留可读（页面 reload 恢复显示依赖），累积文本 == 产物全文。
    expect(service.watchGeneration(draft.taskId)).toMatchObject({
      task_id: draft.taskId,
      phase: 'validate',
      text: markdown,
      started_at: triggered.updatedAt
    })
    // 清理入口（页面离场）：会话移除，watch 快照此后为 null。
    service.disposeGenerationStream(draft.taskId)
    expect(service.watchGeneration(draft.taskId)).toBeNull()
  })

  it('生成中离场清理（disposeGenerationStream）：中止后台泵，任务停留 analyzing 不落终态', async () => {
    // 间隔 5ms：完整事件序约 200ms，为"清理后泵不再推进"的断言留出确定观察窗口。
    const ws = await setup({ mockStreamIntervalMs: 5 })
    const service = ws.reopen(scriptedDialogs({ open: [[ws.profilePath]] }))
    const draft = service.createTaskDraft({
      taskType: 'generate',
      name: '离场任务',
      prompt: '生成说明'
    })
    await service.addSourceFiles(draft.taskId)
    await service.prepareTaskFiles(draft.taskId)

    const triggered = await service.confirmTask(draft.taskId)
    expect(triggered.status).toBe('analyzing')
    // 终态前清理：会话移除 + 后台泵中止（真实场景对应页面离场时主会话调用）。
    service.disposeGenerationStream(draft.taskId)
    expect(service.watchGeneration(draft.taskId)).toBeNull()

    // 观察窗口远超未中止情况下的完成时间：泵被中止 → 任务停留 analyzing。
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(service.getTask(draft.taskId).status).toBe('analyzing')
  })
})

// ===== 风险字段 AI 草稿批次·步骤 4：mock 草稿泵与本地守卫 =====
describe('EasyFillService 字段草稿流（mock 对等泵与本地守卫）', () => {
  /**
   * 驱动填表链路至 awaiting_user_input 并返回 Missing 决策字段与 Form Schema 字段
   * （mock 决策夹具的"紧急联系人"恒为 Missing——风险处理页「AI生成」的目标形态）。
   */
  async function driveToRiskReview(service: EasyFillService): Promise<{
    taskId: string
    fieldId: string
    field: NonNullable<FillTaskState['formSchema']>['fields'][number]
  }> {
    const taskId = await driveToReview(service)
    const task = service.getTask(taskId)
    const missing = task.decisions.find((decision) => decision.status === 'Missing')
    if (!missing) throw new Error('夹具异常：mock 决策应含 Missing 字段')
    const field = task.formSchema?.fields.find((item) => item.id === missing.fieldId)
    if (!field) throw new Error('夹具异常：Form Schema 应含 Missing 决策字段')
    return { taskId, fieldId: missing.fieldId, field }
  }

  it('mock 泵确定性：事件序 meta→status×2→delta×N→done，12 字符分段拼接与终值一致，快照终态保留且任务状态零变化', async () => {
    const ws = await setup()
    const service = ws.reopen(
      scriptedDialogs({ open: [[ws.targetPath], [ws.profilePath, ws.resumePath]] })
    )
    const { taskId, fieldId, field } = await driveToRiskReview(service)
    const before = service.getTask(taskId)

    const pushes: Array<{ taskId: string; fieldId: string; event: FieldDraftStreamEvent }> = []
    const unsubscribe = service.onFieldDraftStreamEvent((pushTaskId, pushFieldId, event) => {
      pushes.push({ taskId: pushTaskId, fieldId: pushFieldId, event })
    })
    const ack = await service.generateFieldDraft(taskId, fieldId)
    // mock 回执无远端字段（本地泵，无 202 受理与 SSE 流）。
    expect(ack).toEqual({ fieldId })
    await vi.waitFor(
      () => {
        if (service.watchFieldDraft(taskId)?.status !== 'done') {
          throw new Error('mock 草稿泵尚未到达 done 终态')
        }
      },
      { timeout: 2_000, interval: 10 }
    )
    unsubscribe()

    // 事件序对齐服务端冻结契约：meta → status×2（仅 adapt_inputs/generate_output
    // 两节点——进度不撒谎，无 verify_files/validate）→ delta×N → done。
    const expectedDraft = buildFieldDraft(before.sourceFiles ?? [], field)
    const deltaCount = Math.ceil(expectedDraft.length / 12)
    expect(pushes.map((item) => item.event.event)).toEqual([
      'meta',
      'status',
      'status',
      ...Array.from({ length: deltaCount }, () => 'delta'),
      'done'
    ])
    const statuses = pushes
      .map((item) => item.event)
      .filter(
        (event): event is Extract<FieldDraftStreamEvent, { event: 'status' }> =>
          event.event === 'status'
      )
    expect(statuses.map((event) => event.data.phase)).toEqual(['adapt_inputs', 'generate_output'])
    // 12 字符分段（与 backend mock 的 FIELD_DRAFT_CHUNK_SIZE 同口径）：
    // 段拼接与终值逐字符一致（诚实性：增量即草稿原文，不加工）。
    const deltas = pushes
      .map((item) => item.event)
      .filter(
        (event): event is Extract<FieldDraftStreamEvent, { event: 'delta' }> =>
          event.event === 'delta'
      )
    for (const delta of deltas) {
      expect(delta.data.text.length).toBeLessThanOrEqual(12)
    }
    expect(deltas.map((delta) => delta.data.text).join('')).toBe(expectedDraft)

    // 夹具口径：含字段标签与来源份数、明示 Mock 演示草稿（请人工核对）。
    expect(expectedDraft).toBe(
      `依据2份来源材料整理的「${field.label}」草稿（Mock 演示草稿，非真实模型归纳，请人工核对修改后保存）。`
    )
    // 快照终态保留可读（draftText 为 done 权威终值）+ 任务状态零变化。
    expect(service.watchFieldDraft(taskId)).toMatchObject({
      taskId,
      fieldId,
      status: 'done',
      draftText: expectedDraft
    })
    expect(service.getTask(taskId)).toEqual(before)
    // 清理入口（页面离场）：会话移除，watch 快照此后为 null。
    service.disposeFieldDraftStream(taskId)
    expect(service.watchFieldDraft(taskId)).toBeNull()
  })

  it('buildFieldDraft 尊重 max_length 截断（与 backend build_field_draft_text 同口径）', () => {
    // 纯函数只消费来源数量（"依据 N 份来源材料"文案），以最小形状桩通过类型断言构造。
    const sources = [{}, {}] as unknown as Parameters<typeof buildFieldDraft>[0]
    // 超上限截断到 max_length 内；截断到空时兜底"草稿"（防契约 min_length 违例）。
    const full = buildFieldDraft(sources, { id: 'f1', label: '个人简介' })
    expect(full.length).toBeGreaterThan(10)
    expect(buildFieldDraft(sources, { id: 'f1', label: '个人简介', maxLength: 10 })).toHaveLength(
      10
    )
    expect(buildFieldDraft(sources, { id: 'f1', label: '个人简介', maxLength: 1 })).toBe(
      full.slice(0, 1)
    )
    // 字段缺失（formSchema 兜底路径）：按 fieldId 回退标签，不抛错。
    expect(buildFieldDraft(sources, undefined)).toContain('依据2份来源材料整理的「目标字段」草稿')
  })

  it('在跑会话二次触发本地拒绝（与后端仲裁双保险）；终态后可再次触发（会话覆盖重开）', async () => {
    // 间隔 60ms：约 50 字符草稿 → 5 段 delta，泵总时长 ≥ 400ms，为并发窗口留出
    // 确定性观察期（首个事件立即发，begin 在触发同步路径内完成）。
    const ws = await setup({ mockStreamIntervalMs: 60 })
    const service = ws.reopen(scriptedDialogs({ open: [[ws.targetPath], [ws.profilePath]] }))
    const { taskId, fieldId } = await driveToRiskReview(service)

    await service.generateFieldDraft(taskId, fieldId)
    expect(service.watchFieldDraft(taskId)).toMatchObject({ status: 'streaming' })
    // 第一次在跑：第二次触发被本地拒绝（TASK_INVALID_STATE + 仲裁 reason）。
    const second = await tryCallAsync(() => service.generateFieldDraft(taskId, fieldId))
    expectError(second)
    expect(second).toMatchObject({
      code: 'TASK_INVALID_STATE',
      details: { reason: 'field_draft_in_progress' }
    })
    await vi.waitFor(
      () => {
        if (service.watchFieldDraft(taskId)?.status !== 'done') {
          throw new Error('第一次草稿尚未到达终态')
        }
      },
      { timeout: 2_000, interval: 10 }
    )
    // 终态后再次触发可受理：会话覆盖重开（全新累积，旧快照作废）。
    const again = await service.generateFieldDraft(taskId, fieldId)
    expect(again).toEqual({ fieldId })
    expect(service.watchFieldDraft(taskId)).toMatchObject({ status: 'streaming' })
    await vi.waitFor(
      () => {
        if (service.watchFieldDraft(taskId)?.status !== 'done') {
          throw new Error('第二次草稿尚未到达终态')
        }
      },
      { timeout: 2_000, interval: 10 }
    )
  })

  it('本地守卫：非风险处理态拒绝（TASK_STATE_MISMATCH）、字段未命中拒绝（TASK_FIELD_NOT_FOUND）', async () => {
    const ws = await setup()
    const service = ws.reopen(scriptedDialogs({ open: [[ws.targetPath], [ws.profilePath]] }))
    const taskId = await driveFiles(service)
    // draft 态（文件就绪未分析）：状态守卫拒绝。
    const stateThrown = await tryCallAsync(() =>
      service.generateFieldDraft(taskId, 'field-v3-phone')
    )
    expectError(stateThrown)
    expect(stateThrown).toMatchObject({ code: 'TASK_STATE_MISMATCH' })
    // 分析后字段未命中：字段守卫拒绝。
    await service.prepareTaskFiles(taskId)
    await service.analyzeTask(taskId)
    const notFound = await tryCallAsync(() => service.generateFieldDraft(taskId, 'field-unknown'))
    expectError(notFound)
    expect(notFound).toMatchObject({ code: 'TASK_FIELD_NOT_FOUND' })
  })
})

// ===== 阶段 4 步骤 5：任务提示词版本化 =====
describe('EasyFillService 任务提示词（updateTaskPrompt）', () => {
  it('修改提示词派生新版本并回到 draft；未变化不推进版本；填表任务可清空', async () => {
    const ws = await setup()
    const service = ws.reopen(scriptedDialogs({ open: [[ws.profilePath, ws.resumePath]] }))
    const draft = service.createTaskDraft({
      taskType: 'generate',
      name: '提示词任务',
      prompt: '第一版提示词'
    })

    // 指纹一致（未变化）：不推进版本（对齐重复文件不递增版本）。
    const unchanged = service.updateTaskPrompt(draft.taskId, '第一版提示词')
    expect(unchanged.analysisVersion).toBe(1)

    // 实际变化：版本 +1、回 draft、新提示词读回（analysis_version.prompt 落库）。
    const changed = service.updateTaskPrompt(draft.taskId, '第二版提示词')
    expect(changed).toMatchObject({ status: 'draft', analysisVersion: 2, prompt: '第二版提示词' })
    expect(service.getTask(draft.taskId).prompt).toBe('第二版提示词')

    // 填表任务提示词选填：可清空（prompt 缺省 = 清空语义，读回省略键）。
    const fill = service.createTaskDraft({
      taskType: 'form_fill',
      name: '填表选填',
      prompt: '填写口径'
    })
    expect(fill.prompt).toBe('填写口径')
    const cleared = service.updateTaskPrompt(fill.taskId, undefined)
    expect(cleared.analysisVersion).toBe(2)
    expect(cleared.prompt).toBeUndefined()
  })

  it('generate 清空提示词拒绝；文件集合锁定状态拒绝修改', async () => {
    const ws = await setup()
    // 脚本同时覆盖 generate 部分（无对话框消费）与填表链路（目标表 + 来源两批）。
    const service = ws.reopen(
      scriptedDialogs({ open: [[ws.targetPath], [ws.profilePath, ws.resumePath]] })
    )
    const draft = service.createTaskDraft({
      taskType: 'generate',
      name: '清空拒绝任务',
      prompt: '必须保留的提示词'
    })
    const cleared = tryCall(() => service.updateTaskPrompt(draft.taskId, undefined))
    expectError(cleared)
    expect(cleared).toMatchObject({ code: 'TASK_PROMPT_REQUIRED', retryable: false })

    // 审核中（awaiting_user_input）与文件集合编辑同一门槛：TASK_FILES_LOCKED。
    const fillTaskId = await driveToReview(service)
    const locked = tryCall(() => service.updateTaskPrompt(fillTaskId, '分析中修改'))
    expectError(locked)
    expect(locked).toMatchObject({ code: 'TASK_FILES_LOCKED', retryable: false })
  })
})

// ===== 阶段 4 步骤 5：重新执行 =====
describe('EasyFillService 重新执行（startRerun）', () => {
  it('completed 生成任务重执行：编辑态保留旧产物；改提示词后完整重跑产生新版本且新旧产物可读', async () => {
    const ws = await setup()
    const service = ws.reopen(scriptedDialogs({ open: [[ws.profilePath, ws.resumePath]] }))
    const taskId = service.createTaskDraft({
      taskType: 'generate',
      name: '重执行任务',
      prompt: 'v1 提示词'
    }).taskId
    await service.addSourceFiles(taskId)
    await service.prepareTaskFiles(taskId)
    await service.confirmTask(taskId)
    await waitForTaskStatus(service, taskId, 'completed')

    // 进入编辑态：draft、文件回 pending、版本不变、旧版本产物仍在 artifacts 列表。
    const rerun = service.startRerun(taskId)
    expect(rerun).toMatchObject({ status: 'draft', analysisVersion: 2 })
    expect(rerun.sourceFiles?.every((file) => file.status === 'pending')).toBe(true)
    expect(rerun.artifacts?.map((artifact) => artifact.artifactId)).toEqual([
      `${taskId}-markdown-1`
    ])

    // 改提示词 → 新版本（v3）→ 既有 prepare/confirm 链路完整重跑。
    const edited = service.updateTaskPrompt(taskId, 'v2 提示词')
    expect(edited.analysisVersion).toBe(3)
    await service.prepareTaskFiles(taskId)
    await service.confirmTask(taskId)
    await waitForTaskStatus(service, taskId, 'completed')
    const recompleted = service.getTask(taskId)
    expect(recompleted).toMatchObject({ status: 'completed', analysisVersion: 3 })
    // 跨版本产物列表：新旧 markdown 并存。
    expect(recompleted.artifacts?.map((artifact) => artifact.fileName)).toEqual([
      '生成结果-v1.md',
      '生成结果-v2.md'
    ])
    // 旧版本产物正文仍可读（内容为旧提示词版本），新产物反映新提示词。
    const oldContent = await service.readArtifactContent(taskId, `${taskId}-markdown-1`)
    expect(oldContent.text).toContain('v1 提示词')
    const newContent = await service.readArtifactContent(taskId, `${taskId}-markdown-2`)
    expect(newContent.text).toContain('v2 提示词')
  })

  it('非 completed/failed 状态拒绝重执行（draft 与分析中均不可）', async () => {
    const ws = await setup()
    const draft = ws.service.createTaskDraft({ taskType: 'form_fill', name: '草稿不可重执行' })
    const draftRejected = tryCall(() => ws.service.startRerun(draft.taskId))
    expectError(draftRejected)
    expect(draftRejected).toMatchObject({ code: 'TASK_NOT_RERUNNABLE', retryable: false })

    const taskId = await driveFiles(ws.service)
    await ws.service.prepareTaskFiles(taskId)
    const inFlightRejected = tryCall(() => ws.service.startRerun(taskId))
    expectError(inFlightRejected)
    expect(inFlightRejected).toMatchObject({ code: 'TASK_NOT_RERUNNABLE' })
  })

  it('completed 填表任务同样支持重执行：回到 draft 后改文件触发新版本', async () => {
    const ws = await setup()
    const taskId = await driveToReview(ws.service)
    ws.service.submitReview(taskId, REVIEW_INPUT)
    await ws.service.confirmTask(taskId)

    const rerun = ws.service.startRerun(taskId)
    expect(rerun).toMatchObject({ status: 'draft' })
    expect(rerun.targetFile).toMatchObject({ status: 'pending' })

    // 移除一份来源（文件集合编辑）：版本 +1，旧版本产物保留在列表中。
    const before = ws.service.getTask(taskId)
    await ws.service.removeTaskFile(taskId, before.sourceFiles?.at(-1)?.id ?? '')
    const changed = ws.service.getTask(taskId)
    expect(changed.analysisVersion).toBe((before.analysisVersion ?? 0) + 1)
    expect(changed.status).toBe('draft')
    expect(changed.artifacts?.length).toBeGreaterThanOrEqual(3)
  })
})

// ===== 阶段 4 步骤 5：产物正文读取 =====
describe('EasyFillService 产物正文读取（readArtifactContent）', () => {
  it('读取填表 report 正文；非文本产物类型拒绝；产物与任务不存在拒绝', async () => {
    const ws = await setup()
    const taskId = await driveToReview(ws.service)
    ws.service.submitReview(taskId, REVIEW_INPUT)
    await ws.service.confirmTask(taskId)

    // report 正文可读且为合法 JSON 报告。
    const report = await ws.service.readArtifactContent(taskId, `${taskId}-report-1`)
    expect(report.truncated).toBe(false)
    expect(JSON.parse(report.text)).toMatchObject({ taskId, recognized: 5 })

    // original_excel（xlsx 字节占位）不属于可读正文类型。
    const excelRejected = await tryCallAsync(() =>
      ws.service.readArtifactContent(taskId, `${taskId}-original-v3`)
    )
    expectError(excelRejected)
    expect(excelRejected).toMatchObject({ code: 'TASK_ARTIFACT_NOT_READABLE', retryable: false })

    // 产物不存在 / 任务不存在。
    const missingArtifact = await tryCallAsync(() =>
      ws.service.readArtifactContent(taskId, 'no-such-artifact')
    )
    expect(missingArtifact).toMatchObject({ code: 'TASK_ARTIFACT_NOT_FOUND' })
    const missingTask = await tryCallAsync(() =>
      ws.service.readArtifactContent('task-direct-999', `${taskId}-report-1`)
    )
    expect(missingTask).toMatchObject({ code: 'TASK_NOT_FOUND' })
  })

  it('超过 1MB 的正文按字节截断并置 truncated=true（截断点落在字符边界）', async () => {
    const ws = await setup()
    const taskId = await driveToReview(ws.service)
    ws.service.submitReview(taskId, REVIEW_INPUT)
    await ws.service.confirmTask(taskId)

    // 直接把 report 物理文件替换为超限文本（绕过产物生成的体量限制，验证读取端截断）。
    const reportsDir = join(ws.rootDir, 'tasks', taskId, 'reports')
    const reportFile = (await readdir(reportsDir)).find((name) => name.endsWith('.json'))
    expect(reportFile).toBeDefined()
    const bigText = '易'.repeat(600_000) // 每字 3 字节，共 1.8MB > 1MB 上限
    await writeFile(join(reportsDir, reportFile as string), bigText, 'utf8')

    const content = await ws.service.readArtifactContent(taskId, `${taskId}-report-1`)
    expect(content.truncated).toBe(true)
    expect(Buffer.byteLength(content.text, 'utf8')).toBeLessThanOrEqual(1024 * 1024)
    // 截断按字符边界：结果仍是完整的多字节字符（不断在字节中段）。
    expect(content.text.endsWith('易')).toBe(true)
  })
})

// ===== 阶段 4 步骤 5：韧性（副本缺失 + 资料库回链）=====
describe('EasyFillService 韧性：副本缺失与资料库回链', () => {
  it('物理副本缺失：组装态置 failed + FILE_MISSING 不抛异常，prepare 被拦截，移除文件可恢复编辑', async () => {
    const ws = await setup()
    const taskId = await driveFiles(ws.service)

    // 模拟副本被外部删除：清空任务副本目录（目标表与来源全部缺失）。
    await rm(join(ws.rootDir, 'tasks', taskId, 'files'), { recursive: true, force: true })

    // 读取不崩溃：任务级状态不受影响，缺失文件置 failed + FILE_MISSING 文件级错误。
    const decorated = ws.service.getTask(taskId)
    expect(decorated.status).toBe('draft')
    expect(decorated.targetFile).toMatchObject({ status: 'failed' })
    expect(decorated.targetFile?.error).toMatchObject({
      code: 'FILE_MISSING',
      retryable: false
    })
    expect(decorated.sourceFiles?.every((file) => file.status === 'failed')).toBe(true)
    // 装饰后的文件形状仍通过公开契约（页面可正常打开）。
    for (const file of [decorated.targetFile, ...(decorated.sourceFiles ?? [])]) {
      expect(() => taskFileSchema.parse(file)).not.toThrow()
    }
    // 列表组装路径（listTasks）同样不崩溃且带错误态。
    expect(ws.service.listTasks().items[0].targetFile?.error?.code).toBe('FILE_MISSING')

    // 韧性门禁：副本缺失不能进入准备。
    const prepareRejected = await tryCallAsync(() => ws.service.prepareTaskFiles(taskId))
    expectError(prepareRejected)
    expect(prepareRejected).toMatchObject({ code: 'TASK_FILES_NOT_READY' })

    // 引导恢复：移除缺失文件不被装饰阻塞（行删除 + 版本推进正常）。
    const missing = decorated.sourceFiles?.[0]
    await ws.service.removeTaskFile(taskId, missing?.id ?? '')
    const afterRemove = ws.service.getTask(taskId)
    expect(afterRemove.sourceFiles?.length).toBe(1)
    expect(afterRemove.analysisVersion).toBe((decorated.analysisVersion ?? 0) + 1)
  })

  it('libraryOrigin 三态：在库回链 / 已删（条目名快照 + deleted）/ 系统来源不携带', async () => {
    const ws = await setup()
    const entryId = await seedLibraryEntry(ws, {
      storageKey: '2026/09/origin-link.docx',
      fileName: '回链条目.docx',
      extension: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      content: 'origin-link-bytes'
    })
    // 对话框脚本：第一轮系统来源（source-1），资料库来源不经对话框（source-2）。
    const service = ws.reopen(scriptedDialogs({ open: [[ws.profilePath]] }))
    const draft = service.createTaskDraft({
      taskType: 'generate',
      name: '回链任务',
      prompt: '生成说明'
    })
    await service.addSourceFiles(draft.taskId)
    await service.addSourceFilesFromLibrary(draft.taskId, [entryId])

    // 在库：回链徽标数据（entryId + 条目现名 + deleted=false）。
    const linked = service.getTask(draft.taskId)
    const [systemFile, libraryFile] = linked.sourceFiles ?? []
    expect(systemFile?.libraryOrigin).toBeUndefined()
    expect(libraryFile?.libraryOrigin).toEqual({
      entryId,
      entryName: '回链条目.docx',
      deleted: false
    })

    // 删除条目行（副本语义：不触碰任务侧）：deleted=true，entryName 用加入时快照。
    const db = openDatabase(join(ws.rootDir, 'easyfill.db'))
    try {
      expect(deleteLibraryEntry(db, 'user-mock-001', entryId)).not.toBeNull()
    } finally {
      closeDatabase(db)
    }
    const afterDelete = service.getTask(draft.taskId)
    expect(afterDelete.sourceFiles?.[1]?.libraryOrigin).toEqual({
      entryId,
      entryName: '回链条目.docx',
      deleted: true
    })
    // 任务文件与副本不受条目删除影响（零联动）。
    expect(afterDelete.sourceFiles?.[1]?.fileName).toBe('回链条目.docx')
    expect(afterDelete.sourceFiles?.[1]?.status).toBe('pending')
  })
})

// ===== 阶段 8 步骤 3：confirm 链路统一校验与报告（mock 双轨归一 + 清理摘要） =====
describe('EasyFillService confirm 校验双轨归一（阶段 8 步骤 3）', () => {
  it('读回失败降级：占位副本输出无法按 xlsx 读回 → 单条 write_consistency warning，任务仍 completed', async () => {
    // mock 演示链路的输出是原件字节副本占位（本用例的目标表是纯文本占位字节），
    // 真读回核对无法解析——按 FILE_UNREADABLE 语义降级：如实记录 warning（不虚构
    // 核对通过）、不阻断完成、产物与报告照常登记。
    const ws = await setup()
    const taskId = await driveToReview(ws.service)
    ws.service.submitReview(taskId, REVIEW_INPUT)

    const confirmed = await ws.service.confirmTask(taskId)
    expect(confirmed).toMatchObject({ status: 'completed', progress: 100 })
    expect(confirmed.validationIssues).toEqual([
      {
        type: 'write_consistency',
        severity: 'warning',
        message: expect.stringContaining('写入一致性无法核对')
      }
    ])
    // 值规则四类零命中（成功场景决策值全部合法），issues 恰为读回降级一条。
    expect(confirmed.report).toMatchObject({ risks: 1 })
    expect(confirmed.report?.issues).toHaveLength(1)
    // 产物不受降级影响：输出与报告两行照常登记。
    expect(confirmed.artifacts?.map((artifact) => artifact.artifactType)).toEqual([
      'original_excel',
      'output_excel',
      'report'
    ])
  })

  it('报告统计逐项断言：构造已知决策集核对 recognized/suggested/userModified/conflicts/risks 每个数字', async () => {
    const ws = await setup()
    const taskId = await driveToReview(ws.service)
    // REVIEW_INPUT 后的决策集合形状（确定性）：
    // name/school=Confirmed 未人工修改（suggested×2）、phone=Conflict 已选候选
    // （conflicts×1、userModified 不计）、emergency=Missing 人工补值（userModified×1、
    // 无来源 → 覆盖率 4/5）、project=Inferred 接受推断（inferred×1）。
    ws.service.submitReview(taskId, REVIEW_INPUT)
    const confirmed = await ws.service.confirmTask(taskId)

    expect(confirmed.report).toMatchObject({
      recognized: 5,
      suggested: 2,
      userModified: 1,
      inferred: 1,
      missing: 0,
      conflicts: 1,
      // risks = 校验 issues 总数（读回降级 warning 恰一条）
      risks: 1,
      completionRate: 100,
      sourceCoverageRate: 80
    })
    // 报告快照与任务状态同源（issues 全量随报告组装）
    expect(confirmed.report?.issues).toEqual(confirmed.validationIssues)
    // 整态过公开契约 Schema（warning issue 不破坏 IPC 边界校验）
    expect(() => fillTaskStateSchema.parse(confirmed)).not.toThrow()
  })

  it('validation_failure 场景归一：真实校验器检出电话格式/超长/时间倒挂 + 读回降级，类型与字段定位可断言', async () => {
    const ws = await setup({ scenario: 'validation_failure' })
    const taskId = await driveToReview(ws.service)
    // 场景夹具在分析期注入可检出形态：7 决策 = 5 常规 + 开始/结束日期倒挂对。
    const analyzed = ws.service.getTask(taskId)
    expect(analyzed.decisions).toHaveLength(7)
    expect(analyzed.formSchema?.fields).toHaveLength(7)
    expect(analyzed.formSchema?.fields.map((field) => field.dataType)).toContain('date')

    ws.service.submitReview(taskId, REVIEW_INPUT)
    const confirmed = await ws.service.confirmTask(taskId)
    // 校验 issue 不阻断完成：用户经"返回审核"修正后生成新产物版本（既有链路）。
    expect(confirmed).toMatchObject({ status: 'completed', progress: 100 })
    // 真实校验器输出（顺序确定：决策声明序的值规则 → logic 配对 → 读回降级）；
    // message 文案从宽（另行断言非空），类型/严重度/字段定位逐条可断。
    expect(
      confirmed.validationIssues?.map((issue) => ({
        fieldId: issue.fieldId,
        type: issue.type,
        severity: issue.severity
      }))
    ).toEqual([
      { fieldId: 'field-v3-phone', type: 'format', severity: 'warning' },
      { fieldId: 'field-v3-project-summary', type: 'length', severity: 'error' },
      { fieldId: 'field-v3-start-date', type: 'logic', severity: 'warning' },
      { type: 'write_consistency', severity: 'warning' }
    ])
    // 文案非空 + 读回降级文案可识别（从宽：只断言关键词，不断言全文）。
    for (const issue of confirmed.validationIssues ?? []) {
      expect(issue.message.length).toBeGreaterThan(0)
    }
    expect(confirmed.validationIssues?.[3]?.message).toContain('写入一致性无法核对')
    expect(confirmed.report?.risks).toBe(4)
  })

  it('写不一致注入：真实 xlsx 原件副本的输出与终值偏差 → write_consistency error 进报告且任务仍 completed', async () => {
    // 构造真实 xlsx 目标表：申请表工作表的 mock 夹具目标格预置"旧值"——mock 输出
    // 是原件字节副本（写入演示链路不真写值），读回核对逐格不等价 → 每个已填字段
    // 产出一条 write_consistency error（真实可复核的核对结论，非降级）。
    const rootDir = await mkdtemp(join(tmpdir(), 'easyfill-write-mismatch-'))
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('申请表')
    sheet.getCell('B4').value = '申请人姓名'
    sheet.getCell('B5').value = '所在学院'
    sheet.getCell('E4').value = '联系电话'
    sheet.getCell('E5').value = '紧急联系人'
    sheet.getCell('A14').value = '项目简介'
    sheet.getCell('C4').value = '旧姓名值'
    sheet.getCell('C5').value = '旧学院值'
    sheet.getCell('F4').value = '旧电话值'
    sheet.getCell('F5').value = '旧联系人值'
    sheet.getCell('B14').value = '旧简介值'
    const mismatchTarget = join(rootDir, '奖学金申请.xlsx')
    await writeFile(mismatchTarget, Buffer.from(new Uint8Array(await workbook.xlsx.writeBuffer())))

    try {
      // setup 建好工作区后先关闭默认实例，再以"构造夹具为目标表"的脚本重建——
      // 默认对话框脚本在任何文件动作发生前已被替换，不会消费 ws.targetPath。
      const ws = await setup()
      ws.service.close()
      const service = ws.reopen(
        scriptedDialogs({ open: [[mismatchTarget], [ws.profilePath, ws.resumePath]] })
      )
      const taskId = await driveToReview(service)
      service.submitReview(taskId, REVIEW_INPUT)
      const confirmed = await service.confirmTask(taskId)

      expect(confirmed).toMatchObject({ status: 'completed', progress: 100 })
      // 值规则零命中（决策值合法）；五个已填字段读回全部与终值偏差 → error。
      expect(
        confirmed.validationIssues?.map((issue) => ({
          fieldId: issue.fieldId,
          type: issue.type,
          severity: issue.severity
        }))
      ).toEqual([
        { fieldId: 'field-v3-name', type: 'write_consistency', severity: 'error' },
        { fieldId: 'field-v3-school', type: 'write_consistency', severity: 'error' },
        { fieldId: 'field-v3-phone', type: 'write_consistency', severity: 'error' },
        { fieldId: 'field-v3-emergency-contact', type: 'write_consistency', severity: 'error' },
        { fieldId: 'field-v3-project-summary', type: 'write_consistency', severity: 'error' }
      ])
      expect(confirmed.report?.risks).toBe(5)
    } finally {
      await rm(rootDir, { recursive: true, force: true })
    }
  })

  it('getCleanupSummary（mock 模式）：本地计数聚合 + remoteFiles 如实为 null', async () => {
    const ws = await setup()
    const taskId = await driveFiles(ws.service)
    await ws.service.prepareTaskFiles(taskId)

    const summary = await ws.service.getCleanupSummary(taskId)
    // 本地事实：3 份任务文件（目标 + 两来源）+ prepare 登记的 1 份原件产物；
    // mock 模式无远端登记，remoteFiles=null（不伪造状态）。
    expect(summary).toEqual({ localFileCount: 3, localArtifactCount: 1, remoteFiles: null })
    expect(() => cleanupSummarySchema.parse(summary)).not.toThrow()
  })

  it('getCleanupSummary：任务不存在抛 TASK_NOT_FOUND', async () => {
    const ws = await setup()
    const error = await tryCallAsync(() => ws.service.getCleanupSummary('task-not-exist'))
    expectError(error)
    expect(error).toMatchObject({ code: 'TASK_NOT_FOUND' })
  })
})
