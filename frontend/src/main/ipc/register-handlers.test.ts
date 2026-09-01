import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { loginInputSchema } from '@shared/contracts/auth'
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
    removeHandler: vi.fn((channel: string) => handlers.delete(channel))
  }
})

vi.mock('electron', () => ({
  clipboard: { writeText: electronMocks.writeText },
  ipcMain: { handle: electronMocks.handle, removeHandler: electronMocks.removeHandler }
}))

import { registerIpcHandlers } from './register-handlers'

// IPC 边界测试注入真实服务（临时目录承载 SQLite 与任务副本，绝不触碰真实 userData）；
// 文件对话框注入桩，本文件无需真实磁盘文件即可覆盖校验与鉴权路径。
describe('Main IPC 严格边界', () => {
  let rootDir: string
  let core: EasyFillService
  let services: IpcServiceBundle

  beforeEach(async () => {
    electronMocks.handlers.clear()
    electronMocks.handle.mockClear()
    electronMocks.removeHandler.mockClear()
    electronMocks.writeText.mockClear()
    rootDir = await mkdtemp(join(tmpdir(), 'easyfill-ipc-'))
    core = new EasyFillService({
      dbPath: join(rootDir, 'easyfill.db'),
      tasksRootDir: rootDir,
      dialogs: {
        showOpenDialog: vi.fn(),
        showSaveDialog: vi.fn()
      }
    })
    services = { core, library: new LibraryService(core) }
  })

  afterEach(async () => {
    core.close()
    await rm(rootDir, { recursive: true, force: true })
  })

  function login(): void {
    core.login(loginInputSchema.parse({ account: 'demo@easyfill.local', password: 'password123' }))
  }

  it('全部固定 Channel 与 Handler 一一对应，且清理函数移除全部注册', () => {
    const cleanup = registerIpcHandlers(services)
    const channels = Object.values(IPC_CHANNELS).flatMap((domain) => Object.values(domain))

    expect([...electronMocks.handlers.keys()].sort()).toEqual([...channels].sort())
    expect(electronMocks.handle).toHaveBeenCalledTimes(channels.length)
    cleanup()
    expect(electronMocks.handlers.size).toBe(0)
  })

  it('输入 Schema 拒绝任意路径和额外字段，且校验失败不执行 Service', async () => {
    login()
    const draft = core.createTaskDraft({ name: '边界测试任务' })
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

  it('未完成任务导出在 Service 层被拒，错误统一信封', async () => {
    login()
    const draft = core.createTaskDraft({ name: '导出边界任务' })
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

  it('资料库 list 输出通过条目 Schema，错误统一信封', async () => {
    registerIpcHandlers(services)

    const listHandler = electronMocks.handlers.get(IPC_CHANNELS.library.list)
    const denied = await listHandler?.({}, undefined)
    expect(denied).toMatchObject({ ok: false, error: { code: 'AUTH_REQUIRED', retryable: false } })

    login()
    const getHandler = electronMocks.handlers.get(IPC_CHANNELS.library.get)
    const missing = await getHandler?.({}, { entryId: 'library-entry-missing' })
    expect(missing).toMatchObject({
      ok: false,
      error: { code: 'LIBRARY_ENTRY_NOT_FOUND', retryable: false }
    })

    // 过渡版 LibraryService 仍带四条固定夹具，tag 精确筛选行为与 mock 时代一致。
    const listed = await listHandler?.({}, { tag: '个人信息' })
    expect(listed).toMatchObject({ ok: true })
    expect((listed as { data: { entryId: string }[] }).data.map((entry) => entry.entryId)).toEqual([
      'library-entry-1',
      'library-entry-2',
      'library-entry-4'
    ])
  })
})
