import { describe, expect, it, vi } from 'vitest'
import { loginInputSchema, registerInputSchema } from '@shared/contracts/auth'
import { createTaskInputSchema, reviewInputSchema } from '@shared/contracts/task'
import { isEasyFillError } from '@shared/errors'
import { IPC_CHANNELS } from '@shared/ipc-channels'
import { MockEasyFillService, parseMockScenario } from './mock-easyfill-service'

const validLogin = {
  account: 'demo@easyfill.local',
  password: 'password123'
}

// 该测试组覆盖 Mock Service 的全部公开领域，保证后续页面不依赖数据库也能稳定联调。
describe('MockEasyFillService', () => {
  it('启动检查区分正常、远程降级和本地阻断场景', () => {
    expect(new MockEasyFillService().checkStartup().canContinue).toBe(true)
    expect(new MockEasyFillService('ai_timeout').checkStartup().services.at(-1)?.status).toBe(
      'degraded'
    )
    const localFailure = new MockEasyFillService('local_startup_failure').checkStartup()
    expect(localFailure.canContinue).toBe(false)
    expect(localFailure.services[0].status).toBe('failed')
  })

  it('支持注册、登录、会话读取和退出', () => {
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
    expect(service.getSession()?.user.account).toBe(validLogin.account)
    service.logout()
    expect(service.getSession()).toBeNull()
    expect(service.login(loginInputSchema.parse(validLogin)).user.account).toBe(validLogin.account)
    service.clearSession()
    expect(service.getSession()).toBeNull()
  })

  it('支持资料筛选、详情、重解析、导入和删除', () => {
    const service = new MockEasyFillService()
    service.login(loginInputSchema.parse(validLogin))

    expect(service.listFiles({ fileType: 'excel' })).toHaveLength(1)
    expect(service.getFileDetail('file-excel').facts[0].value).toBe('3.88')
    expect(service.getFileDetail('file-excel').units).toHaveLength(4)
    const importResults = service.importFiles({ groupName: '求职资料' })
    expect(importResults).toHaveLength(2)
    expect(importResults[0]).toMatchObject({ outcome: 'reused' })
    expect(importResults[1].file.groupName).toBe('求职资料')
    expect(service.listFiles({ query: '综合平均绩点' })).toHaveLength(1)
    service.reparseFile('file-word')
    expect(service.getFileDetail('file-word').parseStatus).toBe('queued')
    service.deleteFile('file-text')
    expect(service.listFiles({ query: '项目经历' })).toHaveLength(0)
  })

  it('支持任务创建、受控推进、审核、确认和导出', () => {
    vi.useFakeTimers()
    const service = new MockEasyFillService()
    service.login(loginInputSchema.parse(validLogin))
    const task = service.createTask(
      createTaskInputSchema.parse({
        name: '测试填表任务',
        fileName: '测试表.xlsx',
        sizeBytes: 1024
      })
    )

    const firstSnapshot = service.getTask(task.taskId)
    const duplicateSnapshot = service.getTask(task.taskId)
    expect(firstSnapshot.status).toBe('analyzing')
    expect(duplicateSnapshot.progress).toBe(firstSnapshot.progress)
    vi.advanceTimersByTime(7_200)
    expect(service.getTask(task.taskId).status).toBe('awaiting_user_input')
    expect(service.listTasks()[0].taskId).toBe(task.taskId)
    const reviewed = service.submitReview(
      'task-review',
      reviewInputSchema.parse({
        decisions: [
          { fieldId: 'field-phone', action: 'select_candidate', candidateIndex: 0 },
          { fieldId: 'field-emergency-contact', action: 'manual_input', value: '李老师' },
          { fieldId: 'field-project-summary', action: 'accept' }
        ]
      })
    )
    expect(reviewed.status).toBe('awaiting_confirmation')
    expect(reviewed.decisions.every((decision) => !decision.requiresReview)).toBe(true)
    const completed = service.confirmTask('task-review')
    expect(completed.status).toBe('completed')
    expect(completed.report?.fields).toHaveLength(completed.decisions.length)
    expect(completed.artifacts).toHaveLength(1)
    expect(service.writebackTask('task-review', ['field-phone']).writebackFieldIds).toEqual([
      'field-phone'
    ])
    const reopened = service.reopenTaskReview('task-review')
    expect(reopened.status).toBe('awaiting_confirmation')
    expect(service.confirmTask('task-review').artifacts).toHaveLength(2)
    expect(service.exportTask('task-review')).toContain('奖学金申请_已填写_v2.xlsx')
    expect(service.exportTask('task-completed')).toContain('课程分析表_已填写.xlsx')
    vi.useRealTimers()
  })

  it('逐字段保存风险草稿，并阻止必填空值生成结果', () => {
    const service = new MockEasyFillService()
    service.login(loginInputSchema.parse(validLogin))

    const draft = service.submitReview(
      'task-review',
      reviewInputSchema.parse({
        decisions: [{ fieldId: 'field-phone', action: 'select_candidate', candidateIndex: 1 }]
      })
    )
    expect(draft.status).toBe('awaiting_user_input')
    expect(service.getTask('task-review').decisions[3].finalValue).toBe('13900000000')

    service.submitReview(
      'task-review',
      reviewInputSchema.parse({
        decisions: [{ fieldId: 'field-emergency-contact', action: 'keep_empty' }]
      })
    )
    expect(() => service.confirmTask('task-review')).toThrow()
  })

  it('支持设置更新和脱敏 Provider 状态读取', () => {
    const service = new MockEasyFillService()
    service.login(loginInputSchema.parse(validLogin))
    service.updateSettings({
      flaskBaseUrl: 'http://127.0.0.1:5100',
      localDataPath: '/mock/updated',
      autoCheckUpdates: false
    })

    expect(service.getSettings().flaskBaseUrl).toContain('5100')
    expect(service.getProviderStatus()).not.toHaveProperty('apiKey')
    expect(service.getDiagnostics().indexStatus).toBe('ready')
    expect(service.exportDiagnostics()).toContain('easyfill-diagnostics')
  })

  it('未登录访问业务数据时返回统一错误', () => {
    const service = new MockEasyFillService()
    let capturedError: unknown

    try {
      service.listTasks()
    } catch (error) {
      capturedError = error
    }

    expect(isEasyFillError(capturedError)).toBe(true)
    expect(capturedError).toMatchObject({ code: 'AUTH_REQUIRED', retryable: false })
  })

  it('可重复触发解析、超时、校验和导出失败场景', () => {
    const expiredService = new MockEasyFillService('token_expired')
    expiredService.login(loginInputSchema.parse(validLogin))
    let expiredError: unknown
    try {
      expiredService.listFiles()
    } catch (error) {
      expiredError = error
    }
    expect(expiredError).toMatchObject({ code: 'AUTH_TOKEN_EXPIRED' })

    const parseService = new MockEasyFillService('parse_failure')
    parseService.login(loginInputSchema.parse(validLogin))
    expect(parseService.importFiles()[0].file.parseStatus).toBe('failed')

    const ocrService = new MockEasyFillService('ocr_failure')
    ocrService.login(loginInputSchema.parse(validLogin))
    expect(ocrService.importFiles()[0].file.errorMessage).toContain('OCR')

    const authFailureService = new MockEasyFillService('auth_service_unavailable')
    expect(() => authFailureService.login(loginInputSchema.parse(validLogin))).toThrow()

    const timeoutService = new MockEasyFillService('ai_timeout')
    timeoutService.login(loginInputSchema.parse(validLogin))
    expect(() =>
      timeoutService.createTask({ name: '超时任务', fileName: '超时.xlsx', sizeBytes: 1 })
    ).toThrow()
    expect(timeoutService.retryTask('task-failed').status).toBe('retrieving')

    const validationService = new MockEasyFillService('validation_failure')
    validationService.login(loginInputSchema.parse(validLogin))
    expect(validationService.getTask('task-completed').validationIssues).toHaveLength(4)

    const exportService = new MockEasyFillService('export_failure')
    exportService.login(loginInputSchema.parse(validLogin))
    let exportError: unknown
    try {
      exportService.exportTask('task-completed')
    } catch (error) {
      exportError = error
    }
    expect(exportError).toMatchObject({ code: 'EXPORT_FILE_BUSY', retryable: true })
  })
})

// Channel 测试锁定 domain:action 命名和唯一性，避免新增 Handler 时发生冲突。
describe('IPC Channel 白名单', () => {
  it('所有 Channel 均唯一且符合 domain:action 命名', () => {
    const channels = Object.values(IPC_CHANNELS).flatMap((domain) => Object.values(domain))
    expect(new Set(channels).size).toBe(channels.length)
    expect(channels.every((channel) => /^[a-z]+:[a-z-]+$/.test(channel))).toBe(true)
  })

  it('未知 Mock 场景安全回退到 success', () => {
    expect(parseMockScenario('unknown')).toBe('success')
  })
})
