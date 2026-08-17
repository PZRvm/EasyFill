import type { LoginInput, RegisterInput, Session } from '@shared/contracts/auth'
import type {
  FileDetail,
  ImportFileResult,
  ImportFilesInput,
  LibraryListInput,
  LocalFile
} from '@shared/contracts/library'
import type { ProviderDescriptor } from '@shared/contracts/provider'
import type { AppSettings } from '@shared/contracts/settings'
import type { StartupCheckResult } from '@shared/contracts/startup'
import type { SystemDiagnostics } from '@shared/contracts/system'
import type { CreateTaskInput, FillTaskState, ReviewInput } from '@shared/contracts/task'
import { createEasyFillError } from '@shared/errors'
import {
  MOCK_TIME,
  mockFileDetails,
  mockFiles,
  mockProvider,
  mockSession,
  mockSettings,
  mockTasks
} from './mock-fixtures'

export type MockScenario =
  | 'success'
  | 'token_expired'
  | 'auth_service_unavailable'
  | 'parse_failure'
  | 'ocr_failure'
  | 'ai_timeout'
  | 'validation_failure'
  | 'export_failure'
  | 'local_startup_failure'

const mockScenarios = new Set<MockScenario>([
  'success',
  'token_expired',
  'auth_service_unavailable',
  'parse_failure',
  'ocr_failure',
  'ai_timeout',
  'validation_failure',
  'export_failure',
  'local_startup_failure'
])

// 环境变量属于不可信输入，未知场景回退到 success，避免 Main 启动时进入不可预测状态。
export function parseMockScenario(value: string | undefined): MockScenario {
  return value && mockScenarios.has(value as MockScenario) ? (value as MockScenario) : 'success'
}

// structuredClone 保证调用方不能直接修改 Mock Service 内部状态。
function clone<T>(value: T): T {
  return structuredClone(value)
}

export class MockEasyFillService {
  private session: Session | null = null
  private files = clone(mockFiles)
  private tasks = clone(mockTasks)
  private settings = clone(mockSettings)
  private taskCounter = 1
  private taskProgressStartedAt = new Map<string, number>()
  private taskProgressApplied = new Map<string, number>()

  constructor(private readonly scenario: MockScenario = 'success') {
    // 校验失败场景同时覆盖必填、格式、长度和基础逻辑四类报告问题。
    if (scenario === 'validation_failure') {
      const completedTask = this.tasks.find((task) => task.taskId === 'task-completed')
      const issues = this.createValidationIssues()
      if (completedTask) {
        completedTask.validationIssues = issues
        if (completedTask.report) completedTask.report.issues = issues
      }
    }
  }

  checkStartup(): StartupCheckResult {
    const localFailed = this.scenario === 'local_startup_failure'
    const remoteDegraded = this.scenario === 'ai_timeout'

    // 启动检查使用固定顺序和文案，便于自动化测试稳定覆盖三类启动分支。
    return {
      services: [
        {
          id: 'app-data',
          label: '应用数据目录',
          status: localFailed ? 'failed' : 'ready',
          message: localFailed ? '无法访问应用数据目录，请检查系统权限' : '安全目录已准备'
        },
        {
          id: 'local-service',
          label: '本地资料服务',
          status: localFailed ? 'failed' : 'ready',
          message: localFailed ? '本地服务初始化失败' : '文件与任务服务可用'
        },
        {
          id: 'search-index',
          label: '检索索引',
          status: localFailed ? 'failed' : 'ready',
          message: localFailed ? '索引目录不可写入' : '索引结构已就绪'
        },
        {
          id: 'remote-provider',
          label: 'Flask / AI 服务',
          status: remoteDegraded ? 'degraded' : 'ready',
          message: remoteDegraded ? '远程服务暂不可用，可先管理本地资料' : 'Mock Provider 连接正常'
        }
      ],
      canContinue: !localFailed,
      checkedAt: MOCK_TIME
    }
  }

