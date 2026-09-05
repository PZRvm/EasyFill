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

  it('37 个公开方法全部绑定到固定白名单 Channel', async () => {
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
    // 更新输入只携带可编辑设置（阶段 5 步骤 9 增连接模式；localDataPath 由 Main 派生只读）。
    const settingsUpdateInput = {
      flaskBaseUrl: 'http://127.0.0.1:5000',
      backendConnection: 'mock' as const,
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
    await tasksApi.createDraft({ taskType: 'form_fill', name: '直接上下文任务' })
    await tasksApi.list()
    await tasksApi.get('task-1')
    await tasksApi.setTargetFile('task-1')
    await tasksApi.addSourceFiles('task-1')
    await tasksApi.addSourceFilesFromLibrary('task-1', ['library-entry-1'])
    await tasksApi.removeTaskFile('task-1', 'task-file-1')
    await tasksApi.prepareFiles('task-1')
    await tasksApi.analyze('task-1')
    await tasksApi.cancel('task-1')
    await tasksApi.retry('task-1')
    await tasksApi.submitReview('task-1', review)
    await tasksApi.confirm('task-1')
    await tasksApi.reopenReview('task-1')
    await tasksApi.export('task-1', 'artifact-1')
    await tasksApi.updatePrompt('task-1', '新的填写口径')
    await tasksApi.updatePrompt('task-1')
    await tasksApi.updateName('task-1', '改名后的任务')
    await tasksApi.startRerun('task-1')
    await tasksApi.readArtifactContent('task-1', 'artifact-1')
    await tasksApi.delete('task-1')
    await libraryApi.addFiles()
    await libraryApi.list()
    await libraryApi.get('library-entry-1')
    await libraryApi.update({ entryId: 'library-entry-1', name: '新名称' })
    await libraryApi.remove('library-entry-1')
    await settingsApi.get()
    await settingsApi.update(settingsUpdateInput)
    await providerApi.getStatus()

    const taskChannels = Object.values(IPC_CHANNELS.tasks)
    // tasks 域 21→20 方法（容量检查移除、名称修改并入）：唯一 Channel，无重复。
    expect(taskChannels).toHaveLength(20)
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
      [IPC_CHANNELS.tasks.createDraft, { taskType: 'form_fill', name: '直接上下文任务' }],
      [IPC_CHANNELS.tasks.list, undefined],
      [IPC_CHANNELS.tasks.get, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.setTargetFile, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.addSourceFiles, { taskId: 'task-1' }],
      [
        IPC_CHANNELS.tasks.addSourceFilesFromLibrary,
        { taskId: 'task-1', entryIds: ['library-entry-1'] }
      ],
      [IPC_CHANNELS.tasks.removeTaskFile, { taskId: 'task-1', taskFileId: 'task-file-1' }],
      [IPC_CHANNELS.tasks.prepareFiles, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.analyze, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.cancel, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.retry, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.submitReview, { taskId: 'task-1', review }],
      [IPC_CHANNELS.tasks.confirm, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.reopenReview, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.export, { taskId: 'task-1', artifactId: 'artifact-1' }],
      [IPC_CHANNELS.tasks.updatePrompt, { taskId: 'task-1', prompt: '新的填写口径' }],
      [IPC_CHANNELS.tasks.updatePrompt, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.updateName, { taskId: 'task-1', name: '改名后的任务' }],
      [IPC_CHANNELS.tasks.startRerun, { taskId: 'task-1' }],
      [IPC_CHANNELS.tasks.readArtifactContent, { taskId: 'task-1', artifactId: 'artifact-1' }],
      [IPC_CHANNELS.tasks.delete, { taskId: 'task-1' }],
      [IPC_CHANNELS.library.addFiles, undefined],
      [IPC_CHANNELS.library.list, undefined],
      [IPC_CHANNELS.library.get, { entryId: 'library-entry-1' }],
      [IPC_CHANNELS.library.update, { entryId: 'library-entry-1', name: '新名称' }],
      [IPC_CHANNELS.library.remove, { entryId: 'library-entry-1' }],
      [IPC_CHANNELS.settings.get, undefined],
      [IPC_CHANNELS.settings.update, settingsUpdateInput],
      [IPC_CHANNELS.provider.getStatus, undefined]
    ])
  })

  it('桥接根对象暴露六个固定域且无回写', () => {
    const domains = Object.keys(easyfillApi)
    expect(domains).toEqual(['system', 'auth', 'tasks', 'library', 'settings', 'provider'])
    expect(domains).not.toContain('writeback')
  })

  it('资料库五方法绑定唯一 Channel，参数形态固定且不携带路径', async () => {
    const libraryChannels = Object.values(IPC_CHANNELS.library)
    expect(new Set(libraryChannels).size).toBe(libraryChannels.length)

    await libraryApi.addFiles()
    await libraryApi.list()
    await libraryApi.list({ tag: '成绩', keyword: '成绩单', page: 2, pageSize: 10 })
    await libraryApi.get('library-entry-1')
    await libraryApi.update({ entryId: 'library-entry-1', tags: ['成绩'] })
    await libraryApi.remove('library-entry-1')

    expect(electronMocks.invoke.mock.calls).toEqual([
      // addFiles 无参数；list 无参调用传 undefined、携带筛选与分页时原样转发查询对象；
      // update 携带输入对象；remove 只携带 entryId，不含任何路径字段。
      [IPC_CHANNELS.library.addFiles, undefined],
      [IPC_CHANNELS.library.list, undefined],
      [IPC_CHANNELS.library.list, { tag: '成绩', keyword: '成绩单', page: 2, pageSize: 10 }],
      [IPC_CHANNELS.library.get, { entryId: 'library-entry-1' }],
      [IPC_CHANNELS.library.update, { entryId: 'library-entry-1', tags: ['成绩'] }],
      [IPC_CHANNELS.library.remove, { entryId: 'library-entry-1' }]
    ])
  })

  it('任务列表查询携带筛选与分页参数原样转发', async () => {
    await tasksApi.list({ filter: 'active', page: 2, pageSize: 5 })

    expect(electronMocks.invoke.mock.calls).toEqual([
      // 筛选与分页参数不经 Preload 改写，全部交由 Main 按分页契约校验执行。
      [IPC_CHANNELS.tasks.list, { filter: 'active', page: 2, pageSize: 5 }]
    ])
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
    expect([authApi, libraryApi, providerApi, settingsApi, systemApi, tasksApi]).toSatisfy(
      (apis: object[]) => apis.every(Object.isFrozen)
    )
  })
})
