import { createHash } from 'node:crypto'
import type {
  AnalysisStep,
  FieldDecision,
  FillTaskState,
  TaskFile,
  TaskStatus,
  TaskType
} from '@shared/contracts/task'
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
//
// 生成任务（taskType='generate'）扩展【阶段 4 步骤 4】：
// - 专用四步序列（适配 → 容量 → 生成 → 产物登记）与确定性 Markdown 产物夹具；
// - 生成场景不产出 formSchema/decisions（负向约束，由引擎不提供任何生成侧
//   表单/决策构造函数保证）；
// - 输入指纹升级为 file_set_hash + 提示词指纹组合，文件集合或提示词任一变化
//   均派生新 Analysis Version（applyFileCollectionChanged / applyPromptChanged）。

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
 * （对齐 mock 的 stepsAt；审核阶段请改用 stepsForReviewPhase）。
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
 * 抽出共用是为了让填表六步与生成四步共享同一推进语义，避免两份实现漂移。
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

// ===== 生成任务（generate）专用步骤序列与产物夹具 =====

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

/**
 * 生成 Markdown 产物的确定性长度上限：夹具体量远小于产物正文读取上限（1MB），
 * 既约束异常超长输入（如绕过契约直接调用引擎）不会产出巨型产物，
 * 也让"输出为空或超长"的最小校验有一条确定性的合格线。
 */
export const GENERATION_MARKDOWN_MAX_LENGTH = 20_000

/** 生成产物的确定性文件名（artifact_type='markdown'，以 .md 结尾）。 */
export function generationArtifactFileName(version: number): string {
  return `生成结果-v${version}.md`
}

/**
 * 构建生成任务的 Markdown 产物夹具（确定性：同输入必同输出）。
 *
 * 内容如实回显三要素——来源文件名列表、任务提示词、分析版本号——并显式标注
 * Mock 语义（不伪造真实模型输出）。确定性保证：
 * - 不掺随机数、不读时钟，重复调用逐字符一致；
 * - 来源清单按文件名排序，调用方数组顺序不影响产物；
 * - 超长输入（提示词或来源名超出上限）确定性截断到 GENERATION_MARKDOWN_MAX_LENGTH。
 * 生成场景不产出 formSchema/decisions——本函数是纯文本产物，引擎也不提供任何
 * 生成侧表单/决策构造能力（阶段 4 负向约束）。
 */
export function buildGenerationMarkdown(
  sources: readonly TaskFile[],
  prompt: string,
  version: number
): string {
  // 来源清单按文件名排序后编号展示：顺序无关性是确定性契约的一部分。
  const fileNames = sources
    .map((file) => file.fileName)
    .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
  const trimmedPrompt = prompt.trim()
  const promptEcho = trimmedPrompt === '' ? '（本次执行未携带任务提示词）' : trimmedPrompt
  const lines: string[] = [
    '# 易填通生成结果',
    '',
    '> 本文档由 Mock Provider 确定性生成，用于演示生成任务链路，不代表真实模型输出。',
    '',
    `- 分析版本：v${version}`,
    `- 来源材料：${fileNames.length} 份`,
    '',
    '## 任务提示词',
    '',
    promptEcho,
    '',
    '## 来源材料清单',
    ''
  ]
  if (fileNames.length === 0) {
    lines.push('（无来源材料）')
  } else {
    fileNames.forEach((fileName, index) => lines.push(`${index + 1}. ${fileName}`))
  }
  lines.push(
    '',
    '## 生成内容',
    '',
    '### 摘要',
    '',
    `依据任务提示词与 ${fileNames.length} 份来源材料（分析版本 v${version}），`,
    '以下为 Mock 演示口径的结构化生成结果。',
    '',
    '### 材料要点',
    ''
  )
  if (fileNames.length === 0) {
    lines.push('- 本次执行未纳入任何来源材料。')
  } else {
    fileNames.forEach((fileName) =>
      lines.push(`- ${fileName}：已纳入本次生成上下文（Mock 演示要点，非真实解析结论）。`)
    )
  }
  lines.push(
    '',
    '### 结论',
    '',
    '本结果为确定性 Mock 夹具：来源文件集合、任务提示词与分析版本完全一致时，产出逐字符一致；',
    '修改任一输入并重新执行将产生新的分析版本，旧版本产物保持可查。',
    ''
  )
  const markdown = lines.join('\n')
  // 确定性截断（按 UTF-16 码元）：仅在绕过契约的超长输入下触达，正常输入体量远低于上限。
  return markdown.length > GENERATION_MARKDOWN_MAX_LENGTH
    ? markdown.slice(0, GENERATION_MARKDOWN_MAX_LENGTH)
    : markdown
}