  register(input: RegisterInput): Session {
    this.session = {
      ...clone(mockSession),
      user: {
        ...clone(mockSession.user),
        account: input.account,
        displayName: input.displayName
      }
    }
    return clone(this.session)
  }

  login(input: LoginInput): Session {
    if (this.scenario === 'auth_service_unavailable') {
      throw createEasyFillError(
        'AUTH_SERVICE_UNAVAILABLE',
        '登录服务暂时不可用，请检查连接后重试',
        true
      )
    }
    if (input.account === 'invalid@easyfill.local') {
      throw createEasyFillError('AUTH_INVALID_CREDENTIALS', '账号或密码错误', false)
    }

    this.session = {
      ...clone(mockSession),
      user: { ...clone(mockSession.user), account: input.account }
    }
    return clone(this.session)
  }

  logout(): void {
    this.session = null
  }

  getSession(): Session | null {
    if (this.scenario === 'token_expired') {
      this.session = null
      throw createEasyFillError('AUTH_TOKEN_EXPIRED', '登录状态已过期，请重新登录', false)
    }
    return this.session ? clone(this.session) : null
  }

  clearSession(): void {
    this.session = null
  }

  importFiles(input: ImportFilesInput = {}): ImportFileResult[] {
    this.assertSession()

    if (this.scenario === 'parse_failure') {
      const failedFile: LocalFile = {
        id: 'file-failed',
        name: '损坏的扫描件.pdf',
        fileType: 'pdf',
        sizeBytes: 16_400,
        parseStatus: 'failed',
        parseProgress: 100,
        factCount: 0,
        hash: 'mock-hash-failed',
        parseVersion: 'mock-pdf-v1',
        updatedAt: MOCK_TIME,
        errorMessage: '文件内容无法读取，可重新解析或移除该资料'
      }
      this.files = [...this.files.filter((file) => file.id !== failedFile.id), failedFile]
      return [
        {
          file: clone(failedFile),
          outcome: 'added',
          message: '资料已加入，但解析失败，可查看原因后重试'
        }
      ]
    }

    if (this.scenario === 'ocr_failure') {
      const failedImage: LocalFile = {
        id: 'file-ocr-failed',
        name: '模糊证书扫描件.png',
        fileType: 'image',
        sizeBytes: 318_400,
        parseStatus: 'failed',
        parseProgress: 100,
        factCount: 0,
        groupName: input.groupName,
        hash: 'mock-hash-ocr-failed',
        parseVersion: 'mock-ocr-v1',
        updatedAt: MOCK_TIME,
        errorMessage: 'OCR 无法识别清晰文字，请更换图片或重新解析'
      }
      this.files = [...this.files.filter((file) => file.id !== failedImage.id), failedImage]
      return [
        {
          file: clone(failedImage),
          outcome: 'added',
          message: 'OCR 识别失败，原始图片仍安全保留'
        }
      ]
    }

    const [transcript, resume] = this.files
    if (input.groupName && resume) resume.groupName = input.groupName
    return [
      {
        file: clone(transcript),
        outcome: 'reused',
        message: 'Hash 已存在，已复用原有解析结果'
      },
      {
        file: clone(resume),
        outcome: 'added',
        message: input.groupName ? `已加入“${input.groupName}”资料组` : '已加入未分组资料'
      }
    ]
  }

  listFiles(input: LibraryListInput = {}): LocalFile[] {
    this.assertSession()
    const normalizedQuery = input.query?.toLocaleLowerCase()

    return clone(
      this.files.filter((file) => {
        const detail = mockFileDetails[file.id]
        const searchableContent = [
          file.name,
          file.groupName,
          ...(detail?.units.map((unit) => unit.content) ?? []),
          ...(detail?.facts.flatMap((fact) => [fact.factType, fact.value]) ?? [])
        ]
          .filter(Boolean)
          .join(' ')
          .toLocaleLowerCase()
        const matchesQuery = normalizedQuery ? searchableContent.includes(normalizedQuery) : true
        const matchesType = input.fileType ? file.fileType === input.fileType : true
        const matchesStatus = input.parseStatus ? file.parseStatus === input.parseStatus : true
        const matchesGroup = input.groupName ? file.groupName === input.groupName : true
        return matchesQuery && matchesType && matchesStatus && matchesGroup
      })
    )
  }

