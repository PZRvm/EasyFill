import { describe, expect, it } from 'vitest'
import { loginInputSchema, registerInputSchema } from '@shared/contracts/auth'
import { LIBRARY_TAG_MAX_COUNT, libraryEntrySchema } from '@shared/contracts/library'
import { fillTaskStateSchema, reviewInputSchema } from '@shared/contracts/task'
import { isEasyFillError } from '@shared/errors'
import { IPC_CHANNELS } from '@shared/ipc-channels'
import { MockEasyFillService, parseMockScenario } from './mock-easyfill-service'
import { MOCK_TIME, mockLibraryEntries, mockTasks } from './mock-fixtures'

const validLogin = loginInputSchema.parse({
  account: 'demo@easyfill.local',
  password: 'password123'
})

function authenticatedService(
  scenario: ConstructorParameters<typeof MockEasyFillService>[0] = 'success'
): MockEasyFillService {
  const service = new MockEasyFillService(scenario)
  service.login(validLogin)
  return service
}

function prepareHappyTask(service: MockEasyFillService): string {
  const task = service.createTaskDraft({ name: '测试直接上下文任务' })
  service.setTargetFile(task.taskId)
  service.addSourceFiles(task.taskId)
  expect(service.prepareTaskFiles(task.taskId).status).toBe('checking_context')
  expect(service.checkTaskCapacity(task.taskId).status).toBe('fits')
  return task.taskId
}

