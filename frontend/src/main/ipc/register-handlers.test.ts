import { beforeEach, describe, expect, it, vi } from 'vitest'
import { loginInputSchema } from '@shared/contracts/auth'
import { IPC_CHANNELS } from '@shared/ipc-channels'
import { MockEasyFillService } from '../mocks/mock-easyfill-service'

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

describe('Main IPC 严格边界', () => {
  beforeEach(() => {
    electronMocks.handlers.clear()
    electronMocks.handle.mockClear()
    electronMocks.removeHandler.mockClear()
    electronMocks.writeText.mockClear()
  })

  it('全部固定 Channel 与 Handler 一一对应，且清理函数移除全部注册', () => {
    const cleanup = registerIpcHandlers(new MockEasyFillService())
    const channels = Object.values(IPC_CHANNELS).flatMap((domain) => Object.values(domain))

    expect([...electronMocks.handlers.keys()].sort()).toEqual([...channels].sort())
    expect(electronMocks.handle).toHaveBeenCalledTimes(channels.length)
    cleanup()
    expect(electronMocks.handlers.size).toBe(0)
  })

  it('输入 Schema 拒绝任意路径和额外字段，且校验失败不执行 Service', async () => {
    const service = new MockEasyFillService()
    service.login(
      loginInputSchema.parse({ account: 'demo@easyfill.local', password: 'password123' })
    )
    const setTargetSpy = vi.spyOn(service, 'setTargetFile')
    registerIpcHandlers(service)

    const handler = electronMocks.handlers.get(IPC_CHANNELS.tasks.setTargetFile)
    const result = await handler?.(
      {},
      { taskId: 'task-direct-happy', path: '/private/secret.xlsx' }
    )

    expect(setTargetSpy).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', retryable: false }
    })
  })

  it('显式 artifactId 通过边界后仍必须由 Service 校验任务归属', async () => {
    const service = new MockEasyFillService()
    service.login(
      loginInputSchema.parse({ account: 'demo@easyfill.local', password: 'password123' })
    )
    registerIpcHandlers(service)
    const handler = electronMocks.handlers.get(IPC_CHANNELS.tasks.export)
    const result = await handler?.(
      {},
      {
        taskId: 'task-completed',
        artifactId: 'other-task-artifact'
      }
    )

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'TASK_ARTIFACT_NOT_FOUND', retryable: false }
    })
  })
})