  getFileDetail(id: string): FileDetail {
    this.assertSession()
    const file = this.files.find((item) => item.id === id)
    if (!file) throw createEasyFillError('LIBRARY_FILE_NOT_FOUND', '未找到指定资料', false)

    const detail = mockFileDetails[id]
    if (detail) return { ...clone(detail), ...clone(file) }

    return { ...clone(file), units: [], facts: [], indexStatus: 'not_started' }
  }

  deleteFile(id: string): void {
    this.assertSession()
    const initialLength = this.files.length
    this.files = this.files.filter((file) => file.id !== id)
    if (this.files.length === initialLength) {
      throw createEasyFillError('LIBRARY_FILE_NOT_FOUND', '未找到要删除的资料', false)
    }
  }

  reparseFile(id: string): void {
    this.assertSession()
    const file = this.files.find((item) => item.id === id)
    if (!file) throw createEasyFillError('LIBRARY_FILE_NOT_FOUND', '未找到要重新解析的资料', false)
    file.parseStatus = 'queued'
    file.parseProgress = 0
    delete file.errorMessage
  }

  createTask(input: CreateTaskInput): FillTaskState {
    const session = this.assertSession()
    const taskId = `task-created-${this.taskCounter++}`
    if (this.getProviderStatus().health !== 'healthy') {
      throw createEasyFillError(
        'PROVIDER_UNAVAILABLE',
        'AI 服务当前不可用，资料库仍可浏览，请稍后再创建任务',
        true
      )
    }
    const task: FillTaskState = {
      taskId,
      userId: session.user.id,
      name: input.name,
      status: 'analyzing',
      providerBinding: clone(mockTasks[0].providerBinding),
      originalFileName: input.fileName,
      progress: 8,
      steps: [
        {
          id: 'structure',
          label: '重建 Excel 结构',
          status: 'running'
        },
        {
          id: 'fields',
          label: '识别表单字段',
          status: 'pending'
        },
        {
          id: 'facts',
          label: '查询结构化 Fact',
          status: 'pending'
        },
        {
          id: 'search',
          label: '执行全文与向量检索',
          status: 'pending'
        },
        { id: 'evidence', label: '匹配字段证据', status: 'pending' },
        { id: 'evaluate', label: '判断冲突与缺失', status: 'pending' }
      ],
      decisions: [],
      validationIssues: [],
      createdAt: MOCK_TIME,
      updatedAt: MOCK_TIME
    }
    this.tasks = [task, ...this.tasks]
    this.startTaskProgression(task.taskId)
    return clone(task)
  }

  listTasks(): FillTaskState[] {
    this.assertSession()
    this.syncAllTaskProgress()
    return clone(this.tasks)
  }

  getTask(taskId: string): FillTaskState {
    this.assertSession()
    const task = this.findTask(taskId)
    this.syncTaskProgress(task)
    return clone(task)
  }

  retryTask(taskId: string): FillTaskState {
    this.assertSession()
    const task = this.findTask(taskId)
    const failedStep = task.steps.find((step) => step.status === 'failed')

    if (task.status !== 'failed' || !task.error?.retryable || !failedStep) {
      throw createEasyFillError('TASK_NOT_RETRYABLE', '当前任务没有可重试的失败阶段', false)
    }

    // 重试只恢复失败节点，不创建新任务，也不清除已经完成的分析结果。
    failedStep.status = 'running'
    task.status = ['facts', 'search', 'evidence', 'retrieve'].includes(failedStep.id)
      ? 'retrieving'
      : 'analyzing'
    task.error = undefined
    task.updatedAt = MOCK_TIME
    this.startTaskProgression(task.taskId)
    return clone(task)
  }

