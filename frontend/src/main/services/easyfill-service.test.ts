import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loginInputSchema, type LoginInput } from '@shared/contracts/auth'
import { providerDescriptorSchema } from '@shared/contracts/provider'
import { appSettingsSchema } from '@shared/contracts/settings'
import { startupCheckResultSchema, type StartupServiceStatus } from '@shared/contracts/startup'
import { fillTaskStateSchema, reviewInputSchema } from '@shared/contracts/task'
import { isEasyFillError } from '@shared/errors'
import { closeDatabase, openDatabase } from '../database'
import { insertLibraryEntry } from '../database/repositories/library-repository'
import { EasyFillService } from './easyfill-service'
import type { EasyFillDialogs } from './easyfill-service'
import type { MockScenario } from './analysis-mock-engine'

// EasyFillService 集成测试：真实 SQLite + 真实文件副本（全部落在临时目录，
// 绝不触碰真实 userData），对话框注入桩以覆盖取消与选中两条路径。
//
// 重点覆盖（计划步骤 6 要求）：
// 1. 同一路径先后构造两次服务的重启持久化（任务/文件/版本/决策/活动完整存在）；
// 2. FILE_SELECTION_CANCELLED（取消后无任何文件行残留）；
// 3. 场景注入失败路径（ai_timeout / context_exceeded / file_read_failed）与
//    mock 时代行为等价；
// 4. prepare → check → analyze → review → confirm 全链路落库后 load 断言；
// 5. 未登录统一 AUTH_REQUIRED。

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
  options: { scenario?: MockScenario; dialogs?: EasyFillDialogs } = {}
): Promise<Workspace> {
  const rootDir = await mkdtemp(join(tmpdir(), 'easyfill-service-'))
  const userFiles = join(rootDir, 'user-files')
  await mkdir(userFiles, { recursive: true })
  const targetPath = await createFile(userFiles, '奖学金申请.xlsx', 'target-workbook-bytes-v1')
  const profilePath = await createFile(userFiles, '个人信息.xlsx', 'profile-bytes')
  const resumePath = await createFile(userFiles, '个人简历.docx', 'resume-bytes')
  const transcriptPath = await createFile(userFiles, '成绩单.pdf', 'transcript-bytes')

  const dbPath = join(rootDir, 'easyfill.db')
  const defaultDialogs = scriptedDialogs({ open: [[targetPath], [profilePath, resumePath]] })
  const construct = (dialogs?: EasyFillDialogs, scenario?: MockScenario): EasyFillService =>
    new EasyFillService({
      dbPath,
      tasksRootDir: rootDir,
      scenario: scenario ?? options.scenario,
      dialogs: dialogs ?? options.dialogs ?? defaultDialogs
    })

  const service = construct()
  service.login(loginInputSchema.parse(validLogin))
  const workspace: Workspace = {
    rootDir,
    targetPath,
    profilePath,
    resumePath,
    transcriptPath,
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

/** 建草稿并完成目标表与来源选择（默认版本推进到 3）。 */
async function driveFiles(service: EasyFillService): Promise<string> {
  const draft = service.createTaskDraft({ name: '链路任务' })
  await service.setTargetFile(draft.taskId)
  await service.addSourceFiles(draft.taskId)
  return draft.taskId
}

/** 完整链路推进到 awaiting_user_input。 */
async function driveToReview(service: EasyFillService): Promise<string> {
  const taskId = await driveFiles(service)
  await service.prepareTaskFiles(taskId)
  service.checkTaskCapacity(taskId)
  service.analyzeTask(taskId)
  return taskId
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
    // 容量事实随版本行持久。
    expect(restored.contextBudget).toMatchObject({ status: 'fits', estimatedInput: 11_000 })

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
    const draft = ws.service.createTaskDraft({ name: '取消路径任务' })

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
  it('ai_timeout：analyze 抛 PROVIDER_TIMEOUT，失败态持久且可重试回 checking_context', async () => {
    const ws = await setup({ scenario: 'ai_timeout' })
    const taskId = await driveFiles(ws.service)
    await ws.service.prepareTaskFiles(taskId)
    ws.service.checkTaskCapacity(taskId)

    let analyzeError: unknown
    try {
      ws.service.analyzeTask(taskId)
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

    // 失败可重试：不改变输入版本与集合，回到容量已通过状态。
    const retried = ws.service.retryTask(taskId)
    expect(retried).toMatchObject({ status: 'checking_context', analysisVersion: 3 })
    expect(retried.sourceFiles?.map((file) => file.status)).toEqual(['ready', 'ready'])
  })

  it('context_exceeded：容量超限阻断分析，移除一份来源后确定性恢复 fits', async () => {
    const ws = await setup({ scenario: 'context_exceeded' })
    const taskId = await driveFiles(ws.service)
    await ws.service.prepareTaskFiles(taskId)

    const budget = ws.service.checkTaskCapacity(taskId)
    expect(budget).toMatchObject({ status: 'exceeded', estimatedInput: 36_000 })
    expect(budget.blockingReasons.length).toBeGreaterThan(0)

    let analyzeError: unknown
    try {
      ws.service.analyzeTask(taskId)
    } catch (error) {
      analyzeError = error
    }
    expectError(analyzeError)
    expect(analyzeError).toMatchObject({ code: 'TASK_CONTEXT_NOT_READY' })
    expect(ws.service.getTask(taskId).decisions).toEqual([])

    // 移除一份来源：版本 +1、回 draft、容量结果失效（对齐 mock 语义）。
    const before = ws.service.getTask(taskId)
    await ws.service.removeTaskFile(taskId, before.sourceFiles?.at(-1)?.id ?? '')
    const changed = ws.service.getTask(taskId)
    expect(changed).toMatchObject({
      status: 'draft',
      analysisVersion: (before.analysisVersion ?? 0) + 1,
      decisions: []
    })
    expect(changed.contextBudget).toBeUndefined()

    await ws.service.prepareTaskFiles(taskId)
    expect(ws.service.checkTaskCapacity(taskId)).toMatchObject({ status: 'fits' })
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
    expect(recovered).toMatchObject({ status: 'checking_context', analysisVersion: version })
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
    expect(recovered).toMatchObject({ status: 'checking_context' })
    expect(recovered.sourceFiles?.every((file) => file.status === 'ready')).toBe(true)
  })
})

describe('EasyFillService 全链路与状态机', () => {
  it('prepare → check → analyze → review → confirm 逐步落库且状态通过公开 Schema', async () => {
    const ws = await setup()
    const draft = ws.service.createTaskDraft({ name: '全链路任务' })
    expect(draft).toMatchObject({ status: 'draft', analysisVersion: 1 })
    expect(() => fillTaskStateSchema.parse(draft)).not.toThrow()

    const target = await ws.service.setTargetFile(draft.taskId)
    expect(target).toMatchObject({ role: 'target_workbook', status: 'pending' })
    expect(ws.service.getTask(draft.taskId).analysisVersion).toBe(2)

    const sources = await ws.service.addSourceFiles(draft.taskId)
    expect(sources.map((file) => file.sourceId)).toEqual(['source-1', 'source-2'])
    expect(ws.service.getTask(draft.taskId).analysisVersion).toBe(3)

    const prepared = await ws.service.prepareTaskFiles(draft.taskId)
    expect(prepared).toMatchObject({ status: 'checking_context', progress: 28 })
    expect(prepared.targetFile?.status).toBe('ready')
    expect(() => fillTaskStateSchema.parse(prepared)).not.toThrow()

    const budget = ws.service.checkTaskCapacity(draft.taskId)
    expect(budget).toMatchObject({ status: 'fits', estimatedInput: 11_000, providerLimit: 32_000 })

    const analyzed = ws.service.analyzeTask(draft.taskId)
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

    const draft = service.createTaskDraft({ name: '版本递进任务' })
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
    service.checkTaskCapacity(taskId)
    expectError(tryCall(() => service.analyzeTask(taskId)))
    expect(service.getTask(taskId)).toMatchObject({ status: 'failed' })

    // 失败态可修改文件集合：移除一份来源并补充新来源，版本推进到 5。
    const before = service.getTask(taskId)
    await service.removeTaskFile(taskId, before.sourceFiles?.at(-1)?.id ?? '')
    await service.addSourceFiles(taskId)
    expect(service.getTask(taskId).analysisVersion).toBe(5)
    service = ws.reopen(dialogs, 'success')

    await service.prepareTaskFiles(taskId)
    service.checkTaskCapacity(taskId)
    const reanalyzed = service.analyzeTask(taskId)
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
    expect(retried).toMatchObject({ status: 'checking_context', analysisVersion: 3 })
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
      ws.service.createTaskDraft({ name: `分页任务 ${index + 1}` })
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
      () => ws.service.createTaskDraft({ name: '未登录' }),
      () => ws.service.checkTaskCapacity('task-direct-1')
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
    const result = ws.service.checkStartup()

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
    const result = ws.service.checkStartup()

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
    const result = ws.service.checkStartup()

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
    // schemaVersion 来自迁移链末位版本。
    expect(diagnostics.schemaVersion).toBe('sqlite-v1')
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

    ws.service.updateSettings({ flaskBaseUrl: 'http://127.0.0.1:9000', autoCheckUpdates: false })
    expect(ws.service.getSettings()).toEqual({
      flaskBaseUrl: 'http://127.0.0.1:9000',
      autoCheckUpdates: false,
      localDataPath: ws.rootDir
    })

    // 纵深防御：直接调用携带 localDataPath 的输入在服务层同样被拒。
    const smuggled = {
      flaskBaseUrl: 'http://127.0.0.1:9000',
      autoCheckUpdates: false,
      localDataPath: '/private/other-path'
    } as unknown as Parameters<typeof ws.service.updateSettings>[0]
    expect(() => ws.service.updateSettings(smuggled)).toThrow()
    // 拒绝后路径真相不受影响。
    expect(ws.service.getSettings().localDataPath).toBe(ws.rootDir)
  })

  it('getProviderStatus 输出不含已退役的 maxContextTokens 且通过契约', async () => {
    const ws = await setup()
    const provider = ws.service.getProviderStatus()

    expect('maxContextTokens' in provider.capabilities).toBe(false)
    expect(() => providerDescriptorSchema.parse(provider)).not.toThrow()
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
    ws.service.checkTaskCapacity(taskId)

    let analyzeError: unknown
    try {
      ws.service.analyzeTask(taskId)
    } catch (error) {
      analyzeError = error
    }
    expectError(analyzeError)
    expect(analyzeError).toMatchObject({ code: 'PROVIDER_TIMEOUT', retryable: true })
  })
})