describe('MockEasyFillService 直接上下文状态机', () => {
  it('全部冻结任务夹具通过公开 FillTaskState Schema', () => {
    expect(mockTasks.map((task) => fillTaskStateSchema.parse(task))).toHaveLength(9)
  })

  it('完成草稿、文件、容量、分析、人工处理、确认与指定产物导出的正常闭环', () => {
    const service = authenticatedService()
    const taskId = prepareHappyTask(service)
    const analyzed = service.analyzeTask(taskId)

    expect(analyzed.status).toBe('awaiting_user_input')
    expect(analyzed.steps.map((step) => step.label)).toEqual([
      '准备任务文件',
      '复核上下文容量',
      '整批提交文件',
      '执行直接模型分析',
      '校验结构化输出',
      '等待人工处理'
    ])
    const confirmed = analyzed.decisions.filter((decision) => decision.status === 'Confirmed')
    expect(confirmed.every((decision) => (decision.sources?.length ?? 0) > 0)).toBe(true)
    const conflict = analyzed.decisions.find((decision) => decision.status === 'Conflict')
    expect(conflict?.selectedAlternativeIndex).toBeUndefined()
    expect(conflict?.alternatives?.every((candidate) => candidate.sources.length > 0)).toBe(true)
    expect(
      analyzed.decisions.find((decision) => decision.status === 'Inferred')?.reason
    ).toBeTruthy()
    expect(
      analyzed.decisions.find((decision) => decision.status === 'Missing')?.sources
    ).toBeUndefined()

    const reviewed = service.submitReview(
      taskId,
      reviewInputSchema.parse({
        decisions: [
          { fieldId: 'field-phone', action: 'select_candidate', candidateIndex: 0 },
          { fieldId: 'field-emergency-contact', action: 'manual_input', value: '李老师' },
          { fieldId: 'field-project-summary', action: 'accept' }
        ]
      })
    )
    expect(reviewed.status).toBe('awaiting_confirmation')
    const completed = service.confirmTask(taskId)
    const artifactId = completed.artifacts?.at(-1)?.artifactId
    expect(completed.status).toBe('completed')
    expect(artifactId).toBeDefined()
    expect(service.exportTask(taskId, artifactId ?? '')).toBe(`mock-export://${artifactId}`)
  })

  it('公开 TaskFile 不暴露路径、localRef、内容或 Secret', () => {
    const service = authenticatedService()
    const task = service.createTaskDraft({ name: '边界测试' })
    const target = service.setTargetFile(task.taskId)
    const sources = service.addSourceFiles(task.taskId)
    const serialized = JSON.stringify([target, ...sources])

    expect(target.role).toBe('target_workbook')
    expect(sources.every((file) => file.role === 'source' && file.sourceId)).toBe(true)
    expect(serialized).not.toMatch(/localRef|absolutePath|fileContent|apiKey|secret|token/i)
  })

  it('重复来源只复用一次，文件集合变化才递增 analysisVersion', () => {
    const service = authenticatedService()
    const draft = service.createTaskDraft({ name: '版本测试' })
    expect(draft.analysisVersion).toBe(1)
    service.setTargetFile(draft.taskId)
    expect(service.getTask(draft.taskId).analysisVersion).toBe(2)
    const firstSources = service.addSourceFiles(draft.taskId)
    expect(service.getTask(draft.taskId).analysisVersion).toBe(3)
    const duplicateSources = service.addSourceFiles(draft.taskId)
    expect(duplicateSources.map((file) => file.contentHash)).toEqual(
      firstSources.map((file) => file.contentHash)
    )
    expect(new Set(duplicateSources.map((file) => file.contentHash)).size).toBe(2)
    expect(service.getTask(draft.taskId).analysisVersion).toBe(3)
    service.removeTaskFile(draft.taskId, duplicateSources[0].id)
    expect(service.getTask(draft.taskId).analysisVersion).toBe(4)
  })

  it('失败文件、文件不全与容量超限均原子阻断 analyze 且不生成 decisions', () => {
    const fileFailure = authenticatedService()
    expect(() => fileFailure.analyzeTask('task-file-read-failed')).toThrow()
    expect(fileFailure.getTask('task-file-read-failed').decisions).toEqual([])

    const incomplete = authenticatedService()
    const draft = incomplete.createTaskDraft({ name: '文件不全' })
    incomplete.setTargetFile(draft.taskId)
    expect(() => incomplete.analyzeTask(draft.taskId)).toThrow()
    expect(incomplete.getTask(draft.taskId).decisions).toEqual([])

    const exceeded = authenticatedService()
    expect(() => exceeded.analyzeTask('task-context-exceeded')).toThrow()
    expect(exceeded.getTask('task-context-exceeded')).toMatchObject({
      status: 'checking_context',
      decisions: []
    })
  })

  it('文件读取失败 retry 后保持输入版本与集合，并在下一次 prepare 确定性恢复', () => {
    const frozen = authenticatedService()
    const frozenBefore = frozen.getTask('task-file-read-failed')
    const frozenRetried = frozen.retryTask('task-file-read-failed')
    expect(frozenRetried.analysisVersion).toBe(frozenBefore.analysisVersion)
    expect(frozenRetried.sourceFiles?.map((file) => file.id)).toEqual(
      frozenBefore.sourceFiles?.map((file) => file.id)
    )
    expect(frozen.prepareTaskFiles('task-file-read-failed')).toMatchObject({
      status: 'checking_context',
      analysisVersion: frozenBefore.analysisVersion
    })

    const scenario = authenticatedService('file_read_failed')
    const scenarioTask = scenario.createTaskDraft({ name: '一次性读取失败' })
    scenario.setTargetFile(scenarioTask.taskId)
    scenario.addSourceFiles(scenarioTask.taskId)
    const firstFailure = scenario.prepareTaskFiles(scenarioTask.taskId)
    const version = firstFailure.analysisVersion
    const fileIds = firstFailure.sourceFiles?.map((file) => file.id)
    expect(firstFailure.status).toBe('failed')
    scenario.retryTask(scenarioTask.taskId)
    const recovered = scenario.prepareTaskFiles(scenarioTask.taskId)
    expect(recovered).toMatchObject({ status: 'checking_context', analysisVersion: version })
    expect(recovered.sourceFiles?.map((file) => file.id)).toEqual(fileIds)
    expect(recovered.sourceFiles?.every((file) => file.status === 'ready')).toBe(true)
  })

  it('容量超限时可修改文件集合，重新准备后容量恢复 fits', () => {
    const service = authenticatedService()
    const before = service.getTask('task-context-exceeded')
    const removedId = before.sourceFiles?.at(-1)?.id
    expect(removedId).toBeDefined()

    service.removeTaskFile('task-context-exceeded', removedId ?? '')
    const changed = service.getTask('task-context-exceeded')
    expect(changed).toMatchObject({
      status: 'draft',
      analysisVersion: (before.analysisVersion ?? 0) + 1,
      decisions: []
    })
    expect(changed.contextBudget).toBeUndefined()
    expect(service.prepareTaskFiles('task-context-exceeded').status).toBe('checking_context')
    expect(service.checkTaskCapacity('task-context-exceeded').status).toBe('fits')
  })

  it('已完成与待人工处理任务不能重新 check/analyze，且失败调用不改变状态', () => {
    const service = authenticatedService()
    for (const taskId of ['task-completed', 'task-review']) {
      const before = service.getTask(taskId)
      expect(() => service.checkTaskCapacity(taskId)).toThrow()
      expect(() => service.analyzeTask(taskId)).toThrow()
      expect(service.getTask(taskId)).toEqual(before)
    }
  })

  it('Provider 拒绝、超时和非法输出都失败且无部分结果', () => {
    const rejected = authenticatedService()
    expect(() => rejected.analyzeTask('task-provider-rejected')).toThrow()
    expect(rejected.getTask('task-provider-rejected')).toMatchObject({
      status: 'failed',
      decisions: [],
      error: { code: 'PROVIDER_CONTEXT_REJECTED', retryable: true }
    })

    const timeout = authenticatedService()
    const timeoutVersion = timeout.getTask('task-ai-timeout').analysisVersion
    const timeoutFiles = timeout.getTask('task-ai-timeout').sourceFiles?.map((file) => file.id)
    const retried = timeout.retryTask('task-ai-timeout')
    expect(retried.analysisVersion).toBe(timeoutVersion)
    expect(retried.sourceFiles?.map((file) => file.id)).toEqual(timeoutFiles)
    expect(() => timeout.analyzeTask('task-ai-timeout')).toThrow()
    expect(timeout.getTask('task-ai-timeout').decisions).toEqual([])

    const invalid = authenticatedService('invalid_output')
    const invalidTaskId = prepareHappyTask(invalid)
    expect(() => invalid.analyzeTask(invalidTaskId)).toThrow()
    expect(invalid.getTask(invalidTaskId)).toMatchObject({
      status: 'failed',
      decisions: [],
      error: { code: 'PROVIDER_OUTPUT_INVALID' }
    })
  })

  it('Token 过期清理会话，重新登录后可读取同一失败任务', () => {
    const service = authenticatedService()
    expect(() => service.analyzeTask('task-auth-expired')).toThrow()
    expect(service.getSession()).toBeNull()
    service.login(validLogin)
    expect(service.getTask('task-auth-expired')).toMatchObject({
      status: 'failed',
      decisions: [],
      error: { code: 'AUTH_TOKEN_EXPIRED', retryable: false }
    })
  })

  it('取消只允许合法进行态，并可在不改变输入版本的前提下重试', () => {
    const service = authenticatedService()
    const before = service.getTask('task-provider-rejected')
    const cancelled = service.cancelTask('task-provider-rejected')
    expect(cancelled.status).toBe('cancelled')
    const retried = service.retryTask('task-provider-rejected')
    expect(retried.analysisVersion).toBe(before.analysisVersion)
    expect(retried.sourceFiles?.map((file) => file.id)).toEqual(
      before.sourceFiles?.map((file) => file.id)
    )
    expect(() => service.cancelTask('task-direct-happy')).toThrow()
  })

  it('产物 ID 必须属于当前任务，并确定性覆盖写入与导出失败', () => {
    const service = authenticatedService()
    expect(() => service.exportTask('task-completed', 'other-task-artifact')).toThrow()

    const exportFailure = authenticatedService('export_failure')
    let busyError: unknown
    try {
      exportFailure.exportTask('task-completed', 'task-completed-artifact-1')
    } catch (error) {
      busyError = error
    }
    expect(isEasyFillError(busyError)).toBe(true)
    expect(busyError).toMatchObject({ code: 'EXPORT_FILE_BUSY', retryable: true })

    // 错误码语义与场景正交：export_failure 场景下伪造产物 ID 仍报“产物不存在”，
    // 场景注入不先于归属校验触发，不会被“文件被占用”掩盖。
    let forgedError: unknown
    try {
      exportFailure.exportTask('task-completed', 'other-task-artifact')
    } catch (error) {
      forgedError = error
    }
    expect(isEasyFillError(forgedError)).toBe(true)
    expect(forgedError).toMatchObject({ code: 'TASK_ARTIFACT_NOT_FOUND', retryable: false })

    const writeFailure = authenticatedService('write_failure')
    const taskId = prepareHappyTask(writeFailure)
    writeFailure.analyzeTask(taskId)
    writeFailure.submitReview(taskId, {
      decisions: [
        { fieldId: 'field-phone', action: 'select_candidate', candidateIndex: 0 },
        { fieldId: 'field-emergency-contact', action: 'manual_input', value: '李老师' },
        { fieldId: 'field-project-summary', action: 'accept' }
      ]
    })
    expect(() => writeFailure.confirmTask(taskId)).toThrow()
    expect(writeFailure.getTask(taskId).error?.code).toBe('TASK_WRITE_FAILED')
  })

  it('删除任务只删除内存快照，且保留认证、设置和 Provider 能力', () => {
    const service = authenticatedService()
    const task = service.createTaskDraft({ name: '待删除' })
    service.deleteTask(task.taskId)
    expect(() => service.getTask(task.taskId)).toThrow()

    service.updateSettings({
      flaskBaseUrl: 'http://127.0.0.1:5100',
      localDataPath: '/mock/updated',
      autoCheckUpdates: false
    })
    expect(service.getSettings().flaskBaseUrl).toContain('5100')
    expect(service.getProviderStatus().capabilities.nativeFileInput).toBe(true)
    expect(service.getDiagnostics()).toMatchObject({ indexedFileCount: 0 })
  })

  it('保留注册登录能力，且不再提供资料库兼容方法', () => {
    const service = new MockEasyFillService()
    const registered = service.register(
      registerInputSchema.parse({
        ...validLogin,
        displayName: '测试用户',
        confirmPassword: validLogin.password,
        acceptedTerms: true
      })
    )
    expect(registered.user.displayName).toBe('测试用户')
    // 资料库方法已删除：实例上不再存在任何旧域入口。
    const legacyMethods = ['importFiles', 'listFiles', 'getFileDetail', 'deleteFile', 'reparseFile']
    for (const method of legacyMethods) {
      expect((service as unknown as Record<string, unknown>)[method]).toBeUndefined()
    }
    service.logout()
    expect(service.getSession()).toBeNull()
  })

  it('未登录错误统一，未知场景安全回退 success', () => {
    const service = new MockEasyFillService()
    let captured: unknown
    try {
      service.listTasks()
    } catch (error) {
      captured = error
    }
    expect(isEasyFillError(captured)).toBe(true)
    expect(captured).toMatchObject({ code: 'AUTH_REQUIRED', retryable: false })
    expect(parseMockScenario('unknown')).toBe('success')
  })
})

