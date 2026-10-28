import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { loginInputSchema } from '@shared/contracts/auth'
import { StubBackend, fakeSafeStorage } from '../../../tests/support/http-backend'
import { IPC_CHANNELS } from '@shared/ipc-channels'
import { EasyFillService } from '../services/easyfill-service'
import { LibraryService } from '../services/library-service'
import type { IpcServiceBundle } from './register-handlers'

type Handler = (event: unknown, input?: unknown) => Promise<unknown>

const electronMocks = vi.hoisted(() => {
  const handlers = new Map<string, Handler>()
  return {
    handlers,
    writeText: vi.fn(),
    handle: vi.fn((channel: string, handler: Handler) => handlers.set(channel, handler)),
    removeHandler: vi.fn((channel: string) => handlers.delete(channel)),
    // 推送桥（SSE 批次）：getAllWindows 默认无窗口，用例按需覆写为带
    // webContents.send 记录桩的假窗口，验证推送桥把事件转发到所有窗口。
    windowSend: vi.fn(),
    getAllWindows: vi.fn(
      () => [] as Array<{ webContents: { send: (channel: string, payload: unknown) => void } }>
    )
  }
})

vi.mock('electron', () => ({
  clipboard: { writeText: electronMocks.writeText },
  ipcMain: { handle: electronMocks.handle, removeHandler: electronMocks.removeHandler },
  BrowserWindow: { getAllWindows: electronMocks.getAllWindows }
}))

import { registerIpcHandlers } from './register-handlers'

