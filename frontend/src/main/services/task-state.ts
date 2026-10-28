import { createHash } from 'node:crypto'
import type {
  AnalysisStep,
  FieldDecision,
  FillTaskState,
  TaskFile,
  TaskStatus,
  TaskType
} from '@shared/contracts/task'
import type { EasyFillError } from '@shared/errors'

// Main 任务状态纯计算：步骤、输入指纹、审核状态及版本重置只消费显式事实。
// 本模块不读文件、数据库或网络，也不持有 Provider 默认值；真实绑定由调用方冻结。

/** 五个固定分析步骤（全部 pending）；容量复核步骤已按产品决策移除（2026-09）。 */
export function initialAnalysisSteps(): AnalysisStep[] {
  return [
    { id: 'prepare-files', label: '准备任务文件', status: 'pending' },
    { id: 'submit-batch', label: '整批提交文件', status: 'pending' },
    { id: 'direct-analysis', label: '执行直接模型分析', status: 'pending' },
    { id: 'validate-output', label: '校验结构化输出', status: 'pending' },
    { id: 'human-review', label: '等待人工处理', status: 'pending' }
  ]
}

/**
 * 推进到指定步骤：目标步骤取入参状态，之前全部 completed，之后全部 pending
 * 审核阶段请改用 stepsForReviewPhase。
 */
export function stepsAt(
  stepId: string,
  currentStatus: 'running' | 'completed' | 'failed'
): AnalysisStep[] {
  return advanceStepsTo(initialAnalysisSteps(), stepId, currentStatus)
}

/** 生成步骤序列上的同构推进：语义与 stepsAt 完全一致，仅步骤表不同。 */
export function generationStepsAt(
  stepId: string,
  currentStatus: 'running' | 'completed' | 'failed'
): AnalysisStep[] {
  return advanceStepsTo(initialGenerationSteps(), stepId, currentStatus)
}

/**
 * 步骤表推进的共用实现：目标步骤取入参状态，之前全部 completed，之后全部 pending。
 * 填表五步与生成三步共享同一推进语义，避免两份实现漂移。
 */
function advanceStepsTo(
  steps: readonly AnalysisStep[],
  stepId: string,
  currentStatus: 'running' | 'completed' | 'failed'
): AnalysisStep[] {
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

/** 分析完成后的审核阶段：除 human-review 为 running 外全部 completed。 */
export function stepsForReviewPhase(): AnalysisStep[] {
  return initialAnalysisSteps().map((step) => ({
    ...step,
    status: step.id === 'human-review' ? ('running' as const) : ('completed' as const)
  }))
}

/** 全部步骤 completed（确认生成结果时使用）。 */
export function completedAnalysisSteps(): AnalysisStep[] {
  return initialAnalysisSteps().map((step) => ({ ...step, status: 'completed' as const }))
}

// ===== 生成任务专用步骤序列 =====

/**
 * 生成任务三步序列（全部 pending）：适配 → 生成 → 产物登记（容量复核步骤已
 * 按产品决策移除，2026-09）。id/label/status 结构与填表步骤同构。
 */
export function initialGenerationSteps(): AnalysisStep[] {
  return [
    { id: 'adapt-inputs', label: '适配来源材料', status: 'pending' },
    { id: 'generate-output', label: '执行内容生成', status: 'pending' },
    { id: 'register-artifacts', label: '登记生成产物', status: 'pending' }
  ]
}

/** 生成任务全部步骤 completed（产物登记完成、任务收尾时使用）。 */
export function completedGenerationSteps(): AnalysisStep[] {
  return initialGenerationSteps().map((step) => ({ ...step, status: 'completed' as const }))
}

/**
 * 按任务类型取初始步骤序列：生成任务三步、填表任务五步。
 * fill_task.taskType 落库前后共用的唯一分叉点，保证 draft 派生态与
 * 输入变化重置（applyFileCollectionChanged / applyPromptChanged）的步骤口径一致。
 */
export function initialStepsForTaskType(taskType: TaskType): AnalysisStep[] {
  return taskType === 'generate' ? initialGenerationSteps() : initialAnalysisSteps()
}

/** 生成产物的确定性文件名（artifact_type='markdown'，以 .md 结尾）。 */
export function generationArtifactFileName(version: number): string {
  return `生成结果-v${version}.md`
}

// ===== 错误 retryable 语义表 =====

/**
 * fill_task/task_file 只持久化错误 code 与 message，读回的 retryable 固定 false；
 * 服务层在返回状态前用本表按 code 还原既有 retryable 语义，
 * 保证"失败/取消任务可重试"的界面门禁在重启后行为不变。
 */
const RETRYABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  'TASK_FILE_READ_FAILED',
  'TASK_CANCELLED',
  'PROVIDER_TIMEOUT',
  'PROVIDER_CONTEXT_REJECTED',
  'PROVIDER_OUTPUT_INVALID',
  // 服务端的结构化输出错误原码直传，重启后同样必须恢复其可重试语义。
  'PROVIDER_INVALID_OUTPUT',
  'GENERATION_OUTPUT_INVALID',
  // 写入失败复用规格既有码；重启后仍允许用户在解除文件占用等问题后重试。
  'EXCEL_WRITE_FAILED',
  'EXPORT_FILE_BUSY'
])