  submitReview(taskId: string, review: ReviewInput): FillTaskState {
    this.assertSession()
    const task = this.findTask(taskId)
    if (!['awaiting_user_input', 'awaiting_confirmation'].includes(task.status)) {
      throw createEasyFillError('TASK_STATE_MISMATCH', '当前任务状态不能保存审核内容', false)
    }

    for (const input of review.decisions) {
      const field = task.decisions.find((decision) => decision.fieldId === input.fieldId)
      if (!field) throw createEasyFillError('TASK_FIELD_NOT_FOUND', '未找到要审核的字段', false)

      if (input.action === 'select_candidate') {
        const candidate = field.candidates[input.candidateIndex ?? -1]
        if (!candidate) throw createEasyFillError('TASK_CANDIDATE_NOT_FOUND', '候选值不存在', false)
        field.finalValue = candidate.value
        field.selectedCandidateIndex = input.candidateIndex
      } else if (input.action === 'manual_input') {
        field.finalValue = input.value ?? ''
        field.userModified = true
      } else if (input.action === 'keep_empty') {
        field.finalValue = undefined
        field.userModified = true
      } else {
        field.finalValue = field.finalValue ?? field.candidates[0]?.value
      }

      field.requiresReview = false
      this.appendActivity(
        task,
        'review_saved',
        `已保存“${field.label}”的人工处理结果`,
        field.fieldId
      )
    }

    // 逐字段保存草稿；只有所有风险都已明确处理后，状态才进入集中审核。
    const hasPendingReview = task.decisions.some((decision) => decision.requiresReview)
    task.status = hasPendingReview ? 'awaiting_user_input' : 'awaiting_confirmation'
    task.progress = hasPendingReview ? 68 : 82
    task.updatedAt = MOCK_TIME
    return clone(task)
  }

  confirmTask(taskId: string): FillTaskState {
    this.assertSession()
    const task = this.findTask(taskId)
    if (task.status !== 'awaiting_confirmation') {
      throw createEasyFillError('TASK_STATE_MISMATCH', '任务尚未进入最终审核状态', false)
    }
    const blockedField = task.decisions.find(
      (decision) =>
        (decision.required && !decision.finalValue?.trim()) ||
        (decision.status === 'Conflict' && !decision.finalValue?.trim())
    )

    if (blockedField) {
      throw createEasyFillError(
        'TASK_REVIEW_BLOCKED',
        `“${blockedField.label}”尚未完成，处理关键风险后才能生成结果`,
        false
      )
    }

    // Mock 在确认时同步生成报告；真实实现可保持同一 DTO 并异步经过写入与校验阶段。
    const total = task.decisions.length
    const missing = task.decisions.filter((decision) => !decision.finalValue?.trim()).length
    const evidenced = task.decisions.filter(
      (decision) =>
        decision.finalValue?.trim() &&
        decision.candidates.some((candidate) => candidate.evidence.length)
    ).length
    const validationIssues =
      this.scenario === 'validation_failure' ? this.createValidationIssues() : []

    task.status = 'completed'
    task.progress = 100
    task.steps = task.steps.map((step) => ({ ...step, status: 'completed' }))
    task.validationIssues = validationIssues
    const artifactVersion = (task.artifacts?.length ?? 0) + 1
    const versionSuffix = artifactVersion === 1 ? '' : `_v${artifactVersion}`
    task.outputFileName = task.originalFileName.replace(/\.xlsx$/i, `_已填写${versionSuffix}.xlsx`)
    task.artifacts = [
      ...(task.artifacts ?? []),
      {
        artifactId: `${task.taskId}-artifact-${artifactVersion}`,
        version: artifactVersion,
        fileName: task.outputFileName,
        createdAt: MOCK_TIME
      }
    ]
    task.report = {
      taskId: task.taskId,
      recognized: total,
      confirmed: task.decisions.filter((decision) => decision.status === 'Confirmed').length,
      userConfirmed: task.decisions.filter(
        (decision) => decision.userModified || decision.status === 'Conflict'
      ).length,
      inferred: task.decisions.filter(
        (decision) => decision.status === 'Inferred' && decision.finalValue?.trim()
      ).length,
      missing,
      risks: task.decisions.filter((decision) => ['Conflict', 'Missing'].includes(decision.status))
        .length,
      completionRate: total === 0 ? 100 : Number((((total - missing) / total) * 100).toFixed(1)),
      evidenceCoverageRate: total === 0 ? 100 : Number(((evidenced / total) * 100).toFixed(1)),
      fields: clone(task.decisions),
      issues: validationIssues
    }
    task.updatedAt = MOCK_TIME
    this.appendActivity(task, 'result_generated', `已生成结果文件 v${artifactVersion}`)
    return clone(task)
  }

