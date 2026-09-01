import { createHash } from 'node:crypto'
import type {
  AnalysisStep,
  ContextBudget,
  FieldDecision,
  FillTaskState,
  TaskFile,
  TaskStatus
} from '@shared/contracts/task'
import type { ValidationIssue } from '@shared/contracts/report'
import { createEasyFillError, type EasyFillError } from '@shared/errors'
import { mockProvider } from '../mocks/mock-fixtures'

// 分析推进 Mock 引擎（阶段 4 接真实 Provider 前的唯一"分析"实现）。
//
// 进程边界与纯度约定：本模块是纯函数集合——入参（场景 + 当前任务事实 + 注入时钟），
// 出参（下一状态片段与结果数据）；不持有任务状态、不读写数据库、不弹对话框、
// 不触碰文件系统。所有持久化与用户交互由 easyfill-service 编排。
//
// 场景注入只作用于分析推进：文件复制、Hash、仓储写入不接受场景短路（阶段 2 计划红线）。
// EASYFILL_MOCK_SCENARIO 环境变量语义自退役前的内存 Mock 服务原样迁移，
// 由 Main 进程读取后经构造参数传入，Renderer 无法伪造场景。

// ===== 场景定义（与退役前的内存 Mock 服务完全一致）=====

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

/** 未知或缺失的环境取值安全回退 success（与 mock 时代语义一致）。 */
export function parseMockScenario(value: string | undefined): MockScenario {
  return value && mockScenarios.has(value as MockScenario) ? (value as MockScenario) : 'success'
}

// ===== 通用夹具：默认绑定、步骤与产物文件名 =====

/** draft 派生态与新版本行共用的默认 Provider 绑定（来源：mockProvider 夹具）。 */
export function defaultProviderBinding(): FillTaskState['providerBinding'] {
  return {
    providerId: mockProvider.providerId,
    modelId: mockProvider.modelId,
    adapterVersion: mockProvider.adapterVersion,
    capabilityVersion: mockProvider.capabilityVersion
  }
}

/** 六个固定分析步骤（全部 pending），对齐 mock 的 createMockAnalysisSteps。 */
export function initialAnalysisSteps(): AnalysisStep[] {
  return [
    { id: 'prepare-files', label: '准备任务文件', status: 'pending' },
    { id: 'check-capacity', label: '复核上下文容量', status: 'pending' },
    { id: 'submit-batch', label: '整批提交文件', status: 'pending' },
    { id: 'direct-analysis', label: '执行直接模型分析', status: 'pending' },
    { id: 'validate-output', label: '校验结构化输出', status: 'pending' },
    { id: 'human-review', label: '等待人工处理', status: 'pending' }
  ]
}

/**
 * 推进到指定步骤：目标步骤取入参状态，之前全部 completed，之后全部 pending
 * （对齐 mock 的 stepsAt；审核阶段请改用 stepsForReviewPhase）。
 */
export function stepsAt(
  stepId: string,
  currentStatus: 'running' | 'completed' | 'failed'
): AnalysisStep[] {
  const steps = initialAnalysisSteps()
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

/** 分析完成后的审核阶段：除 human-review 为 running 外全部 completed（对齐 mock）。 */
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

// ===== 错误 retryable 语义表 =====

/**
 * fill_task/task_file 只持久化错误 code 与 message，读回的 retryable 固定 false；
 * 服务层在返回状态前用本表按 code 还原 mock 时代的 retryable 语义，
 * 保证"失败/取消任务可重试"的界面门禁在重启后行为不变。
 */
const RETRYABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  'TASK_FILE_READ_FAILED',
  'TASK_CANCELLED',
  'PROVIDER_TIMEOUT',
  'PROVIDER_CONTEXT_REJECTED',
  'PROVIDER_OUTPUT_INVALID',
  'TASK_WRITE_FAILED',
  'EXPORT_FILE_BUSY'
])

/** 按错误码还原 mock 语义的 retryable；清单外错误一律不可重试（安全默认）。 */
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

// ===== draft 派生态 =====

/** 派生 draft 态所需的 fill_task 行事实（字段名与 TaskRecord 读回形状对齐）。 */
export interface DraftTaskFacts {
  id: string
  ownerLocalId: string
  name: string
  status: TaskStatus
  errorCode: string | null
  errorMessage: string | null
  createdAt: string
  updatedAt: string
}

