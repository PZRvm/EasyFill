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
import { easyfillApi } from './easyfill'
import { providerApi } from './provider'
import { settingsApi } from './settings'
import { systemApi } from './system'
import { tasksApi } from './tasks'

describe('类型化 Preload API', () => {
  beforeEach(() => {
    electronMocks.invoke.mockReset()
    electronMocks.invoke.mockResolvedValue({ ok: true, data: undefined })
  })

  it('28 个公开方法全部绑定到固定白名单 Channel', async () => {
    const registerInput = {
      account: 'demo@easyfill.local',
      displayName: '演示用户',
      password: 'password123',
      confirmPassword: 'password123',
      acceptedTerms: true as const
    }
    const loginInput = { account: registerInput.account, password: registerInput.password }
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
    await tasksApi.createDraft({ name: '直接上下文任务' })
    await tasksApi.list()
    await tasksApi.get('task-1')
    await tasksApi.setTargetFile('task-1')
    await tasksApi.addSourceFiles('task-1')
    await tasksApi.removeTaskFile('task-1', 'task-file-1')
    await tasksApi.prepareFiles('task-1')
    await tasksApi.checkCapacity('task-1')
    await tasksApi.analyze('task-1')
    await tasksApi.cancel('task-1')
    await tasksApi.retry('task-1')
    await tasksApi.submitReview('task-1', review)
    await tasksApi.confirm('task-1')
    await tasksApi.reopenReview('task-1')
    await tasksApi.export('task-1', 'artifact-1')
    await tasksApi.delete('task-1')
    await settingsApi.get()
    await settingsApi.update(settings)
    await providerApi.getStatus()

    const taskChannels = Object.values(IPC_CHANNELS.tasks)
    expect(new Set(taskChannels).size).toBe(taskChannels.length)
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
      [IPC_CHANNELS.tasks.createDraft, { name: '直接上下文任务' }],
      [IPC_CHANNELS.tasks.list, undefined],
      [IPC_CHANNELS.tasks.get, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.setTargetFile, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.addSourceFiles, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.removeTaskFile, { taskId: 'task-1', taskFileId: 'task-file-1' }],
      [IPC_CHANNELS.tasks.prepareFiles, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.checkCapacity, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.analyze, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.cancel, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.retry, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.submitReview, { taskId: 'task-1', review }],
      [IPC_CHANNELS.tasks.confirm, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.reopenReview, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.export, { taskId: 'task-1', artifactId: 'artifact-1' }],
      [IPC_CHANNELS.tasks.delete, { taskId: 'task-1' }],
      [IPC_CHANNELS.settings.get, undefined],
      [IPC_CHANNELS.settings.update, settings],
      [IPC_CHANNELS.provider.getStatus, undefined]
    ])
  })

  it('桥接根对象不再暴露资料库或回写领域', () => {
    const domains = Object.keys(easyfillApi)
    expect(domains).toEqual(['system', 'auth', 'tasks', 'settings', 'provider'])
  })

  it('将 Main 返回的统一错误恢复为纯 DTO 错误，code 在跨桥后仍完整', async () => {
    electronMocks.invoke.mockResolvedValue({
      ok: false,
      error: { code: 'AUTH_REQUIRED', message: '请先登录', retryable: false }
    })

    // contextBridge 会剥掉 Error 实例的自定义属性，桥接错误必须是纯对象。
    const caught = await authApi.getSession().then(
      () => undefined,
      (error: unknown) => error
    )
    expect(caught).not.toBeInstanceOf(Error)
    expect(caught).toMatchObject({ code: 'AUTH_REQUIRED', message: '请先登录', retryable: false })
  })

  it('拒绝无法识别的 IPC 响应', async () => {
    electronMocks.invoke.mockResolvedValue({ unexpected: true })
    await expect(providerApi.getStatus()).rejects.toMatchObject({ code: 'IPC_INVALID_RESPONSE' })
  })

  it('冻结所有领域 API，阻止 Renderer 替换固定桥接方法', () => {
    expect(Object.isFrozen(easyfillApi)).toBe(true)
    expect([authApi, providerApi, settingsApi, systemApi, tasksApi]).toSatisfy((apis: object[]) =>
      apis.every(Object.isFrozen)
    )
  })
})