  reopenTaskReview(taskId: string): FillTaskState {
    this.assertSession()
    const task = this.findTask(taskId)
    if (task.status !== 'completed') {
      throw createEasyFillError('TASK_STATE_MISMATCH', '只有已完成任务可以返回审核', false)
    }
    task.status = 'awaiting_confirmation'
    task.progress = 82
    this.appendActivity(task, 'review_reopened', '已返回审核，下一次生成会保留为新版本')
    return clone(task)
  }

  writebackTask(taskId: string, fieldIds: string[]): FillTaskState {
    this.assertSession()
    const task = this.findTask(taskId)
    if (task.status !== 'completed') {
      throw createEasyFillError('TASK_STATE_MISMATCH', '任务完成后才能回写知识库', false)
    }
    const writableIds = new Set(
      task.decisions.filter((field) => field.finalValue?.trim()).map((field) => field.fieldId)
    )
    if (fieldIds.some((fieldId) => !writableIds.has(fieldId))) {
      throw createEasyFillError('TASK_FIELD_NOT_WRITABLE', '回写列表包含无效或空值字段', false)
    }
    task.writebackFieldIds = [...new Set(fieldIds)]
    this.appendActivity(task, 'writeback', `已回写 ${task.writebackFieldIds.length} 项确认信息`)
    return clone(task)
  }

  exportTask(taskId: string): string {
    this.assertSession()
    const task = this.findTask(taskId)
    if (this.scenario === 'export_failure') {
      throw createEasyFillError('EXPORT_FILE_BUSY', '目标文件正在被占用，请关闭 Excel 后重试', true)
    }
    if (task.status !== 'completed' || !task.outputFileName) {
      throw createEasyFillError('TASK_NOT_EXPORTABLE', '任务尚未完成，暂时无法导出', false)
    }
    this.appendActivity(task, 'exported', `已导出 ${task.outputFileName}`)
    return `/mock/exports/${task.outputFileName}`
  }

  getDiagnostics(): SystemDiagnostics {
    this.assertSession()
    return {
      databaseSizeBytes: 8_912_896,
      indexStatus: this.scenario === 'local_startup_failure' ? 'failed' : 'ready',
      indexedFileCount: this.files.filter((file) => file.parseStatus === 'parsed').length,
      schemaVersion: 'client-schema-v1',
      checkedAt: MOCK_TIME
    }
  }

  exportDiagnostics(): string {
    this.assertSession()
    return '/mock/diagnostics/easyfill-diagnostics-20260818.zip'
  }

  getSettings(): AppSettings {
    this.assertSession()
    return clone(this.settings)
  }

  updateSettings(input: AppSettings): void {
    this.assertSession()
    this.settings = clone(input)
  }

  getProviderStatus(): ProviderDescriptor {
    const provider = clone(mockProvider)
    if (this.scenario === 'ai_timeout') provider.health = 'degraded'
    return provider
  }

  private assertSession(): Session {
    if (this.scenario === 'token_expired') {
      this.session = null
      throw createEasyFillError('AUTH_TOKEN_EXPIRED', '登录状态已过期，请重新登录', false)
    }
    if (!this.session) throw createEasyFillError('AUTH_REQUIRED', '请先登录后继续操作', false)
    return this.session
  }