// IPC 边界测试注入真实服务（临时目录承载 SQLite 与任务副本，绝不触碰真实 userData）；
// 文件对话框注入桩，本文件无需真实磁盘文件即可覆盖校验与鉴权路径。
describe('Main IPC 严格边界', () => {
  let rootDir: string
  let core: EasyFillService
  let library: LibraryService
  let services: IpcServiceBundle

  beforeEach(async () => {
    electronMocks.handlers.clear()
    electronMocks.handle.mockClear()
    electronMocks.removeHandler.mockClear()
    electronMocks.writeText.mockClear()
    electronMocks.windowSend.mockClear()
    electronMocks.getAllWindows.mockClear()
    electronMocks.getAllWindows.mockReturnValue([])
    rootDir = await mkdtemp(join(tmpdir(), 'easyfill-ipc-'))
    core = new EasyFillService({
      dbPath: join(rootDir, 'easyfill.db'),
      tasksRootDir: rootDir,
      // 从资料库加入来源材料（2.5）需要资料库副本根；与 library 服务指向同
      // 一临时根下的 library 目录，保持与生产装配一致。
      libraryRootDir: join(rootDir, 'library'),
      fetch: new StubBackend().fetch,
      safeStorage: fakeSafeStorage,
      dialogs: {
        showOpenDialog: vi.fn(),
        showSaveDialog: vi.fn()
      }
    })
    // 资料库真实存储（步骤 7）：与核心服务指向同一临时库文件，副本目录独立，
    // 登录态复用核心服务会话断言；对话框桩与核心服务同款式注入。
    library = new LibraryService({
      dbPath: join(rootDir, 'easyfill.db'),
      libraryRootDir: join(rootDir, 'library'),
      sessionHost: core,
      dialogs: { showOpenDialog: vi.fn() }
    })
    services = { core, library }
  })

  afterEach(async () => {
    library.close()
    core.close()
    await rm(rootDir, { recursive: true, force: true })
  })

  async function login(): Promise<void> {
    await core.login(
      loginInputSchema.parse({ account: 'demo@easyfill.local', password: 'password123' })
    )
  }

  it('全部固定 Channel 与 Handler 一一对应，且清理函数移除全部注册', () => {
    const cleanup = registerIpcHandlers(services)
    // generationStream / stateChanged / fieldDraftStream 是 Main→Renderer 单向推送
    // 通道（无 invoke handler，经 service 事件出口桥接 webContents.send），不计入
    // handler 注册集。
    const pushChannels: Set<string> = new Set([
      IPC_CHANNELS.tasks.generationStream,
      IPC_CHANNELS.tasks.stateChanged,
      IPC_CHANNELS.tasks.fieldDraftStream
    ])
    const invokeChannels = Object.values(IPC_CHANNELS)
      .flatMap((domain) => Object.values(domain))
      .filter((channel) => !pushChannels.has(channel))

    expect([...electronMocks.handlers.keys()].sort()).toEqual([...invokeChannels].sort())
    expect(electronMocks.handle).toHaveBeenCalledTimes(invokeChannels.length)
    cleanup()
    expect(electronMocks.handlers.size).toBe(0)
  })

  it('生成流推送桥把 service 事件出口转发到所有窗口，watch-generation 返回快照', async () => {
    // 桩服务：只实现本用例触达的出口（注册阶段其余 handler 惰性不调用）。
    let bridgeListener:
      ((taskId: string, event: { event: string; id: number; data: unknown }) => void) | undefined
    let stateListener: ((taskId: string, status: string) => void) | undefined
    let fieldDraftListener:
      | ((
          taskId: string,
          fieldId: string,
          event: { event: string; id: number; data: unknown }
        ) => void)
      | undefined
    const stubCore = {
      onGenerationStreamEvent: (listener: typeof bridgeListener) => {
        bridgeListener = listener
        return () => {
          bridgeListener = undefined
        }
      },
      onTaskStateChanged: (listener: typeof stateListener) => {
        stateListener = listener
        return () => {
          stateListener = undefined
        }
      },
      // 草稿流推送桥【风险字段 AI 草稿批次】：service 出口带 fieldId（负载三元组）。
      onFieldDraftStreamEvent: (listener: typeof fieldDraftListener) => {
        fieldDraftListener = listener
        return () => {
          fieldDraftListener = undefined
        }
      },
      watchGeneration: (taskId: string) => ({
        task_id: taskId,
        phase: 'generate_output',
        text: '# 已累积',
        started_at: '2026-09-05T21:00:00+08:00'
      })
    } as unknown as EasyFillService
    electronMocks.getAllWindows.mockReturnValue([
      { webContents: { send: electronMocks.windowSend } },
      { webContents: { send: electronMocks.windowSend } }
    ])
    const cleanup = registerIpcHandlers({ core: stubCore, library })

    // invoke：快照经冻结 schema 校验后返回
    const watchHandler = electronMocks.handlers.get(IPC_CHANNELS.tasks.watchGeneration)
    const watched = await watchHandler?.({}, { taskId: 'task-stream-1' })
    expect(watched).toMatchObject({
      ok: true,
      data: { task_id: 'task-stream-1', phase: 'generate_output', text: '# 已累积' }
    })

    // 推送：service 出口事件 → 两个窗口各收到一次 webContents.send
    bridgeListener?.('task-stream-1', {
      event: 'delta',
      id: 3,
      data: { seq: 3, text: '增量' }
    })
    expect(electronMocks.windowSend).toHaveBeenCalledTimes(2)
    expect(electronMocks.windowSend).toHaveBeenCalledWith(IPC_CHANNELS.tasks.generationStream, {
      taskId: 'task-stream-1',
      event: { event: 'delta', id: 3, data: { seq: 3, text: '增量' } }
    })

    // 状态变更推送桥：service 出口 → 两个窗口各收到一次 { taskId, status }
    stateListener?.('task-stream-1', 'awaiting_user_input')
    expect(electronMocks.windowSend).toHaveBeenCalledTimes(4)
    expect(electronMocks.windowSend).toHaveBeenLastCalledWith(IPC_CHANNELS.tasks.stateChanged, {
      taskId: 'task-stream-1',
      status: 'awaiting_user_input'
    })

    // 草稿流推送桥【风险字段 AI 草稿批次】：service 出口 → 两个窗口各收到一次
    // { taskId, fieldId, event }（负载三元组，event 为契约校验产物原样转发）。
    fieldDraftListener?.('task-stream-1', 'field-1', {
      event: 'delta',
      id: 2,
      data: { seq: 2, text: '草稿增量' }
    })
    expect(electronMocks.windowSend).toHaveBeenCalledTimes(6)
    expect(electronMocks.windowSend).toHaveBeenLastCalledWith(IPC_CHANNELS.tasks.fieldDraftStream, {
      taskId: 'task-stream-1',
      fieldId: 'field-1',
      event: { event: 'delta', id: 2, data: { seq: 2, text: '草稿增量' } }
    })

    // 清理解绑推送桥：后续 service 事件不再触达窗口
    cleanup()
    bridgeListener?.('task-stream-1', { event: 'done', id: 4, data: {} })
    stateListener?.('task-stream-1', 'failed')
    fieldDraftListener?.('task-stream-1', 'field-1', { event: 'done', id: 5, data: {} })
    expect(electronMocks.windowSend).toHaveBeenCalledTimes(6)
  })

  it('输入 Schema 拒绝任意路径和额外字段，且校验失败不执行 Service', async () => {
    await login()
    const draft = await core.createTaskDraft({ taskType: 'form_fill', name: '边界测试任务' })
    const setTargetSpy = vi.spyOn(core, 'setTargetFile')
    registerIpcHandlers(services)

    const handler = electronMocks.handlers.get(IPC_CHANNELS.tasks.setTargetFile)
    const result = await handler?.({}, { taskId: draft.taskId, path: '/private/secret.xlsx' })

    expect(setTargetSpy).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', retryable: false }
    })
  })

  it('阶段 4 三个新 Channel 完成边界校验并接线到服务层', async () => {
    await login()
    registerIpcHandlers(services)

    // 提示词超长在 IPC 边界被拒（Zod 上限 4000），不进入服务层
    const promptHandler = electronMocks.handlers.get(IPC_CHANNELS.tasks.updatePrompt)
    const rejected = await promptHandler?.({}, { taskId: 'task-x', prompt: '长'.repeat(4001) })
    expect(rejected).toMatchObject({ ok: false })

    // startRerun 入参走 taskId 校验：非法入参拒绝
    const rerunHandler = electronMocks.handlers.get(IPC_CHANNELS.tasks.startRerun)
    const rerunRejected = await rerunHandler?.({}, {})
    expect(rerunRejected).toMatchObject({ ok: false })

    // readArtifactContent 入参非法（缺 artifactId）拒绝；合法路径错误信封来自服务层
    const contentHandler = electronMocks.handlers.get(IPC_CHANNELS.tasks.readArtifactContent)
    const contentRejected = await contentHandler?.({}, { taskId: 'task-x' })
    expect(contentRejected).toMatchObject({ ok: false })
    const notFound = await contentHandler?.({}, { taskId: 'task-x', artifactId: 'nope' })
    expect(notFound).toMatchObject({
      ok: false,
      error: { code: 'TASK_NOT_FOUND', retryable: false }
    })
  })

  it('未完成任务导出在 Service 层被拒，错误统一信封', async () => {
    await login()
    const draft = await core.createTaskDraft({ taskType: 'form_fill', name: '导出边界任务' })
    registerIpcHandlers(services)
    const handler = electronMocks.handlers.get(IPC_CHANNELS.tasks.export)
    const result = await handler?.(
      {},
      { taskId: draft.taskId, artifactId: `${draft.taskId}-artifact-1` }
    )

    // 产物归属校验由服务层完成（真实归属伪造路径在服务测试中覆盖）。
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'TASK_NOT_EXPORTABLE', retryable: false }
    })
  })

  it('资料库五 Channel 与 Handler 一一对应，携带路径的输入在边界被拒', async () => {
    const updateSpy = vi.spyOn(services.library, 'updateLibraryEntry')
    registerIpcHandlers(services)

    const libraryChannels = Object.values(IPC_CHANNELS.library)
    expect(libraryChannels).toHaveLength(5)
    expect(libraryChannels.every((channel) => electronMocks.handlers.has(channel))).toBe(true)

    const updateHandler = electronMocks.handlers.get(IPC_CHANNELS.library.update)
    const rejected = await updateHandler?.(
      {},
      { entryId: 'library-entry-1', name: '新名称', path: '/private/成绩单.pdf' }
    )
    expect(updateSpy).not.toHaveBeenCalled()
    expect(rejected).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', retryable: false }
    })
  })

  it('资料库 list 输出通过分页条目 Schema，错误统一信封', async () => {
    registerIpcHandlers(services)

    const listHandler = electronMocks.handlers.get(IPC_CHANNELS.library.list)
    const denied = await listHandler?.({}, undefined)
    expect(denied).toMatchObject({ ok: false, error: { code: 'AUTH_REQUIRED', retryable: false } })

    await login()
    const getHandler = electronMocks.handlers.get(IPC_CHANNELS.library.get)
    const missing = await getHandler?.({}, { entryId: 'library-entry-missing' })
    expect(missing).toMatchObject({
      ok: false,
      error: { code: 'LIBRARY_ENTRY_NOT_FOUND', retryable: false }
    })

    // 步骤 7 起资料库为真实存储、步骤 8 起为服务端分页：新库从空开始，
    // tag 精确筛选在空库上返回第 1 页空列表与零总数（分页信封形状）。
    const listed = await listHandler?.({}, { tag: '个人信息' })
    expect(listed).toMatchObject({ ok: true })
    expect((listed as { data: unknown }).data).toEqual({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20
    })
  })

  it('任务 list 接受筛选分页入参返回分页信封，非法分页在边界被拒', async () => {
    await login()
    for (let index = 0; index < 3; index += 1) {
      await core.createTaskDraft({ taskType: 'form_fill', name: `分页边界任务 ${index + 1}` })
    }
    registerIpcHandlers(services)

    const listHandler = electronMocks.handlers.get(IPC_CHANNELS.tasks.list)

    // 草稿属于 'pending' 筛选：第 1 页 5 条容量下 3 条草稿全部返回，total 如实计数。
    const listed = await listHandler?.({}, { filter: 'pending', page: 1, pageSize: 5 })
    expect(listed).toMatchObject({ ok: true })
    const data = (
      listed as {
        data: { items: Array<{ name: string }>; total: number; page: number; pageSize: number }
      }
    ).data
    expect(data.items.map((task) => task.name)).toEqual([
      '分页边界任务 3',
      '分页边界任务 2',
      '分页边界任务 1'
    ])
    expect(data).toMatchObject({ total: 3, page: 1, pageSize: 5 })

    // 无参调用等价于“全部”第 1 页、每页 20 条（分页契约默认值）。
    const defaulted = await listHandler?.({}, undefined)
    expect((defaulted as { data: { page: number; pageSize: number; total: number } }).data).toEqual(
      { items: expect.any(Array), total: 3, page: 1, pageSize: 20 }
    )

    // 额外字段（如越权的路径）在输入 Schema 边界被拒，不触达 Service。
    const listSpy = vi.spyOn(core, 'listTasks')
    const rejected = await listHandler?.({}, { filter: 'all', page: 1, pageSize: 20, extra: true })
    expect(listSpy).not.toHaveBeenCalled()
    expect(rejected).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', retryable: false }
    })
  })

  // 阶段 2.5 步骤 3：资料库来源 Channel 与 Handler 对应、双向 Zod 在边界生效。
  it('从资料库加入来源材料：空 entryIds 在边界被拒，合法入参转发 Service', async () => {
    await login()
    const draft = await core.createTaskDraft({ taskType: 'form_fill', name: '资料库边界任务' })
    const addFromLibrarySpy = vi.spyOn(core, 'addSourceFilesFromLibrary')
    registerIpcHandlers(services)

    const handler = electronMocks.handlers.get(IPC_CHANNELS.tasks.addSourceFilesFromLibrary)

    // 空 entryIds 违反契约 min(1)，在输入 Schema 边界被拒且不触达 Service。
    const rejected = await handler?.({}, { taskId: draft.taskId, entryIds: [] })
    expect(addFromLibrarySpy).not.toHaveBeenCalled()
    expect(rejected).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', retryable: false }
    })

    // 携带路径的越权输入同样在边界被拒。
    const smuggled = await handler?.(
      {},
      {
        taskId: draft.taskId,
        entryIds: ['library-entry-1'],
        path: '/private/成绩单.pdf'
      }
    )
    expect(smuggled).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', retryable: false }
    })

    // 合法入参经边界校验后原样转发 Service；条目归属由服务层校验（此处条目
    // 不存在，统一错误信封返回 LIBRARY_ENTRY_NOT_FOUND）。
    const forwarded = await handler?.(
      {},
      {
        taskId: draft.taskId,
        entryIds: ['library-entry-missing']
      }
    )
    expect(addFromLibrarySpy).toHaveBeenCalledWith(draft.taskId, ['library-entry-missing'])
    expect(forwarded).toMatchObject({
      ok: false,
      error: { code: 'LIBRARY_ENTRY_NOT_FOUND', retryable: false }
    })
  })

  // 契约拆分（阶段 2 步骤 9，阶段 5 步骤 9 增连接模式）：settings.update 输入只允许
  // 两项可编辑设置，路径字段在边界被拒。
  it('settings.update 只接受两项可编辑设置，localDataPath 在边界被拒且 get 输出真实数据根', async () => {
    await login()
    registerIpcHandlers(services)
    const updateSpy = vi.spyOn(core, 'updateSettings')

    const updateHandler = electronMocks.handlers.get(IPC_CHANNELS.settings.update)
    const rejected = await updateHandler?.(
      {},
      {
        flaskBaseUrl: 'http://127.0.0.1:5000',
        autoCheckUpdates: true,
        localDataPath: '/private/other-path'
      }
    )
    expect(updateSpy).not.toHaveBeenCalled()
    expect(rejected).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', retryable: false }
    })

    const accepted = await updateHandler?.(
      {},
      {
        flaskBaseUrl: 'http://127.0.0.1:6000',
        autoCheckUpdates: false
      }
    )
    expect(updateSpy).toHaveBeenCalledWith({
      flaskBaseUrl: 'http://127.0.0.1:6000',
      autoCheckUpdates: false
    })
    expect(accepted).toMatchObject({ ok: true })

    // settings.get 输出携带 Main 派生的真实数据根（库文件所在目录，测试中即临时根）。
    await login()
    const getHandler = electronMocks.handlers.get(IPC_CHANNELS.settings.get)
    const settingsResult = await getHandler?.({}, undefined)
    expect(settingsResult).toMatchObject({ ok: true })
    expect((settingsResult as { data: { localDataPath: string } }).data.localDataPath).toBe(rootDir)
  })
})