/** 按错误码还原既有 retryable 语义；清单外错误一律不可重试（安全默认）。 */
export function retryableForErrorCode(code: string): boolean {
  return RETRYABLE_ERROR_CODES.has(code)
}

// ===== 文件集合摘要 =====

/**
 * 计算文件集合稳定摘要（analysis_version.file_set_hash）：
 * 目标表在前，来源按 sourceId 排序，逐行 `${role}:${contentHash}` join 后取 SHA-256。
 * 同一文件集合（无论复制顺序）必然得到同一摘要，供版本行身份比对复用。
 */
export function computeFileSetHash(files: readonly TaskFile[]): string {
  const target = files.filter((file) => file.role === 'target_workbook')
  const sources = files
    .filter((file) => file.role === 'source')
    .sort((a, b) => (a.sourceId ?? '').localeCompare(b.sourceId ?? ''))
  const canonical = [...target, ...sources]
    .map((file) => `${file.role}:${file.contentHash}`)
    .join('\n')
  return createHash('sha256').update(canonical).digest('hex')
}

/**
 * 计算任务提示词指纹（SHA-256 hex，复用 createHash 用法）。
 * 归一规则：null/undefined/空串与纯空白统一视为"无提示词"，先 trim 再哈希——
 * 既保证"未填写"与"清空"在同一任务内指纹一致，也容忍调用方未先过契约 trim。
 */
export function computePromptHash(prompt: string | null | undefined): string {
  return createHash('sha256')
    .update((prompt ?? '').trim())
    .digest('hex')
}

// ===== draft 派生态 =====

/** 派生 draft 态所需的 fill_task 行事实（字段名与 TaskRecord 读回形状对齐）。 */
export interface DraftTaskFacts {
  id: string
  ownerLocalId: string
  name: string
  taskType: TaskType
  status: TaskStatus
  errorCode: string | null
  errorMessage: string | null
  createdAt: string
  updatedAt: string
}

/**
 * 由任务行、文件行和调用方显式冻结的 Provider 绑定派生初始草稿。
 * Provider 事实必须先由服务层获取；本函数不查询当前模型，也不补造历史版本绑定。
 * 派生状态保持 analysisVersion 1、progress 0、初始步骤和空决策/结果域；已有版本
 * 聚合应从仓储读回，不用本函数覆盖。
 */