// ===== 字段草稿确定性夹具（风险字段 AI 草稿批次·步骤 4）=====

/**
 * 草稿流式分段的段长（UTF-16 码元口径）：与 backend/src/agent/providers/mock.py
 * 的 FIELD_DRAFT_CHUNK_SIZE 同值同义——段拼接与终值逐字符一致（诚实性：增量
 * 即草稿原文，不加工）。
 */
export const FIELD_DRAFT_CHUNK_SIZE = 12

/** 草稿构建输入：Form Schema 字段的最小消费形状（formSchema 缺失时按缺省事实构建）。 */
export interface FieldDraftFieldFacts {
  id: string
  label: string
  maxLength?: number
}

/**
 * 构建字段草稿的确定性演示文本（风险字段 AI 草稿批次）。
 *
 * 口径与 backend/src/agent/providers/mock.py 的 build_field_draft_text 逐字符
 * 对齐：草稿文本必须含字段标签与来源份数、明示"Mock 演示草稿"性质（不冒充真实
 * 模型归纳），并尊重字段长度约束——maxLength 有效时确定性截断到上限内（截断后
 * 非空由兜底字面量保证）。同输入必同输出：不读时钟、不掺随机数。
 */
export function buildFieldDraft(
  sources: readonly TaskFile[],
  field: FieldDraftFieldFacts | undefined
): string {
  const label = field?.label ?? field?.id ?? '目标字段'
  const text = `依据${sources.length}份来源材料整理的「${label}」草稿（Mock 演示草稿，非真实模型归纳，请人工核对修改后保存）。`
  const maxLength = field?.maxLength
  const truncated =
    typeof maxLength === 'number' && maxLength > 0 && text.length > maxLength
      ? text.slice(0, maxLength)
      : text
  return truncated || '草稿'
}

/**
 * 把草稿文本按段长切块（跳过空块），供 mock 草稿泵逐 delta 输出：
 * 切块拼接结果与原文逐字符一致（与 backend mock 的 range 切法同口径）。
 */
export function chunkFieldDraftText(text: string, size = FIELD_DRAFT_CHUNK_SIZE): string[] {
  const chunkSize = size > 0 ? size : FIELD_DRAFT_CHUNK_SIZE
  const chunks: string[] = []
  for (let start = 0; start < text.length; start += chunkSize) {
    chunks.push(text.slice(start, start + chunkSize))
  }
  return chunks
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
  // 服务器原码【用户实测反馈 2026-09-06】：分析/生成真实链路的校验违规码直传后，
  // 重启读回的 retryable 还原必须覆盖（旧表只有 Mock 本地码 PROVIDER_OUTPUT_INVALID）
  'PROVIDER_INVALID_OUTPUT',
  'GENERATION_OUTPUT_INVALID',
  // 错误码收敛【阶段 7 步骤 6】：mock write_failure 场景旧自造码已退役，重启读回的
  // retryable 还原改按 spec §4.13 的 EXCEL_WRITE_FAILED 覆盖（场景语义不变）。
  'EXCEL_WRITE_FAILED',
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
    taskType: facts.taskType,
    status: facts.status,
    analysisVersion: 1,
    providerBinding: defaultProviderBinding(),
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

/**
 * 生成任务失败注入【阶段 4 步骤 4】：触发机制与 analysisFailureForScenario 完全
 * 一致（全局场景命中 或 任一来源文件名包含对应标记，校验顺序同样为
 * provider_rejected → ai_timeout → invalid_output），仅错误映射不同：
 * - 生成链路中与 Provider 交互的唯一步骤是"执行生成"，三类失败都定位 generate-output；
 * - 模拟结构化异常在生成场景不是结构化解析失败，而是最小校验失败——产物为空或
 *   超过 GENERATION_MARKDOWN_MAX_LENGTH，错误码 GENERATION_OUTPUT_INVALID
 *   沿用既有 SCREAMING_SNAKE 命名风格，retryable=true 允许同一输入集重试。
 */
export function generationFailureForScenario(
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
      stepId: 'generate-output'
    }
  }
  if (scenario === 'ai_timeout' || markerHit(AI_TIMEOUT_FILE_MARKER)) {
    return {
      error: createEasyFillError('PROVIDER_TIMEOUT', 'AI 服务响应超时，请重试同一输入集', true),
      stepId: 'generate-output'
    }
  }
  if (scenario === 'invalid_output' || markerHit(INVALID_OUTPUT_FILE_MARKER)) {
    return {
      error: createEasyFillError('GENERATION_OUTPUT_INVALID', '生成结果为空或超过长度上限', true),
      stepId: 'generate-output'
    }
  }
  return null
}