/**
 * 由行数据 + 文件行 + 引擎默认值派生 draft 态 FillTaskState。
 *
 * 使用场景：createTaskDraft 只落 fill_task 行（无版本行），providerBinding 只能取
 * 引擎默认；对齐 mock 的 draft 形状——analysisVersion 1、progress 0、steps 初始、
 * 无任何文件决策与结果域。已保存过聚合的任务不走本函数（loadAggregate 直接重组）。
 */
export function deriveDraftTaskState(
  facts: DraftTaskFacts,
  files: readonly TaskFile[]
): FillTaskState {
  const targetFile = files.find((file) => file.role === 'target_workbook')
  const sourceFiles = files.filter((file) => file.role === 'source')
  const state: FillTaskState = {
    taskId: facts.id,
    userId: facts.ownerLocalId,
    name: facts.name,
    status: facts.status,
    analysisVersion: 1,
    providerBinding: defaultProviderBinding(),
    originalFileName: targetFile ? targetFile.fileName : '尚未选择目标工作簿',
    progress: 0,
    steps: initialAnalysisSteps(),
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

// ===== 容量计算（含 context_exceeded 注入）=====

/** 容量复核结果：budget 供落库与返回，progress/steps 供任务状态推进。 */
export interface CapacityOutcome {
  budget: ContextBudget
  progress: number
  steps: AnalysisStep[]
}

/**
 * Mock 容量计算：estimatedInput 与 mock 时代取同一组字面值（fits=11 000、
 * exceeded=36 000），文件真实内容在阶段 3 前不读取，因此不按文件推导。
 *
 * 超限注入语义与 mock 等价：scenario=context_exceeded 且来源数 ≥ 2 时判超限，
 * 移除一个来源后确定性恢复 fits（模拟用户缩减不可拆分输入集合后的重新估算）。
 */
export function computeCapacityOutcome(
  scenario: MockScenario,
  sourceCount: number,
  now: string
): CapacityOutcome {
  const exceeded = scenario === 'context_exceeded' && sourceCount >= 2
  const budget = createMockBudget(exceeded ? 'exceeded' : 'fits', exceeded ? 36_000 : 11_000, now)
  return {
    budget,
    progress: exceeded ? 32 : 42,
    steps: stepsAt('check-capacity', 'completed')
  }
}

/** 未完成容量检查时的占位 budget（文件读取失败路径，对齐 mock 的 unknown 形状）。 */
export function unknownBudget(now: string): ContextBudget {
  return createMockBudget('unknown', 0, now)
}

function createMockBudget(
  status: ContextBudget['status'],
  estimatedInput: number,
  now: string
): ContextBudget {
  const reservedOutput = 4_000
  const safetyMargin = 3_000
  return {
    providerId: mockProvider.providerId,
    modelId: mockProvider.modelId,
    // 契约中 capabilityVersion/maxContext 为可选字段，缺省回落夹具字面值。
    capabilityVersion: mockProvider.capabilityVersion ?? 'direct-context-v1',
    providerLimit: mockProvider.capabilities.maxContext ?? 32_000,
    estimatedInput,
    reservedOutput,
    safetyMargin,
    estimatedTotal: estimatedInput + reservedOutput + safetyMargin,
    status,
    checkedAt: now,
    blockingReasons:
      status === 'fits'
        ? []
        : status === 'exceeded'
          ? ['完整文件集合预计超过 Mock Provider 上下文上限']
          : ['尚未取得可确认的完整文件容量']
  }
}

// ===== 分析失败注入 =====

/** 场景对应的分析失败：error 原样抛给调用方，stepId 用于步骤条定位。 */
export interface AnalysisFailure {
  error: EasyFillError
  stepId: string
}

// 演示与 E2E 用的确定性触发标记：来源文件名包含对应标记时按同名场景错误注入。
// 用途：在 Provider 启动健康（可创建任务）的前提下复现"分析中途失败"路径，
// 替代阶段 1 依赖预置任务 ID 的注入分支；阶段 4 接真实 Provider 后随引擎一并退役。
const AI_TIMEOUT_FILE_MARKER = '模拟AI超时'
const PROVIDER_REJECTED_FILE_MARKER = '模拟Provider拒绝'
const INVALID_OUTPUT_FILE_MARKER = '模拟结构化异常'

/**
 * 分析阶段失败注入（校验顺序与 mock 一致：provider_rejected → ai_timeout →
 * invalid_output）。token_expired/auth 过期由会话层处理，不在本表。
 * 触发条件 = 全局场景命中 或 任一来源文件名包含对应标记。
 */
export function analysisFailureForScenario(
  scenario: MockScenario,
  sourceFileNames: readonly string[] = []
): AnalysisFailure | null {
  const markerHit = (marker: string): boolean =>
    sourceFileNames.some((name) => name.includes(marker))
  if (scenario === 'provider_rejected' || markerHit(PROVIDER_REJECTED_FILE_MARKER)) {
    return {
      error: createEasyFillError(
        'PROVIDER_CONTEXT_REJECTED',
        'Provider 实际拒绝了完整文件集合，请重新检查容量',
        true
      ),
      stepId: 'submit-batch'
    }
  }
  if (scenario === 'ai_timeout' || markerHit(AI_TIMEOUT_FILE_MARKER)) {
    return {
      error: createEasyFillError('PROVIDER_TIMEOUT', 'AI 服务响应超时，请重试同一输入集', true),
      stepId: 'direct-analysis'
    }
  }
  if (scenario === 'invalid_output' || markerHit(INVALID_OUTPUT_FILE_MARKER)) {
    return {
      error: createEasyFillError(
        'PROVIDER_OUTPUT_INVALID',
        'Provider 返回的结构化结果不合法',
        true
      ),
      stepId: 'validate-output'
    }
  }
  return null
}

// ===== 分析产物夹具：FormSchema 与字段决策 =====

// 五个固定表单字段的语义键；fieldId 按版本全新生成（form_field.id 是全局主键，
// 跨版本复用同 id 会被 PK 拒绝——这是聚合仓储的已知约束）。
type FieldKey = 'name' | 'school' | 'phone' | 'emergency-contact' | 'project-summary'

function fieldIdFor(key: FieldKey, version: number): string {
  return `field-v${version}-${key}`
}

/**
 * 生成目标工作簿结构快照（Mock 夹具形状，字段 id 按版本全新）。
 * workbookName 使用任务当前目标表文件名，如实反映"结构来自哪张表"。
 */
export function buildFormSchema(
  taskId: string,
  workbookName: string,
  version: number
): NonNullable<FillTaskState['formSchema']> {
  return {
    taskId,
    workbookName,
    fields: [
      {
        id: fieldIdFor('name', version),
        label: '申请人姓名',
        sheet: '申请表',
        targetRange: 'C4',
        dataType: 'string',
        required: true,
        generative: false
      },
      {
        id: fieldIdFor('school', version),
        label: '所在学院',
        sheet: '申请表',
        targetRange: 'C5',
        dataType: 'string',
        required: true,
        generative: false
      },
      {
        id: fieldIdFor('phone', version),
        label: '联系电话',
        sheet: '申请表',
        targetRange: 'F4',
        dataType: 'string',
        required: true,
        generative: false
      },
      {
        id: fieldIdFor('emergency-contact', version),
        label: '紧急联系人',
        sheet: '申请表',
        targetRange: 'F5',
        dataType: 'string',
        required: true,
        generative: false
      },
      {
        id: fieldIdFor('project-summary', version),
        label: '项目简介',
        sheet: '申请表',
        targetRange: 'B14:F18',
        dataType: 'string',
        required: false,
        maxLength: 300,
        generative: true
      }
    ],
    unrecognizedRegions: []
  }
}

/**
 * 生成字段决策夹具（Confirmed / Conflict / Missing / Inferred 四类状态全覆盖）。
 *
 * 来源映射：真实任务的 sourceId 由服务层在复制来源时分配（source-1、source-2 …），
 * 夹具固定需要两个"语义来源位"——第 1 份来源承担 profile 位、第 2 份（缺省回退
 * 第 1 份）承担 resume 位；SourceReference 携带真实 sourceId 与文件名，
 * location/excerpt 为演示字面值（本阶段不读取文件内容，如实标注为 Mock）。
 */
export function buildDecisions(sources: readonly TaskFile[], version: number): FieldDecision[] {
  const profile = sources[0]
  const resume = sources[1] ?? sources[0]
  const profileSource = {
    sourceId: profile?.sourceId ?? 'source-1',
    fileName: profile?.fileName ?? '个人信息.xlsx',
    location: { sheet: '个人信息', range: 'B4:B8' },
    excerpt: '姓名：张明远；所在学院：计算机与信息工程学院；手机：13900000000'
  }
  const resumeSource = {
    sourceId: resume?.sourceId ?? 'source-1',
    fileName: resume?.fileName ?? '个人简历.docx',
    location: { section: '基本信息' },
    excerpt: '张明远，联系电话：13800000000；参与智能填表工具开发。'
  }
  return [
    {
      fieldId: fieldIdFor('name', version),
      label: '申请人姓名',
      required: true,
      status: 'Confirmed',
      candidates: [{ value: '张明远', sources: [resumeSource], confidence: 0.98 }],
      proposedValue: '张明远',
      sources: [resumeSource],
      finalValue: '张明远',
      selectedCandidateIndex: 0,
      userModified: false,
      requiresReview: false
    },
    {
      fieldId: fieldIdFor('school', version),
      label: '所在学院',
      required: true,
      status: 'Confirmed',
      candidates: [{ value: '计算机与信息工程学院', sources: [profileSource], confidence: 0.96 }],
      proposedValue: '计算机与信息工程学院',
      sources: [profileSource],
      finalValue: '计算机与信息工程学院',
      selectedCandidateIndex: 0,
      userModified: false,
      requiresReview: false
    },
    {
      fieldId: fieldIdFor('phone', version),
      label: '联系电话',
      required: true,
      status: 'Conflict',
      candidates: [
        { value: '13800000000', sources: [resumeSource], confidence: 0.92 },
        { value: '13900000000', sources: [profileSource], confidence: 0.88 }
      ],
      alternatives: [
        { value: '13800000000', sources: [resumeSource] },
        { value: '13900000000', sources: [profileSource] }
      ],
      userModified: false,
      requiresReview: true
    },
    {
      fieldId: fieldIdFor('emergency-contact', version),
      label: '紧急联系人',
      required: true,
      status: 'Missing',
      candidates: [],
      userModified: false,
      requiresReview: true
    },
    {
      fieldId: fieldIdFor('project-summary', version),
      label: '项目简介',
      required: false,
      status: 'Inferred',
      candidates: [
        {
          value: '负责易填通智能填表项目的需求分析与前端实现。',
          sources: [resumeSource],
          confidence: 0.74
        }
      ],
      proposedValue: '负责易填通智能填表项目的需求分析与前端实现。',
      sources: [resumeSource],
      reason: '根据项目经历中的职责描述进行摘要',
      finalValue: '负责易填通智能填表项目的需求分析与前端实现。',
      selectedCandidateIndex: 0,
      userModified: false,
      requiresReview: true,
      inferenceReason: '根据项目经历中的职责描述进行摘要'
    }
  ]
}

/** validation_failure 场景的校验问题夹具（fieldId 与当前版本决策对齐）。 */
export function validationIssuesFor(version: number): ValidationIssue[] {
  return [
    {
      fieldId: fieldIdFor('phone', version),
      type: 'format',
      severity: 'error',
      message: '联系电话格式不正确'
    },
    { type: 'logic', severity: 'warning', message: '请复核跨字段逻辑关系' }
  ]
}

/** 分析完成后的待审状态：任一决策 requiresReview 则等待人工处理。 */
export function reviewStatusFor(decisions: readonly FieldDecision[]): TaskStatus {
  return decisions.some((decision) => decision.requiresReview)
    ? 'awaiting_user_input'
    : 'awaiting_confirmation'
}

// ===== 状态推进片段 =====

/**
 * 文件集合变化推进（对齐 mock 的 markFileCollectionChanged）：
 * 版本 +1、回到 draft、清空结果域与决策（历史产物行与活动由仓储保留，
 * loadAggregate 依据"活动版本上的输出产物"判定结果域是否出现）。
 */
export function applyFileCollectionChanged(state: FillTaskState, now: string): FillTaskState {
  const next: FillTaskState = {
    ...state,
    analysisVersion: (state.analysisVersion ?? 0) + 1,
    status: 'draft',
    progress: 0,
    steps: initialAnalysisSteps(),
    decisions: [],
    validationIssues: [],
    updatedAt: now
  }
  delete next.contextBudget
  delete next.formSchema
  delete next.report
  delete next.outputFileRef
  delete next.reportRef
  delete next.outputFileName
  delete next.error
  return next
}

/** 分析失败推进（对齐 mock 的 failAnalysis）：步骤条定位到失败步骤。 */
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