describe('MockEasyFillService 资料库（仅元数据）', () => {
  it('固定资料库夹具通过公开 LibraryEntry Schema', () => {
    expect(mockLibraryEntries.map((entry) => libraryEntrySchema.parse(entry))).toHaveLength(4)
  })

  it('五方法成功路径：列表、筛选搜索、详情、上传、更新与删除', () => {
    const service = authenticatedService()
    const initial = service.listLibraryEntries()
    expect(initial.map((entry) => entry.entryId)).toEqual([
      'library-entry-1',
      'library-entry-2',
      'library-entry-3',
      'library-entry-4'
    ])

    // tag 精确筛选
    expect(service.listLibraryEntries({ tag: '成绩' }).map((entry) => entry.entryId)).toEqual([
      'library-entry-1'
    ])
    // 名称关键词包含匹配；描述不参与搜索（"最新版"只出现在条目 2 的描述里）
    expect(service.listLibraryEntries({ keyword: '简历' }).map((entry) => entry.entryId)).toEqual([
      'library-entry-2'
    ])
    expect(service.listLibraryEntries({ keyword: '最新版' })).toEqual([])
    // 组合筛选取交集
    expect(
      service.listLibraryEntries({ tag: '个人信息', keyword: '成绩' }).map((entry) => entry.entryId)
    ).toEqual(['library-entry-1'])

    const detail = service.getLibraryEntry('library-entry-3')
    expect(detail).toMatchObject({ name: '家庭收入明细', tags: ['财务'] })
    expect(detail.description).toBeUndefined()

    const upload = service.addLibraryFiles()
    expect(upload.added.map((entry) => entry.entryId)).toEqual([
      'library-entry-5',
      'library-entry-6'
    ])
    expect(upload.duplicates.map((entry) => entry.entryId)).toEqual(['library-entry-1'])
    expect(service.listLibraryEntries()).toHaveLength(6)

    const updated = service.updateLibraryEntry({
      entryId: 'library-entry-3',
      name: '家庭收入明细（2026）',
      description: '含父母收入证明页',
      tags: ['财务', '个人信息']
    })
    expect(updated).toMatchObject({
      name: '家庭收入明细（2026）',
      description: '含父母收入证明页',
      tags: ['财务', '个人信息'],
      updatedAt: MOCK_TIME
    })

    service.removeLibraryEntry('library-entry-4')
    let removed: unknown
    try {
      service.getLibraryEntry('library-entry-4')
    } catch (error) {
      removed = error
    }
    expect(removed).toMatchObject({ code: 'LIBRARY_ENTRY_NOT_FOUND', retryable: false })
    expect(service.listLibraryEntries()).toHaveLength(5)
  })

  it('第二次上传 added 与 duplicates 并存，不静默去重', () => {
    const service = authenticatedService()
    service.addLibraryFiles()

    const second = service.addLibraryFiles()
    // 第二批：成绩单与夹具同 Hash、申请书与首批同 Hash，均进入重复提示；
    // 获奖证书按批次号生成新 Hash，仍作为新条目写入。
    expect(second.added.map((entry) => entry.entryId)).toEqual(['library-entry-7'])
    expect(second.duplicates.map((entry) => entry.entryId)).toEqual([
      'library-entry-1',
      'library-entry-5'
    ])
    // 重复内容不重复写入状态：两批上传后共 7 条（4 夹具 + 3 个真正新增）。
    expect(service.listLibraryEntries()).toHaveLength(7)
  })

  it('未登录时五个资料库方法统一拒绝', () => {
    const service = new MockEasyFillService()
    const invocations: Array<() => unknown> = [
      () => service.addLibraryFiles(),
      () => service.listLibraryEntries(),
      () => service.getLibraryEntry('library-entry-1'),
      () => service.updateLibraryEntry({ entryId: 'library-entry-1', name: '新名称' }),
      () => service.removeLibraryEntry('library-entry-1')
    ]
    for (const invoke of invocations) {
      let captured: unknown
      try {
        invoke()
      } catch (error) {
        captured = error
      }
      expect(isEasyFillError(captured)).toBe(true)
      expect(captured).toMatchObject({ code: 'AUTH_REQUIRED', retryable: false })
    }
  })

  it('越界元数据拒绝且不产生部分写入', () => {
    const service = authenticatedService()
    const before = service.getLibraryEntry('library-entry-2')
    const invalidTagSets = [
      ['带 空格'],
      [''],
      ['长'.repeat(25)],
      Array.from({ length: LIBRARY_TAG_MAX_COUNT + 1 }, (_, index) => `标签${index}`)
    ]
    for (const tags of invalidTagSets) {
      let captured: unknown
      try {
        service.updateLibraryEntry({ entryId: 'library-entry-2', tags })
      } catch (error) {
        captured = error
      }
      expect(isEasyFillError(captured)).toBe(true)
      expect(captured).toMatchObject({ code: 'LIBRARY_TAG_INVALID', retryable: false })
    }
    // 校验失败后条目保持原状
    expect(service.getLibraryEntry('library-entry-2')).toEqual(before)

    let missing: unknown
    try {
      service.getLibraryEntry('library-entry-999')
    } catch (error) {
      missing = error
    }
    expect(missing).toMatchObject({ code: 'LIBRARY_ENTRY_NOT_FOUND', retryable: false })
    expect(() =>
      service.updateLibraryEntry({ entryId: 'library-entry-999', name: '新名称' })
    ).toThrow()
  })

  it('资料库增删改不改变任何任务状态快照', () => {
    const service = authenticatedService()
    const taskSnapshot = service.listTasks()
    service.addLibraryFiles()
    service.updateLibraryEntry({ entryId: 'library-entry-1', tags: ['成绩'] })
    service.removeLibraryEntry('library-entry-2')
    expect(service.listTasks()).toEqual(taskSnapshot)
  })

  it('公开资料库条目不暴露路径或存储位置字段', () => {
    const service = authenticatedService()
    const upload = service.addLibraryFiles()
    const serialized = JSON.stringify([
      ...service.listLibraryEntries(),
      ...upload.added,
      ...upload.duplicates
    ])
    expect(serialized).not.toMatch(/localRef|storageKey|absolutePath|filePath|secret/i)
  })
})

describe('IPC Channel 白名单', () => {
  it('所有 Channel 唯一且符合 domain:action 命名', () => {
    const channels = Object.values(IPC_CHANNELS).flatMap((domain) => Object.values(domain))
    expect(new Set(channels).size).toBe(channels.length)
    expect(channels.every((channel) => /^[a-z]+:[a-z-]+$/.test(channel))).toBe(true)
  })
})