// ===== 分析产物夹具：FormSchema 与字段决策 =====

// 五个固定表单字段的语义键；fieldId 按版本全新生成（form_field.id 是全局主键，
// 跨版本复用同 id 会被 PK 拒绝——这是聚合仓储的已知约束）。validation_failure
// 场景额外追加开始/结束日期两个字段键（时间倒挂对的真实校验检出形态）。
type FieldKey =
  'name' | 'school' | 'phone' | 'emergency-contact' | 'project-summary' | 'start-date' | 'end-date'

function fieldIdFor(key: FieldKey, version: number): string {
  return `field-v${version}-${key}`
}

/**
 * 生成目标工作簿结构快照（Mock 夹具形状，字段 id 按版本全新）。
 * workbookName 使用任务当前目标表文件名，如实反映"结构来自哪张表"。
 * validation_failure 场景【阶段 8 步骤 3 归一】追加一对 dataType=date 的
 * 开始/结束日期字段——供真实校验器的 logic 规则（时间倒挂）有可检出的输入面；
 * 其余场景保持五字段夹具不变（场景外零行为漂移）。
 */
export function buildFormSchema(
  taskId: string,
  workbookName: string,
  version: number,
  scenario: MockScenario = 'success'
): NonNullable<FillTaskState['formSchema']> {
  const fields: NonNullable<FillTaskState['formSchema']>['fields'] = [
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
  ]
  if (scenario === 'validation_failure') {
    fields.push(
      {
        id: fieldIdFor('start-date', version),
        label: '开始日期',
        sheet: '申请表',
        targetRange: 'C6',
        dataType: 'date',
        required: false,
        generative: false
      },
      {
        id: fieldIdFor('end-date', version),
        label: '结束日期',
        sheet: '申请表',
        targetRange: 'C7',
        dataType: 'date',
        required: false,
        generative: false
      }
    )
  }
  return { taskId, workbookName, fields, unrecognizedRegions: [] }
}

/**
 * 生成字段决策夹具（Confirmed / Conflict / Missing / Inferred 四类状态全覆盖）。
 *
 * 来源映射：真实任务的 sourceId 由服务层在复制来源时分配（source-1、source-2 …），
 * 夹具固定需要两个"语义来源位"——第 1 份来源承担 profile 位、第 2 份（缺省回退
 * 第 1 份）承担 resume 位；SourceReference 携带真实 sourceId 与文件名，
 * location/excerpt 为演示字面值（本阶段不读取文件内容，如实标注为 Mock）。
 *
 * validation_failure 场景【阶段 8 步骤 3 校验双轨归一】：决策数据改为真实校验器
 * （fill-validator）可检出的形态——联系电话两个候选均注入非法电话值（无论用户
 * 选哪个候选都稳定命中 format 启发式 warning）、项目简介注入超长终值（length
 * error）、追加一对开始/结束日期倒挂决策（logic warning）。夹具文案注入函数
 * validationIssuesFor 已删除：issues 一律由真实校验器在 confirm 时产出。
 */