export function deriveDraftTaskState(
  facts: DraftTaskFacts,
  files: readonly TaskFile[],
  providerBinding: FillTaskState['providerBinding']
): FillTaskState {
  const targetFile = files.find((file) => file.role === 'target_workbook')
  const sourceFiles = files.filter((file) => file.role === 'source')
  const state: FillTaskState = {
    taskId: facts.id,
    userId: facts.ownerLocalId,
    name: facts.name,
    taskType: facts.taskType,
    status: facts.status,
    analysisVersion: 1,
    providerBinding: { ...providerBinding },
    // 生成任务无目标表：originalFileName 仅填表任务有意义（契约已放宽为可选），
    // 填表任务 draft 态保持既有占位文案，行为不变。
    ...(facts.taskType === 'form_fill'
      ? { originalFileName: targetFile ? targetFile.fileName : '尚未选择目标工作簿' }
      : {}),
    progress: 0,
    steps: initialStepsForTaskType(facts.taskType),
    decisions: [],
    validationIssues: [],
    createdAt: facts.createdAt,
    updatedAt: facts.updatedAt
  }
  if (targetFile) state.targetFile = targetFile
  if (sourceFiles.length > 0) state.sourceFiles = sourceFiles
  // 行上残留错误（理论上 draft 无版本行时不应有）同样按 code 还原 retryable。
  if (facts.errorCode !== null) {
    state.error = {
      code: facts.errorCode,
      message: facts.errorMessage ?? '',
      retryable: retryableForErrorCode(facts.errorCode)
    }
  }
  return state
}

/** 分析失败事实：错误由调用方映射，stepId 仅用于步骤条定位。 */
export interface AnalysisFailure {
  error: EasyFillError
  stepId: string
}

/** 分析完成后的待审状态：任一决策 requiresReview 则等待人工处理。 */
export function reviewStatusFor(decisions: readonly FieldDecision[]): TaskStatus {
  return decisions.some((decision) => decision.requiresReview)
    ? 'awaiting_user_input'
    : 'awaiting_confirmation'
}

// ===== 状态推进片段 =====

/**
 * 输入变化（文件集合或提示词）共用的版本重置片段：版本 +1、回到 draft、
 * 清空结果域与决策，步骤条按任务类型重置（生成三步 / 填表五步）。
 * 历史产物行与活动由仓储保留，loadAggregate 依据"活动版本上的输出产物"
 * 判定结果域是否出现——本模块只负责推进语义，不负责持久化。
 */
function applyInputChanged(state: FillTaskState, now: string): FillTaskState {
  const next: FillTaskState = {
    ...state,
    analysisVersion: (state.analysisVersion ?? 0) + 1,
    status: 'draft',
    progress: 0,
    steps: initialStepsForTaskType(state.taskType),
    decisions: [],
    validationIssues: [],
    updatedAt: now
  }
  delete next.formSchema
  delete next.report
  delete next.outputFileRef
  delete next.reportRef
  delete next.outputFileName
  delete next.error
  return next
}

/**
 * 文件集合变化推进：
 * 版本 +1、回到 draft、清空结果域与决策（历史产物行与活动由仓储保留，
 * loadAggregate 依据"活动版本上的输出产物"判定结果域是否出现）。
 * form_fill 重置到填表五步，generate 重置到生成三步。
 */
export function applyFileCollectionChanged(state: FillTaskState, now: string): FillTaskState {
  return applyInputChanged(state, now)
}

/**
 * 提示词变化推进【阶段 4 步骤 4】：与文件集合变化同一"新 Analysis Version"语义
 * （版本 +1、回到 draft、清空结果域与决策、旧产物保留）。调用方先把新提示词合入
 * state（`applyPromptChanged({ ...state, prompt }, now)`），再由本函数完成版本推进。
 * fill_task 既有 form_fill 行为不受影响：不带提示词的填表任务不会走到本函数的
 * 调用点（服务层仅在提示词实际变化时调用）。
 */
export function applyPromptChanged(state: FillTaskState, now: string): FillTaskState {
  return applyInputChanged(state, now)
}

/** 分析失败推进：保留调用方错误事实，步骤条定位到失败步骤。 */
export function applyAnalysisFailure(
  state: FillTaskState,
  failure: AnalysisFailure,
  now: string
): FillTaskState {
  return {
    ...state,
    status: 'failed',
    error: failure.error,
    decisions: [],
    steps: stepsAt(failure.stepId, 'failed'),
    updatedAt: now
  }
}
