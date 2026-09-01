import type { LoginInput, RegisterInput, Session } from '@shared/contracts/auth'
import type {
  LibraryConflict,
  LibraryEntry,
  LibraryQuery,
  LibraryUpdateInput
} from '@shared/contracts/library'
import type { ProviderDescriptor } from '@shared/contracts/provider'
import type { AppSettings } from '@shared/contracts/settings'
import type { StartupCheckResult } from '@shared/contracts/startup'
import type { SystemDiagnostics } from '@shared/contracts/system'
import type {
  AnalysisStep,
  ContextBudget,
  CreateTaskDraftInput,
  FillTaskState,
  ReviewInput,
  TaskFile
} from '@shared/contracts/task'
import {
  LIBRARY_TAG_MAX_COUNT,
  LIBRARY_TAG_MAX_LENGTH,
  libraryTagSchema
} from '@shared/contracts/library'
import { createEasyFillError, type EasyFillError } from '@shared/errors'
import {
  MOCK_TIME,
  createMockAnalysisSteps,
  createMockBudget,
  createMockFormSchema,
  createMockLibraryUploadFiles,
  createMockSourceFiles,
  createMockTargetFile,
  mockDirectDecisions,
  mockLibraryEntries,
  mockProvider,
  mockSession,
  mockSettings,
  mockTasks
} from './mock-fixtures'

export type MockScenario =
  | 'success'
  | 'token_expired'
  | 'auth_service_unavailable'
  | 'ai_timeout'
  | 'validation_failure'
  | 'export_failure'
  | 'local_startup_failure'
  | 'file_read_failed'
  | 'context_exceeded'
  | 'provider_rejected'
  | 'invalid_output'
  | 'write_failure'

const mockScenarios = new Set<MockScenario>([
  'success',
  'token_expired',
  'auth_service_unavailable',
  'ai_timeout',
  'validation_failure',
  'export_failure',
  'local_startup_failure',
  'file_read_failed',
  'context_exceeded',
  'provider_rejected',
  'invalid_output',
  'write_failure'
])

