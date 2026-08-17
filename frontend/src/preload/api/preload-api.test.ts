import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS } from '@shared/ipc-channels'

const electronMocks = vi.hoisted(() => ({
  invoke: vi.fn()
}))

// 测试环境替换 Electron 模块，只观察 Preload 是否调用固定 Channel 和正确参数。
vi.mock('electron', () => ({
  ipcRenderer: { invoke: electronMocks.invoke }
}))

import { authApi } from './auth'
import { libraryApi } from './library'
import { providerApi } from './provider'
import { settingsApi } from './settings'
import { systemApi } from './system'
import { tasksApi } from './tasks'

describe('类型化 Preload API', () => {
  beforeEach(() => {
    electronMocks.invoke.mockReset()
    electronMocks.invoke.mockResolvedValue({ ok: true, data: undefined })
  })

  it('26 个公开方法全部绑定到固定白名单 Channel', async () => {
    const registerInput = {
      account: 'demo@easyfill.local',
      displayName: '演示用户',
      password: 'password123',
      confirmPassword: 'password123',
      acceptedTerms: true as const
    }
    const loginInput = { account: registerInput.account, password: registerInput.password }
    const taskInput = { name: '测试任务', fileName: '测试.xlsx', sizeBytes: 1 }
    const review = {
      decisions: [{ fieldId: 'field-1', action: 'keep_empty' as const }]
    }
    const settings = {
      flaskBaseUrl: 'http://127.0.0.1:5000',
      localDataPath: '/mock/EasyFill',
      autoCheckUpdates: true
    }

    await systemApi.checkStartup()
    await systemApi.getDiagnostics()
    await systemApi.exportDiagnostics()
    await systemApi.copyText('/mock/EasyFill')
    await authApi.register(registerInput)
    await authApi.login(loginInput)
    await authApi.logout()
    await authApi.getSession()
    await authApi.clearSession()
    await libraryApi.importFiles()
    await libraryApi.listFiles({ query: '成绩单' })
    await libraryApi.getFileDetail('file-1')
    await libraryApi.deleteFile('file-1')
    await libraryApi.reparseFile('file-1')
    await tasksApi.create(taskInput)
    await tasksApi.list()
    await tasksApi.get('task-1')
    await tasksApi.retry('task-1')
    await tasksApi.submitReview('task-1', review)
    await tasksApi.confirm('task-1')
    await tasksApi.reopenReview('task-1')
    await tasksApi.writeback('task-1', ['field-1'])
    await tasksApi.export('task-1')
    await settingsApi.get()
    await settingsApi.update(settings)
    await providerApi.getStatus()

    expect(electronMocks.invoke.mock.calls).toEqual([
      [IPC_CHANNELS.system.checkStartup, undefined],
      [IPC_CHANNELS.system.getDiagnostics, undefined],
      [IPC_CHANNELS.system.exportDiagnostics, undefined],
      [IPC_CHANNELS.system.copyText, { text: '/mock/EasyFill' }],
      [IPC_CHANNELS.auth.register, registerInput],
      [IPC_CHANNELS.auth.login, loginInput],
      [IPC_CHANNELS.auth.logout, undefined],
      [IPC_CHANNELS.auth.getSession, undefined],
      [IPC_CHANNELS.auth.clearSession, undefined],
      [IPC_CHANNELS.library.importFiles, {}],
      [IPC_CHANNELS.library.listFiles, { query: '成绩单' }],
      [IPC_CHANNELS.library.getFileDetail, { id: 'file-1' }],
      [IPC_CHANNELS.library.deleteFile, { id: 'file-1' }],
      [IPC_CHANNELS.library.reparseFile, { id: 'file-1' }],
      [IPC_CHANNELS.tasks.create, taskInput],
      [IPC_CHANNELS.tasks.list, undefined],
      [IPC_CHANNELS.tasks.get, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.retry, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.submitReview, { taskId: 'task-1', review }],
      [IPC_CHANNELS.tasks.confirm, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.reopenReview, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.writeback, { taskId: 'task-1', fieldIds: ['field-1'] }],
      [IPC_CHANNELS.tasks.export, { taskId: 'task-1' }],
      [IPC_CHANNELS.settings.get, undefined],
      [IPC_CHANNELS.settings.update, settings],
      [IPC_CHANNELS.provider.getStatus, undefined]
    ])
  })

  it('将 Main 返回的统一错误恢复为带 code 的本地错误', async () => {
    electronMocks.invoke.mockResolvedValue({
      ok: false,
      error: { code: 'AUTH_REQUIRED', message: '请先登录', retryable: false }
    })

    await expect(authApi.getSession()).rejects.toMatchObject({
      name: 'EasyFillBridgeError',
      code: 'AUTH_REQUIRED',
      retryable: false
    })
  })

  it('拒绝无法识别的 IPC 响应', async () => {
    electronMocks.invoke.mockResolvedValue({ unexpected: true })
    await expect(providerApi.getStatus()).rejects.toMatchObject({ code: 'IPC_INVALID_RESPONSE' })
  })
})