export function buildDecisions(
  sources: readonly TaskFile[],
  version: number,
  scenario: MockScenario = 'success'
): FieldDecision[] {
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
  const injectValidationFailure = scenario === 'validation_failure'
  const decisions: FieldDecision[] = [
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
      candidates: injectValidationFailure
        ? [
            // 两个候选均为"命中电话标签启发式但不符合保守电话格式"的形态：
            // 模拟模型从简历里提取到自然语言而非号码的真实错误样本，用户无论
            // 选择哪个候选，format 启发式都会稳定产出 warning。
            { value: '联系方式见个人简历', sources: [resumeSource], confidence: 0.92 },
            { value: '电话详见附件材料', sources: [profileSource], confidence: 0.88 }
          ]
        : [
            { value: '13800000000', sources: [resumeSource], confidence: 0.92 },
            { value: '13900000000', sources: [profileSource], confidence: 0.88 }
          ],
      alternatives: injectValidationFailure
        ? [
            { value: '联系方式见个人简历', sources: [resumeSource] },
            { value: '电话详见附件材料', sources: [profileSource] }
          ]
        : [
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
          value: injectValidationFailure
            ? // 超长终值：超过 Form Schema 声明的 maxLength=300（码点计数），
              // 真实校验器 length 规则（error）稳定命中。
              '项目职责与成果说明段落。'.repeat(34)
            : '负责易填通智能填表项目的需求分析与前端实现。',
          sources: [resumeSource],
          confidence: 0.74
        }
      ],
      proposedValue: injectValidationFailure
        ? '项目职责与成果说明段落。'.repeat(34)
        : '负责易填通智能填表项目的需求分析与前端实现。',
      sources: [resumeSource],
      reason: '根据项目经历中的职责描述进行摘要',
      finalValue: injectValidationFailure
        ? '项目职责与成果说明段落。'.repeat(34)
        : '负责易填通智能填表项目的需求分析与前端实现。',
      selectedCandidateIndex: 0,
      userModified: false,
      requiresReview: true,
      inferenceReason: '根据项目经历中的职责描述进行摘要'
    }
  ]
  if (injectValidationFailure) {
    // 时间倒挂对：开始日期晚于结束日期（labels 与 dataType=date 均满足
    // pairDateRangeFields 配对口径），真实校验器 logic 规则（warning）稳定命中。
    decisions.push(
      {
        fieldId: fieldIdFor('start-date', version),
        label: '开始日期',
        required: false,
        status: 'Confirmed',
        candidates: [{ value: '2027-09-01', sources: [resumeSource], confidence: 0.9 }],
        proposedValue: '2027-09-01',
        sources: [resumeSource],
        finalValue: '2027-09-01',
        selectedCandidateIndex: 0,
        userModified: false,
        requiresReview: false
      },
      {
        fieldId: fieldIdFor('end-date', version),
        label: '结束日期',
        required: false,
        status: 'Confirmed',
        candidates: [{ value: '2026-09-01', sources: [resumeSource], confidence: 0.9 }],
        proposedValue: '2026-09-01',
        sources: [resumeSource],
        finalValue: '2026-09-01',
        selectedCandidateIndex: 0,
        userModified: false,
        requiresReview: false
      }
    )
  }
  return decisions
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
 * 清空结果域与决策，步骤条按任务类型重置（生成四步 / 填表六步）。
 * 历史产物行与活动由仓储保留，loadAggregate 依据"活动版本上的输出产物"
 * 判定结果域是否出现——引擎只负责推进语义，不负责持久化。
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
 * 文件集合变化推进（对齐 mock 的 markFileCollectionChanged）：
 * 版本 +1、回到 draft、清空结果域与决策（历史产物行与活动由仓储保留，
 * loadAggregate 依据"活动版本上的输出产物"判定结果域是否出现）。
 * form_fill 任务的步骤重置与既有六步序列逐项一致（完全兼容）；
 * generate 任务重置到生成四步。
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
