import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loginInputSchema, type LoginInput } from '@shared/contracts/auth'
import { providerDescriptorSchema } from '@shared/contracts/provider'
import { appSettingsSchema } from '@shared/contracts/settings'
import { taskFileSchema } from '@shared/contracts/task'
import { isEasyFillError, type EasyFillError } from '@shared/errors'
import { closeDatabase, openDatabase } from '../database'
import { createTask } from '../database/repositories/task-repository'
import { StubBackend, fakeSafeStorage } from '../../../tests/support/http-backend'
import {
  deleteLibraryEntry,
  getLibraryEntryById,
  insertLibraryEntry
} from '../database/repositories/library-repository'
import { EasyFillService } from './easyfill-service'
import type { EasyFillDialogs } from './easyfill-service'

// 临时 SQLite / 文件副本上的本地编排覆盖。所有远端行为经 HTTP/SSE 注入替身，
// 成功、错误、恢复、真实工作簿写入与报告断言完整保留在 easyfill-service.real.test.ts。

const validLogin: LoginInput = { account: 'demo@easyfill.local', password: 'password123' }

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
  /** 关闭当前服务后，在同一路径上重建并登录（模拟应用重启）。 */
  backend: StubBackend
  reopen: (dialogs?: EasyFillDialogs) => Promise<EasyFillService>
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
    dialogs?: EasyFillDialogs
    /** 装配遗漏分支使用，正常测试与生产都提供资料库目录。 */
    omitLibraryRootDir?: boolean
  } = {}
): Promise<Workspace> {
  const rootDir = await mkdtemp(join(tmpdir(), 'easyfill-service-'))
  const userFiles = join(rootDir, 'user-files')
  await mkdir(userFiles, { recursive: true })
  const targetPath = join(userFiles, '奖学金申请.xlsx')
  await writeFile(
    targetPath,
    await readFile(join(import.meta.dirname, 'form-schema/fixtures/scenario1-target.xlsx'))
  )
  const profilePath = await createFile(userFiles, '个人信息.xlsx', 'profile-bytes')
  const resumePath = await createFile(userFiles, '个人简历.docx', 'resume-bytes')
  const transcriptPath = await createFile(userFiles, '成绩单.pdf', 'transcript-bytes')
  // 资料库副本根（临时目录）：从资料库加入来源材料的装配前提，与任务副本目录隔离。
  const libraryDir = join(rootDir, 'library')
  await mkdir(libraryDir, { recursive: true })

  const dbPath = join(rootDir, 'easyfill.db')
  const defaultDialogs = scriptedDialogs({ open: [[targetPath], [profilePath, resumePath]] })
  const backend = new StubBackend()
  const construct = (dialogs?: EasyFillDialogs): EasyFillService =>
    new EasyFillService({
      dbPath,
      tasksRootDir: rootDir,
      libraryRootDir: options.omitLibraryRootDir ? undefined : libraryDir,
      dialogs: dialogs ?? options.dialogs ?? defaultDialogs,
      fetch: backend.fetch,
      safeStorage: fakeSafeStorage
    })

  const service = construct()
  await service.login(loginInputSchema.parse(validLogin))
  const workspace: Workspace = {
    rootDir,
    targetPath,
    profilePath,
    resumePath,
    transcriptPath,
    libraryDir,
    service,
    backend,
    reopen: async (dialogs) => {
      // 关闭旧连接再重建：模拟"应用退出后重新启动"，且保证测试结束只留一个连接。
      workspace.service.close()
      const reopened = construct(dialogs)
      await reopened.login(loginInputSchema.parse(validLogin))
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
 * 等待任务到达指定状态【SSE 流式改造批次】：真实 HTTP 的 SSE 在后台推进，
 * confirmTask 受理即返回 analyzing 快照，终态落库需轮询等待。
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
  const draft = await service.createTaskDraft({ taskType: 'form_fill', name: '链路任务' })
  await service.setTargetFile(draft.taskId)
  await service.addSourceFiles(draft.taskId)
  return draft.taskId
}

/** 完整链路推进到 awaiting_user_input（容量复核已移除，准备后直接分析）。 */
async function driveToReview(service: EasyFillService): Promise<string> {
  const taskId = await driveFiles(service)
  await service.prepareTaskFiles(taskId)
  // analyzeTask 自阶段 6 步骤 11 起为 async（real 分支读表与触发是异步 I/O）：
  // 等待后台 SSE 终态落库后再进入审核。
  await service.analyzeTask(taskId)
  await waitForTaskStatus(service, taskId, 'awaiting_confirmation')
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
      ownerLocalId: seed.ownerLocalId ?? 'user-backend-1',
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

describe('EasyFillService 文件选择取消', () => {
  it('取消目标表与来源选择都返回 FILE_SELECTION_CANCELLED 且不写任何文件行', async () => {
    const ws = await setup({ dialogs: cancelledDialogs })
    const draft = await ws.service.createTaskDraft({ taskType: 'form_fill', name: '取消路径任务' })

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

describe('EasyFillService 任务列表服务端分页', () => {
  it('filter 映射状态集合，LIMIT/OFFSET 分页并返回筛选总数', async () => {
    const ws = await setup()
    // 7 条草稿：契约页大小闭集下限为 5，第 2 页应只剩最新两条中的后两条。
    for (let index = 0; index < 7; index += 1) {
      await ws.service.createTaskDraft({ taskType: 'form_fill', name: `分页任务 ${index + 1}` })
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
    await ws.service.logout()
    const invocations: Array<() => unknown> = [
      () => ws.service.listTasks(),
      () => ws.service.getTask('task-direct-1'),
      () => ws.service.createTaskDraft({ taskType: 'form_fill', name: '未登录' }),
      () => ws.service.updateTaskName('task-direct-1', '未登录改名')
    ]
    for (const invoke of invocations) {
      let captured: unknown
      try {
        await invoke()
      } catch (error) {
        captured = error
      }
      expectError(captured)
      expect(captured).toMatchObject({ code: 'AUTH_REQUIRED', retryable: false })
    }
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
        ownerLocalId: 'user-backend-1',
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
    // schemaVersion 来自迁移链末位版本（001+002+003+004 → v4）。
    expect(diagnostics.schemaVersion).toBe('sqlite-v4')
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

    await ws.service.updateSettings({
      flaskBaseUrl: 'http://127.0.0.1:9000',
      autoCheckUpdates: false
    })
    await ws.service.login(validLogin)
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
    await expect(ws.service.updateSettings(smuggled)).rejects.toThrow()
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
    const draft = await ws.service.createTaskDraft({
      taskType: 'form_fill',
      name: '资料库来源任务'
    })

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

    // 版本说明（004）：v1 为建草稿、v2 为资料库批量加入（一份说明覆盖整批份数）。
    const versions = await ws.service.listVersions(draft.taskId)
    expect(versions.map((row) => row.analysisVersion)).toEqual([2, 1])
    expect(versions.map((row) => row.reason)).toEqual([
      '从资料库添加来源材料（2 份）',
      '创建任务草稿'
    ])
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
    const draft = await ws.service.createTaskDraft({ taskType: 'form_fill', name: '半写防护任务' })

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
    const draft = await ws.service.createTaskDraft({
      taskType: 'form_fill',
      name: '跨用户隔离任务'
    })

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
    const draft = await ws.service.createTaskDraft({
      taskType: 'form_fill',
      name: '互不影响-删条目'
    })
    await ws.service.addSourceFilesFromLibrary(draft.taskId, [entryId])

    // 模拟资料库删除的净效果：行删除 + 物理副本删除（两表零外键零联动清理）。
    const db = openDatabase(join(ws.rootDir, 'easyfill.db'))
    try {
      expect(deleteLibraryEntry(db, 'user-backend-1', entryId)).not.toBeNull()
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
    const draft = await ws.service.createTaskDraft({
      taskType: 'form_fill',
      name: '互不影响-删任务'
    })
    await ws.service.addSourceFilesFromLibrary(draft.taskId, [entryId])

    await ws.service.deleteTask(draft.taskId)

    // 资料库副本文件与条目行原样保留（任务目录清理不越界到资料库根）。
    await expect(readFile(join(ws.libraryDir, ...storageKey.split('/')), 'utf8')).resolves.toBe(
      'internship-bytes'
    )
    const db = openDatabase(join(ws.rootDir, 'easyfill.db'))
    try {
      expect(getLibraryEntryById(db, 'user-backend-1', entryId)).not.toBeNull()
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
    const draft = await ws.service.createTaskDraft({ taskType: 'form_fill', name: '装配缺失任务' })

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
    const draft = await ws.service.createTaskDraft({ taskType: 'form_fill', name: '重复条目任务' })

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
    const draft = await ws.service.createTaskDraft({ taskType: 'form_fill', name: '批次失败任务' })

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
    const draft = await ws.service.createTaskDraft({ taskType: 'form_fill', name: '失效条目任务' })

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

describe('EasyFillService 生成任务闭环', () => {
  it('generate 允许无提示词建草稿（门禁在准备侧）；prepare 缺提示词拒绝；generate 任务 setTargetFile 拒绝', async () => {
    const ws = await setup()
    // 【用户实测反馈】先选文件后补提示词是合法顺序：建草稿不再要求提示词，
    // 完整性门禁收口在 prepareTaskFiles（准备文件侧的服务层第二道防线）。
    const draft = await ws.service.createTaskDraft({ taskType: 'generate', name: '生成任务' })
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
    const first = await ws.service.createTaskDraft({ taskType: 'form_fill', name: '任务一' })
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
    const second = await ws.service.createTaskDraft({
      taskType: 'generate',
      name: '任务二',
      prompt: '请汇总'
    })
    expect(second.taskId).toBe('task-direct-3')
  })

  it('修改任务名称：可编辑状态接受且不派生新版本；未变化不写库；非可编辑状态拒绝', async () => {
    const ws = await setup()
    const draft = await ws.service.createTaskDraft({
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
})

describe('EasyFillService 任务提示词（updateTaskPrompt）', () => {
  it('修改提示词派生新版本并回到 draft；未变化不推进版本；填表任务可清空', async () => {
    const ws = await setup()
    const service = await ws.reopen(scriptedDialogs({ open: [[ws.profilePath, ws.resumePath]] }))
    const draft = await service.createTaskDraft({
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

    // 版本说明（004）：提示词变化派生的 v2 标注"修改任务提示词"；建草稿的 v1
    // 说明不随后续编辑改写（版本行不可变）。
    const versions = await service.listVersions(draft.taskId)
    expect(versions.map((row) => row.analysisVersion)).toEqual([2, 1])
    expect(versions.map((row) => row.reason)).toEqual(['修改任务提示词', '创建任务草稿'])

    // 填表任务提示词选填：可清空（prompt 缺省 = 清空语义，读回省略键）。
    const fill = await service.createTaskDraft({
      taskType: 'form_fill',
      name: '填表选填',
      prompt: '填写口径'
    })
    expect(fill.prompt).toBe('填写口径')
    const cleared = service.updateTaskPrompt(fill.taskId, undefined)
    expect(cleared.analysisVersion).toBe(2)
    expect(cleared.prompt).toBeUndefined()
  })

  it('系统对话框路径的版本说明：选目标表/加来源/移除来源各自标注产生原因', async () => {
    const ws = await setup()
    // 默认对话框脚本：目标表一批 + 系统来源两份（个人信息.xlsx / 个人简历.docx）。
    const draft = await ws.service.createTaskDraft({ taskType: 'form_fill', name: '说明口径任务' })
    await ws.service.setTargetFile(draft.taskId)
    await ws.service.addSourceFiles(draft.taskId)

    // 移除一条来源：说明携带被移除材料的文件名快照（行删除前捕获）。
    const sources = ws.service.getTask(draft.taskId).sourceFiles ?? []
    await ws.service.removeTaskFile(draft.taskId, sources[0].id)

    const versions = await ws.service.listVersions(draft.taskId)
    expect(versions.map((row) => row.analysisVersion)).toEqual([4, 3, 2, 1])
    expect(versions.map((row) => row.reason)).toEqual([
      `移除来源材料「${sources[0].fileName}」`,
      '添加来源材料（2 份）',
      '选择目标工作簿',
      '创建任务草稿'
    ])
  })

  it('generate 清空提示词拒绝；文件集合锁定状态拒绝修改', async () => {
    const ws = await setup()
    // 脚本同时覆盖 generate 部分（无对话框消费）与填表链路（目标表 + 来源两批）。
    const service = await ws.reopen(
      scriptedDialogs({ open: [[ws.targetPath], [ws.profilePath, ws.resumePath]] })
    )
    const draft = await service.createTaskDraft({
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
    const service = await ws.reopen(scriptedDialogs({ open: [[ws.profilePath]] }))
    const draft = await service.createTaskDraft({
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
      expect(deleteLibraryEntry(db, 'user-backend-1', entryId)).not.toBeNull()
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