  private findTask(taskId: string): FillTaskState {
    const task = this.tasks.find((item) => item.taskId === taskId)
    if (!task) throw createEasyFillError('TASK_NOT_FOUND', '未找到指定任务', false)
    return task
  }

  private startTaskProgression(taskId: string): void {
    this.taskProgressStartedAt.set(taskId, Date.now())
    this.taskProgressApplied.set(taskId, 0)
  }

  // 使用 Main 时钟计算应完成的阶段数，同一时间点重复读取不会重复推进任务。
  private syncTaskProgress(task: FillTaskState): void {
    const startedAt = this.taskProgressStartedAt.get(task.taskId)
    if (startedAt === undefined || !['analyzing', 'retrieving'].includes(task.status)) return
    const expectedCount = Math.floor((Date.now() - startedAt) / 1_200)
    let appliedCount = this.taskProgressApplied.get(task.taskId) ?? 0
    while (appliedCount < expectedCount && ['analyzing', 'retrieving'].includes(task.status)) {
      this.advanceTask(task)
      appliedCount += 1
    }
    this.taskProgressApplied.set(task.taskId, appliedCount)
    if (!['analyzing', 'retrieving'].includes(task.status)) {
      this.taskProgressStartedAt.delete(task.taskId)
      this.taskProgressApplied.delete(task.taskId)
    }
  }

  private syncAllTaskProgress(): void {
    for (const task of this.tasks) this.syncTaskProgress(task)
  }

  private appendActivity(
    task: FillTaskState,
    action: NonNullable<FillTaskState['activities']>[number]['action'],
    summary: string,
    fieldId?: string
  ): void {
    task.activities = [
      ...(task.activities ?? []),
      {
        activityId: `${task.taskId}-activity-${(task.activities?.length ?? 0) + 1}`,
        action,
        summary,
        fieldId,
        createdAt: MOCK_TIME
      }
    ]
  }

  private createValidationIssues(): NonNullable<FillTaskState['validationIssues']> {
    return [
      {
        fieldId: 'field-emergency-contact',
        type: 'required',
        severity: 'error',
        message: '紧急联系人为必填字段'
      },
      {
        fieldId: 'field-phone',
        type: 'format',
        severity: 'error',
        message: '联系电话格式不符合手机号规则'
      },
      {
        fieldId: 'field-project-summary',
        type: 'length',
        severity: 'warning',
        message: '项目简介超过 300 字限制'
      },
      {
        type: 'logic',
        severity: 'warning',
        message: '项目开始时间不能晚于结束时间'
      }
    ]
  }

  private advanceTask(task: FillTaskState): void {
    if (!['analyzing', 'retrieving'].includes(task.status)) return

    const runningIndex = task.steps.findIndex((step) => step.status === 'running')
    if (runningIndex < 0) return

    // 进度推进完全发生在 Adapter 内，Renderer 轮询只读取权威任务快照。
    task.steps[runningIndex].status = 'completed'
    const nextStep = task.steps.slice(runningIndex + 1).find((step) => step.status === 'pending')
    if (nextStep) {
      nextStep.status = 'running'
      task.status = ['facts', 'search', 'evidence'].includes(nextStep.id)
        ? 'retrieving'
        : 'analyzing'
      const completedCount = task.steps.filter((step) => step.status === 'completed').length
      task.progress = Math.min(60, 8 + completedCount * 9)
    } else {
      const reviewFixture = mockTasks.find((item) => item.taskId === 'task-review')
      task.status = 'awaiting_user_input'
      task.progress = 68
      task.steps.push({ id: 'review', label: '等待人工处理', status: 'running' })
      task.formSchema = reviewFixture?.formSchema
        ? {
            ...clone(reviewFixture.formSchema),
            taskId: task.taskId,
            workbookName: task.originalFileName
          }
        : undefined
      task.decisions = clone(reviewFixture?.decisions ?? [])
    }
    task.updatedAt = MOCK_TIME
  }
}