export function parseMockScenario(value: string | undefined): MockScenario {
  return value && mockScenarios.has(value as MockScenario) ? (value as MockScenario) : 'success'
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

function taskError(code: string, message: string, retryable: boolean): EasyFillError {
  return createEasyFillError(code, message, retryable)
}

export class MockEasyFillService {
  private session: Session | null = null
  private tasks = clone(mockTasks)
  private settings = clone(mockSettings)
  private taskCounter = 1
  // 冻结失败夹具代表“首次读取已经失败”；场景中新任务则在第一次 prepare 时记入集合。
  private fileReadFailuresConsumed = new Set<string>(['task-file-read-failed'])
  // 资料库（仅元数据）独立于任务状态维护；条目 ID 单调递增，删除不回收编号。
  private libraryEntries = clone(mockLibraryEntries)
  private libraryEntrySeq = mockLibraryEntries.length
  private libraryUploadCount = 0

  constructor(private readonly scenario: MockScenario = 'success') {}

  checkStartup(): StartupCheckResult {
    const localFailed = this.scenario === 'local_startup_failure'
    const remoteDegraded = ['ai_timeout', 'provider_rejected'].includes(this.scenario)
    return {
      services: [
        {
          id: 'app-data',
          label: '应用数据目录',
          status: localFailed ? 'failed' : 'ready',
          message: localFailed ? '无法访问应用数据目录，请检查系统权限' : 'Mock 数据目录已准备'
        },
        {
          id: 'local-service',
          label: '任务文件服务',
          status: localFailed ? 'failed' : 'ready',
          message: localFailed ? '任务服务初始化失败' : '任务附件与状态服务可用'
        },
        {
          // Shared 枚举仍保留旧 ID；展示文案已改为本阶段实际客户端能力。
          id: 'search-index',
          label: '客户端能力',
          status: localFailed ? 'failed' : 'ready',
          message: localFailed ? '客户端能力检查未通过' : '容量检查与结构化校验可用'
        },
        {
          id: 'remote-provider',
          label: 'Flask / AI 服务',
          status: remoteDegraded ? 'degraded' : 'ready',
          message: remoteDegraded ? 'Mock Provider 暂不可用' : 'Mock Provider 连接正常'
        }
      ],
      canContinue: !localFailed,
      checkedAt: MOCK_TIME
    }
  }

  register(input: RegisterInput): Session {
    this.session = {
      ...clone(mockSession),
      user: { ...clone(mockSession.user), account: input.account, displayName: input.displayName }
    }
    return clone(this.session)
  }

  login(input: LoginInput): Session {
    if (this.scenario === 'auth_service_unavailable') {
      throw taskError('AUTH_SERVICE_UNAVAILABLE', '登录服务暂时不可用，请检查连接后重试', true)
    }
    if (input.account === 'invalid@easyfill.local') {
      throw taskError('AUTH_INVALID_CREDENTIALS', '账号或密码错误', false)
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
    this.assertSessionScenario()
    return this.session ? clone(this.session) : null
  }

  clearSession(): void {
    this.session = null
  }

  createTaskDraft(input: CreateTaskDraftInput): FillTaskState {
    const session = this.assertSession()
    const taskId = `task-direct-${this.taskCounter++}`
    const task: FillTaskState = {
      taskId,
      userId: session.user.id,
      name: input.name,
      status: 'draft',
      analysisVersion: 1,
      providerBinding: {
        providerId: mockProvider.providerId,
        modelId: mockProvider.modelId,
        adapterVersion: mockProvider.adapterVersion,
        capabilityVersion: mockProvider.capabilityVersion
      },
      originalFileName: '尚未选择目标工作簿',
      progress: 0,
      steps: createMockAnalysisSteps(),
      decisions: [],
      validationIssues: [],
      createdAt: MOCK_TIME,
      updatedAt: MOCK_TIME
    }
    this.tasks = [task, ...this.tasks]
    return clone(task)
  }

  listTasks(): FillTaskState[] {
    this.assertSession()
    return clone(this.tasks)
  }

  getTask(taskId: string): FillTaskState {
    this.assertSession()
    return clone(this.findTask(taskId))
  }

  setTargetFile(taskId: string): TaskFile {
    this.assertSession()
    const task = this.findTask(taskId)
    this.assertFileCollectionEditable(task)
    const nextFile = createMockTargetFile(taskId)
    if (task.targetFile?.contentHash !== nextFile.contentHash) {
      task.targetFile = nextFile
      task.originalFileName = nextFile.fileName
      this.markFileCollectionChanged(task)
    }
    return clone(task.targetFile ?? nextFile)
  }

  addSourceFiles(taskId: string): TaskFile[] {
    this.assertSession()
    const task = this.findTask(taskId)
    this.assertFileCollectionEditable(task)
    const current = task.sourceFiles ?? []
    const hashes = new Set(current.map((file) => file.contentHash))
    const additions = createMockSourceFiles(taskId).filter((file) => !hashes.has(file.contentHash))
    if (additions.length > 0) {
      task.sourceFiles = [...current, ...additions]
      this.markFileCollectionChanged(task)
    }
    // 重复选择返回复用后的唯一集合，容量计算不会二次累计。
    return clone(task.sourceFiles ?? [])
  }

  removeTaskFile(taskId: string, taskFileId: string): void {
    this.assertSession()
    const task = this.findTask(taskId)
    this.assertFileCollectionEditable(task)
    if (task.targetFile?.id === taskFileId) {
      task.targetFile = undefined
      task.originalFileName = '尚未选择目标工作簿'
      this.markFileCollectionChanged(task)
      return
    }
    const before = task.sourceFiles?.length ?? 0
    task.sourceFiles = (task.sourceFiles ?? []).filter((file) => file.id !== taskFileId)
    if ((task.sourceFiles?.length ?? 0) === before) {
      throw taskError('TASK_FILE_NOT_FOUND', '未找到要移除的任务文件', false)
    }
    this.markFileCollectionChanged(task)
  }

  prepareTaskFiles(taskId: string): FillTaskState {
    this.assertSession()
    const task = this.findTask(taskId)
    if (!task.targetFile || (task.sourceFiles?.length ?? 0) === 0) {
      throw taskError('TASK_FILES_INCOMPLETE', '请选择一个目标工作簿和至少一个来源文件', false)
    }
    if (!['draft', 'failed', 'cancelled', 'preparing_files'].includes(task.status)) {
      throw taskError('TASK_STATE_MISMATCH', '当前任务状态不能准备文件', false)
    }

    task.status = 'preparing_files'
    task.progress = 12
    task.error = undefined
    task.decisions = []
    task.targetFile = { ...task.targetFile, status: 'ready', error: undefined }
    task.sourceFiles = (task.sourceFiles ?? []).map((file) => ({
      ...file,
      status: 'ready',
      error: undefined
    }))

    const shouldFailFileRead =
      (task.taskId === 'task-file-read-failed' || this.scenario === 'file_read_failed') &&
      !this.fileReadFailuresConsumed.has(task.taskId)
    if (shouldFailFileRead) {
      this.fileReadFailuresConsumed.add(task.taskId)
      const failedIndex = Math.max(0, task.sourceFiles.length - 1)
      task.sourceFiles[failedIndex] = {
        ...task.sourceFiles[failedIndex],
        status: 'failed',
        error: taskError('TASK_FILE_READ_FAILED', '无法读取来源文件，请移除后重试', true)
      }
      task.status = 'failed'
      task.progress = 18
      task.steps = this.stepsAt('prepare-files', 'failed')
      task.contextBudget = createMockBudget('unknown', 0)
      task.error = taskError('TASK_FILE_READ_FAILED', '至少一个来源文件读取失败', true)
      task.updatedAt = MOCK_TIME
      return clone(task)
    }

    task.status = 'checking_context'
    task.progress = 28
    task.steps = this.stepsAt('check-capacity', 'running')
    task.updatedAt = MOCK_TIME
    return clone(task)
  }

  checkTaskCapacity(taskId: string): ContextBudget {
    this.assertSession()
    const task = this.findTask(taskId)
    if (task.status !== 'checking_context') {
      throw taskError('TASK_STATE_MISMATCH', '只有等待容量复核的任务可以检查容量', false)
    }
    this.assertFilesReady(task)
    const exceedsByScenario =
      task.taskId === 'task-context-exceeded' || this.scenario === 'context_exceeded'
    // 超限场景在移除一个来源后确定性恢复，模拟用户缩减不可拆分输入集合后的重新估算。
    const exceeded = exceedsByScenario && (task.sourceFiles?.length ?? 0) >= 2
    task.contextBudget = exceeded ? createMockBudget('exceeded', 36_000) : createMockBudget()
    task.progress = exceeded ? 32 : 42
    task.steps = this.stepsAt('check-capacity', 'completed')
    task.updatedAt = MOCK_TIME
    return clone(task.contextBudget)
  }

  analyzeTask(taskId: string): FillTaskState {
    this.assertSession()
    const task = this.findTask(taskId)
    if (task.status !== 'checking_context') {
      throw taskError('TASK_STATE_MISMATCH', '只有完成容量检查的任务可以开始分析', false)
    }
    this.assertFilesReady(task)
    if (task.contextBudget?.status !== 'fits') {
      task.decisions = []
      throw taskError('TASK_CONTEXT_NOT_READY', '上下文容量未通过，不能开始分析', false)
    }

    task.status = 'analyzing'
    task.progress = 56
    task.steps = this.stepsAt('direct-analysis', 'running')
    task.error = undefined
    task.decisions = []

    if (task.taskId === 'task-auth-expired') {
      const error = taskError('AUTH_TOKEN_EXPIRED', '登录状态已过期，请重新登录', false)
      this.failAnalysis(task, error, 'direct-analysis')
      this.session = null
      throw error
    }
    if (task.taskId === 'task-provider-rejected' || this.scenario === 'provider_rejected') {
      const error = taskError(
        'PROVIDER_CONTEXT_REJECTED',
        'Provider 实际拒绝了完整文件集合，请重新检查容量',
        true
      )
      this.failAnalysis(task, error, 'submit-batch')
      throw error
    }
    if (task.taskId === 'task-ai-timeout' || this.scenario === 'ai_timeout') {
      const error = taskError('PROVIDER_TIMEOUT', 'AI 服务响应超时，请重试同一输入集', true)
      this.failAnalysis(task, error, 'direct-analysis')
      throw error
    }
    if (this.scenario === 'invalid_output') {
      const error = taskError('PROVIDER_OUTPUT_INVALID', 'Provider 返回的结构化结果不合法', true)
      this.failAnalysis(task, error, 'validate-output')
      throw error
    }

    task.formSchema = createMockFormSchema(task.taskId, task.originalFileName)
    task.decisions = clone(mockDirectDecisions)
    task.status = task.decisions.some((decision) => decision.requiresReview)
      ? 'awaiting_user_input'
      : 'awaiting_confirmation'
    task.progress = 82
    task.steps = createMockAnalysisSteps().map((step) => ({
      ...step,
      status: step.id === 'human-review' ? 'running' : 'completed'
    }))
    task.updatedAt = MOCK_TIME
    return clone(task)
  }

  cancelTask(taskId: string): FillTaskState {
    this.assertSession()
    const task = this.findTask(taskId)
    if (!['preparing_files', 'checking_context', 'analyzing'].includes(task.status)) {
      throw taskError('TASK_NOT_CANCELLABLE', '当前任务状态不能取消', false)
    }
    task.status = 'cancelled'
    task.error = taskError('TASK_CANCELLED', '任务已由用户取消', true)
    task.decisions = []
    task.updatedAt = MOCK_TIME
    return clone(task)
  }

  retryTask(taskId: string): FillTaskState {
    this.assertSession()
    const task = this.findTask(taskId)
    if (!['failed', 'cancelled'].includes(task.status) || (task.error && !task.error.retryable)) {
      throw taskError('TASK_NOT_RETRYABLE', '当前任务没有可重试的失败阶段', false)
    }
    const version = task.analysisVersion
    const targetId = task.targetFile?.id
    const sourceIds = (task.sourceFiles ?? []).map((file) => file.id)
    const hasFailedFile = [task.targetFile, ...(task.sourceFiles ?? [])].some(
      (file) => file?.status === 'failed'
    )
    if (hasFailedFile) {
      if (task.targetFile)
        task.targetFile = { ...task.targetFile, status: 'pending', error: undefined }
      task.sourceFiles = (task.sourceFiles ?? []).map((file) => ({
        ...file,
        status: 'pending',
        error: undefined
      }))
      task.status = 'draft'
      task.contextBudget = undefined
      task.progress = 0
    } else {
      task.status = 'checking_context'
      task.progress = 42
    }
    task.steps = createMockAnalysisSteps()
    task.decisions = []
    task.error = undefined
    task.updatedAt = MOCK_TIME

    // 防御式自检：retry 绝不能偷偷替换输入集合或 analysisVersion。
    if (
      task.analysisVersion !== version ||
      task.targetFile?.id !== targetId ||
      (task.sourceFiles ?? []).some((file, index) => file.id !== sourceIds[index])
    ) {
      throw taskError('TASK_RETRY_INVARIANT_BROKEN', '重试输入集合发生意外变化', false)
    }
    return clone(task)
  }

  submitReview(taskId: string, review: ReviewInput): FillTaskState {
    this.assertSession()
    const task = this.findTask(taskId)
    if (!['awaiting_user_input', 'awaiting_confirmation'].includes(task.status)) {
      throw taskError('TASK_STATE_MISMATCH', '当前任务状态不能保存审核内容', false)
    }
    for (const input of review.decisions) {
      const field = task.decisions.find((decision) => decision.fieldId === input.fieldId)
      if (!field) throw taskError('TASK_FIELD_NOT_FOUND', '未找到要审核的字段', false)
      if (input.action === 'select_candidate') {
        const candidate = field.candidates[input.candidateIndex ?? -1]
        if (!candidate) throw taskError('TASK_CANDIDATE_NOT_FOUND', '候选值不存在', false)
        field.finalValue = candidate.value
        field.selectedCandidateIndex = input.candidateIndex
        field.selectedAlternativeIndex = input.candidateIndex
      } else if (input.action === 'manual_input') {
        field.finalValue = input.value ?? ''
        field.userModified = true
      } else if (input.action === 'keep_empty') {
        field.finalValue = undefined
        field.userModified = true
      } else {
        field.finalValue = field.finalValue ?? field.proposedValue ?? field.candidates[0]?.value
      }
      field.requiresReview = false
      this.appendActivity(
        task,
        'review_saved',
        `已保存“${field.label}”的人工处理结果`,
        field.fieldId
      )
    }
    task.status = task.decisions.some((decision) => decision.requiresReview)
      ? 'awaiting_user_input'
      : 'awaiting_confirmation'
    task.progress = task.status === 'awaiting_confirmation' ? 88 : 82
    task.updatedAt = MOCK_TIME
    return clone(task)
  }

  confirmTask(taskId: string): FillTaskState {
    this.assertSession()
    const task = this.findTask(taskId)
    if (task.status !== 'awaiting_confirmation') {
      throw taskError('TASK_STATE_MISMATCH', '任务尚未进入最终审核状态', false)
    }
    const blocked = task.decisions.find(
      (decision) =>
        (decision.required && !decision.finalValue?.trim()) ||
        (decision.status === 'Conflict' && !decision.finalValue?.trim())
    )
    if (blocked) {
      throw taskError('TASK_REVIEW_BLOCKED', `“${blocked.label}”尚未完成，不能生成结果`, false)
    }
    if (this.scenario === 'write_failure') {
      const error = taskError('TASK_WRITE_FAILED', 'Mock 写入失败，原始目标文件未被修改', true)
      task.status = 'failed'
      task.error = error
      throw error
    }

    const validationIssues =
      this.scenario === 'validation_failure' ? this.createValidationIssues() : []
    const artifactVersion = (task.artifacts?.length ?? 0) + 1
    const versionSuffix = artifactVersion === 1 ? '' : `_v${artifactVersion}`
    const outputFileName = task.originalFileName.replace(/\.xlsx$/i, `_已填写${versionSuffix}.xlsx`)
    const artifactId = `${task.taskId}-artifact-${artifactVersion}`
    task.status = 'completed'
    task.progress = 100
    task.steps = task.steps.map((step) => ({ ...step, status: 'completed' }))
    task.outputFileName = outputFileName
    task.outputFileRef = `artifact://${artifactId}`
    task.reportRef = `report://${task.taskId}-v${artifactVersion}`
    task.artifacts = [
      ...(task.artifacts ?? []),
      { artifactId, version: artifactVersion, fileName: outputFileName, createdAt: MOCK_TIME }
    ]
    task.validationIssues = validationIssues
    task.report = this.createReport(task, validationIssues)
    task.error = undefined
    task.updatedAt = MOCK_TIME
    this.appendActivity(task, 'result_generated', `已生成结果文件 v${artifactVersion}`)
    return clone(task)
  }

  reopenTaskReview(taskId: string): FillTaskState {
    this.assertSession()
    const task = this.findTask(taskId)
    if (task.status !== 'completed') {
      throw taskError('TASK_STATE_MISMATCH', '只有已完成任务可以返回审核', false)
    }
    task.status = 'awaiting_confirmation'
    task.progress = 88
    this.appendActivity(task, 'review_reopened', '已返回审核，下一次生成将保留为新版本')
    return clone(task)
  }

  exportTask(taskId: string, artifactId: string): string {
    this.assertSession()
    const task = this.findTask(taskId)
    if (task.status !== 'completed' || !task.artifacts?.length) {
      throw taskError('TASK_NOT_EXPORTABLE', '任务尚未完成，暂时无法导出', false)
    }
    // 只允许导出当前任务已登记的产物，防止跨任务或伪造产物 ID。
    const artifact = task.artifacts.find((item) => item.artifactId === artifactId)
    if (!artifact) throw taskError('TASK_ARTIFACT_NOT_FOUND', '产物不存在或不属于当前任务', false)
    // 场景注入必须晚于状态与归属校验：先证明任务与产物 ID 合法，再模拟导出占用失败，
    // 保证错误码语义与场景正交，非法产物不会被“文件被占用”掩盖。
    if (this.scenario === 'export_failure') {
      throw taskError('EXPORT_FILE_BUSY', '目标文件正在被占用，请关闭 Excel 后重试', true)
    }
    this.appendActivity(task, 'exported', `已导出 ${artifact.fileName}`)
    return `mock-export://${artifact.artifactId}`
  }

  deleteTask(taskId: string): void {
    this.assertSession()
    const before = this.tasks.length
    // 本阶段只删除内存快照，绝不访问或删除用户目录。
    this.tasks = this.tasks.filter((task) => task.taskId !== taskId)
    if (this.tasks.length === before) throw taskError('TASK_NOT_FOUND', '未找到要删除的任务', false)
  }

  // ---------- 资料库（仅元数据）：阶段 1.5 不弹对话框、不读文件、不接任务分析 ----------

  addLibraryFiles(): LibraryConflict {
    this.assertSession()
    // Mock 上传固定来自夹具（每次调用批次号递增），全程不接触文件系统；
    // contentHash 是夹具字面值，仅用于重复提示演示。
    this.libraryUploadCount += 1
    const added: LibraryEntry[] = []
    const duplicates: LibraryEntry[] = []
    for (const upload of createMockLibraryUploadFiles(this.libraryUploadCount)) {
      // 相同 contentHash 视为重复内容：如实进入 duplicates 提示，不静默去重也不重复写入状态。
      const existing = this.libraryEntries.find((entry) => entry.contentHash === upload.contentHash)
      if (existing) {
        duplicates.push(clone(existing))
        continue
      }
      this.libraryEntrySeq += 1
      const entry: LibraryEntry = {
        entryId: `library-entry-${this.libraryEntrySeq}`,
        name: upload.name,
        fileName: upload.fileName,
        extension: upload.extension,
        mimeType: upload.mimeType,
        sizeBytes: upload.sizeBytes,
        contentHash: upload.contentHash,
        tags: [],
        createdAt: MOCK_TIME,
        updatedAt: MOCK_TIME
      }
      // 新条目置顶展示，与任务列表"最新在前"保持一致。
      this.libraryEntries = [entry, ...this.libraryEntries]
      added.push(entry)
    }
    return { added: clone(added), duplicates: clone(duplicates) }
  }

  listLibraryEntries(query?: LibraryQuery): LibraryEntry[] {
    this.assertSession()
    // tag 为精确匹配，keyword 只对名称做包含匹配；空查询返回全量。
    const keyword = query?.keyword?.trim().toLowerCase()
    return clone(
      this.libraryEntries.filter((entry) => {
        const tagMatched = !query?.tag || entry.tags.includes(query.tag)
        const nameMatched = !keyword || entry.name.toLowerCase().includes(keyword)
        return tagMatched && nameMatched
      })
    )
  }

  getLibraryEntry(entryId: string): LibraryEntry {
    this.assertSession()
    return clone(this.findLibraryEntry(entryId))
  }

  updateLibraryEntry(input: LibraryUpdateInput): LibraryEntry {
    this.assertSession()
    const entry = this.findLibraryEntry(input.entryId)
    // 标签先整体校验再写入：任一非法标签都拒绝本次更新，不产生部分写入。
    this.assertLibraryTagsValid(input.tags)
    if (input.name !== undefined) entry.name = input.name
    if (input.description !== undefined) entry.description = input.description
    if (input.tags !== undefined) entry.tags = [...input.tags]
    entry.updatedAt = MOCK_TIME
    return clone(entry)
  }

  removeLibraryEntry(entryId: string): void {
    this.assertSession()
    // 直接成功并清理内存状态；条目不存在时按幂等成功处理（真实副本清理属阶段 2）。
    this.libraryEntries = this.libraryEntries.filter((entry) => entry.entryId !== entryId)
  }

  getDiagnostics(): SystemDiagnostics {
    this.assertSession()
    return {
      databaseSizeBytes: 0,
      indexStatus: this.scenario === 'local_startup_failure' ? 'failed' : 'ready',
      indexedFileCount: 0,
      schemaVersion: 'direct-mock-v1',
      checkedAt: MOCK_TIME
    }
  }

  exportDiagnostics(): string {
    this.assertSession()
    return 'mock-export://easyfill-diagnostics'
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
    if (['ai_timeout', 'provider_rejected'].includes(this.scenario)) provider.health = 'degraded'
    if (this.scenario === 'token_expired') provider.authStatus = 'expired'
    return provider
  }

  private assertSessionScenario(): void {
    if (this.scenario === 'token_expired') {
      this.session = null
      throw taskError('AUTH_TOKEN_EXPIRED', '登录状态已过期，请重新登录', false)
    }
  }

  private assertSession(): Session {
    this.assertSessionScenario()
    if (!this.session) throw taskError('AUTH_REQUIRED', '请先登录后继续操作', false)
    return this.session
  }

  private findTask(taskId: string): FillTaskState {
    const task = this.tasks.find((item) => item.taskId === taskId)
    if (!task) throw taskError('TASK_NOT_FOUND', '未找到指定任务', false)
    return task
  }

  private findLibraryEntry(entryId: string): LibraryEntry {
    const entry = this.libraryEntries.find((item) => item.entryId === entryId)
    if (!entry) throw taskError('LIBRARY_ENTRY_NOT_FOUND', '未找到指定资料条目', false)
    return entry
  }

  // 直接调用 Service（绕过 IPC Zod 边界）时的纵深防御：标签集合必须整体合法。
  private assertLibraryTagsValid(tags: string[] | undefined): void {
    if (!tags) return
    if (tags.length > LIBRARY_TAG_MAX_COUNT) {
      throw taskError('LIBRARY_TAG_INVALID', `标签最多 ${LIBRARY_TAG_MAX_COUNT} 个`, false)
    }
    for (const tag of tags) {
      if (!libraryTagSchema.safeParse(tag).success) {
        throw taskError(
          'LIBRARY_TAG_INVALID',
          `标签“${tag}”不合法：不能为空、含空格或超过 ${LIBRARY_TAG_MAX_LENGTH} 个字符`,
          false
        )
      }
    }
  }

  private assertFileCollectionEditable(task: FillTaskState): void {
    if (!['draft', 'failed', 'cancelled', 'checking_context'].includes(task.status)) {
      throw taskError('TASK_FILES_LOCKED', '分析期间不能修改任务文件集合', false)
    }
  }

  private markFileCollectionChanged(task: FillTaskState): void {
    task.analysisVersion = (task.analysisVersion ?? 0) + 1
    task.status = 'draft'
    task.progress = 0
    task.steps = createMockAnalysisSteps()
    task.contextBudget = undefined
    task.formSchema = undefined
    task.decisions = []
    task.validationIssues = []
    task.report = undefined
    task.outputFileRef = undefined
    task.reportRef = undefined
    task.error = undefined
    task.updatedAt = MOCK_TIME
  }

  private assertFilesReady(task: FillTaskState): void {
    const files = [task.targetFile, ...(task.sourceFiles ?? [])]
    if (
      !task.targetFile ||
      (task.sourceFiles?.length ?? 0) === 0 ||
      files.some((file) => file?.status !== 'ready')
    ) {
      task.decisions = []
      throw taskError('TASK_FILES_NOT_READY', '全部任务文件必须读取成功后才能继续', false)
    }
  }

  private stepsAt(
    stepId: string,
    currentStatus: 'running' | 'completed' | 'failed'
  ): AnalysisStep[] {
    const steps = createMockAnalysisSteps()
    const currentIndex = steps.findIndex((step) => step.id === stepId)
    return steps.map((step, index) => ({
      ...step,
      status:
        index < currentIndex
          ? ('completed' as const)
          : index === currentIndex
            ? currentStatus
            : ('pending' as const)
    }))
  }

  private failAnalysis(task: FillTaskState, error: EasyFillError, stepId: string): void {
    task.status = 'failed'
    task.error = error
    task.decisions = []
    task.steps = this.stepsAt(stepId, 'failed')
    task.updatedAt = MOCK_TIME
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
      { fieldId: 'field-phone', type: 'format', severity: 'error', message: '联系电话格式不正确' },
      { type: 'logic', severity: 'warning', message: '请复核跨字段逻辑关系' }
    ]
  }

  private createReport(
    task: FillTaskState,
    issues: NonNullable<FillTaskState['validationIssues']>
  ): NonNullable<FillTaskState['report']> {
    const total = task.decisions.length
    const missing = task.decisions.filter((decision) => !decision.finalValue?.trim()).length
    // 来源覆盖率只统计 SourceReference：直接来源、所选候选或冲突备选均计入。
    const sourced = task.decisions.filter(
      (decision) =>
        (decision.sources?.length ?? 0) > 0 ||
        (decision.candidates.some((candidate) => candidate.sources.length > 0) &&
          decision.finalValue?.trim()) ||
        (decision.status === 'Conflict' &&
          decision.selectedAlternativeIndex !== undefined &&
          (decision.alternatives?.[decision.selectedAlternativeIndex]?.sources.length ?? 0) > 0)
    ).length
    return {
      taskId: task.taskId,
      recognized: total,
      confirmed: task.decisions.filter((decision) => decision.status === 'Confirmed').length,
      userConfirmed: task.decisions.filter((decision) => decision.userModified).length,
      inferred: task.decisions.filter((decision) => decision.status === 'Inferred').length,
      missing,
      risks: task.decisions.filter((decision) => ['Conflict', 'Missing'].includes(decision.status))
        .length,
      completionRate: total === 0 ? 100 : Number((((total - missing) / total) * 100).toFixed(1)),
      sourceCoverageRate: total === 0 ? 100 : Number(((sourced / total) * 100).toFixed(1)),
      fields: clone(task.decisions),
      issues
    }
  }
}
