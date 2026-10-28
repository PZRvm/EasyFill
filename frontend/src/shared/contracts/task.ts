import { z } from 'zod'
import { easyFillErrorSchema } from '../errors'
import { fieldDraftStreamEventSchema } from './generation-stream'
import { pageQuerySchema } from './pagination'
import { reportSummarySchema, validationIssueSchema } from './report'

export const fieldStatusSchema = z.enum(['Confirmed', 'Inferred', 'Missing', 'Conflict'])
// 任务类型【3.5 追加】：form_fill 填表 / generate 生成；创建后不可更改，
// 决定后续工作流分叉（生成任务无目标表/Form Schema/字段决策）。
export const taskTypeSchema = z.enum(['form_fill', 'generate'])
// 任务提示词长度上限【3.6/3.8 追加】：生成指令/填写口径的自然语言上限，
// 4000 字符覆盖常规说明同时阻断超长文本进入模型上下文与库列。
export const TASK_PROMPT_MAX_LENGTH = 4_000
// 阶段 1 状态机只覆盖直接上下文任务流；新增或调整状态必须同步 task-route 与页面映射。
export const taskStatusSchema = z.enum([
  'draft',
  'preparing_files',
  'analyzing',
  'awaiting_user_input',
  'awaiting_confirmation',
  'filling',
  'validating',
  'completed',
  'failed',
  'cancelled'
])

// 列表筛选值与工具栏选项一一对应；阶段 2 起由 Main 转换为 SQL 状态条件（服务端分页），
// Renderer 不再本地过滤。语义自 views/task-list 上提，步骤 8 统一切换消费方。
export const taskFilterSchema = z.enum(['all', 'active', 'pending', 'completed', 'recoverable'])

// 各筛选值允许的任务状态集合（'all' 无约束、'recoverable' 覆盖失败与取消）。
export const TASK_FILTER_ACTIVE_STATUSES = [
  'preparing_files',
  'analyzing',
  'filling',
  'validating'
] as const satisfies readonly TaskStatus[]
export const TASK_FILTER_PENDING_STATUSES = [
  'draft',
  'awaiting_user_input',
  'awaiting_confirmation'
] as const satisfies readonly TaskStatus[]
export const TASK_FILTER_RECOVERABLE_STATUSES = [
  'failed',
  'cancelled'
] as const satisfies readonly TaskStatus[]
export const TASK_FILTER_COMPLETED_STATUSES = ['completed'] as const satisfies readonly TaskStatus[]

// 筛选值 → 允许的状态集合；返回 null 表示无状态约束（'all'），Main 直接跳过 WHERE 子句。
export function taskStatusesForFilter(filter: TaskFilter): readonly TaskStatus[] | null {
  switch (filter) {
    case 'active':
      return TASK_FILTER_ACTIVE_STATUSES
    case 'pending':
      return TASK_FILTER_PENDING_STATUSES
    case 'recoverable':
      return TASK_FILTER_RECOVERABLE_STATUSES
    case 'completed':
      return TASK_FILTER_COMPLETED_STATUSES
    default:
      return null
  }
}

// tasks.list 入参（步骤 8 服务端分页切换）：filter 可选，page/pageSize 复用分页契约的
// 规则与默认值（省略时等价于第 1 页、每页 20 条）。筛选与分页全部由 Main 执行，
// Renderer 不再本地过滤切片；严格对象，额外字段在 IPC 边界直接拒绝。
export const taskListQuerySchema = pageQuerySchema
  .extend({ filter: taskFilterSchema.optional() })
  .strict()

export const taskFileRoleSchema = z.enum(['target_workbook', 'source'])
export const taskFileStatusSchema = z.enum(['pending', 'reading', 'ready', 'failed'])
export const contentTransportSchema = z.enum(['native_file', 'full_text', 'full_workbook', 'image'])

export const sourceLocationSchema = z
  .object({
    page: z.number().int().positive().optional(),
    sheet: z.string().min(1).optional(),
    range: z.string().min(1).optional(),
    section: z.string().min(1).optional(),
    paragraph: z.number().int().nonnegative().optional(),
    lineStart: z.number().int().positive().optional(),
    lineEnd: z.number().int().positive().optional(),
    bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional()
  })
  .strict()
  .superRefine((location, context) => {
    if (
      location.lineStart !== undefined &&
      location.lineEnd !== undefined &&
      location.lineEnd < location.lineStart
    ) {
      context.addIssue({ code: 'custom', message: '来源结束行不能早于开始行' })
    }
  })

export const sourceReferenceSchema = z
  .object({
    sourceId: z.string().min(1),
    fileName: z.string().min(1),
    location: sourceLocationSchema.optional(),
    excerpt: z.string().trim().min(1).max(500).optional()
  })
  .strict()

// 公开 TaskFile 不包含 localRef 或绝对路径；文件系统引用只允许存在于 Main 内部模型。
// libraryOrigin【3.6 追加】：来源文件来自资料库副本时的回链信息——deleted 仅如实反映
// 条目当前存在性（副本语义：删除条目不影响任务文件），由 Main 组装态时计算。
export const libraryOriginSchema = z
  .object({
    entryId: z.string().min(1),
    entryName: z.string().min(1),
    deleted: z.boolean()
  })
  .strict()

export const taskFileSchema = z
  .object({
    id: z.string().min(1),
    taskId: z.string().min(1),
    role: taskFileRoleSchema,
    sourceId: z.string().min(1).optional(),
    libraryOrigin: libraryOriginSchema.optional(),
    fileName: z.string().min(1),
    extension: z.string().min(1),
    mimeType: z.string().min(1),
    sizeBytes: z.number().int().positive(),
    contentHash: z.string().min(1),
    status: taskFileStatusSchema,
    adapterId: z.string().min(1).optional(),
    adapterVersion: z.string().min(1).optional(),
    estimatedInputUnits: z.number().int().nonnegative().optional(),
    error: easyFillErrorSchema.optional()
  })
  .strict()
  .superRefine((file, context) => {
    if (file.role === 'source' && !file.sourceId) {
      context.addIssue({ code: 'custom', message: '来源文件必须包含 sourceId' })
    }
    if (file.role === 'target_workbook' && file.sourceId) {
      context.addIssue({ code: 'custom', message: '目标工作簿不能包含 sourceId' })
    }
    if (file.status === 'failed' && !file.error) {
      context.addIssue({ code: 'custom', message: '读取失败文件必须包含统一错误' })
    }
  })

export const wholeFileInputSchema = z
  .object({
    taskFileId: z.string().min(1),
    sourceId: z.string().min(1).optional(),
    fileName: z.string().min(1),
    mimeType: z.string().min(1),
    contentTransport: contentTransportSchema,
    contentRef: z.string().min(1),
    contentHash: z.string().min(1)
  })
  .strict()

// 候选值只携带 SourceReference 来源引用，可信度由审核页结合来源展示。
export const candidateSchema = z
  .object({
    value: z.string(),
    sources: z.array(sourceReferenceSchema),
    confidence: z.number().min(0).max(1).optional()
  })
  .strict()

export const fieldDecisionSchema = z
  .object({
    fieldId: z.string().min(1),
    label: z.string().min(1),
    required: z.boolean(),
    status: fieldStatusSchema,
    candidates: z.array(candidateSchema),
    proposedValue: z.string().optional(),
    sources: z.array(sourceReferenceSchema).optional(),
    alternatives: z
      .array(
        z
          .object({
            value: z.string(),
            sources: z.array(sourceReferenceSchema)
          })
          .strict()
      )
      .optional(),
    reason: z.string().min(1).optional(),
    finalValue: z.string().optional(),
    selectedCandidateIndex: z.number().int().nonnegative().optional(),
    selectedAlternativeIndex: z.number().int().nonnegative().optional(),
    userModified: z.boolean(),
    requiresReview: z.boolean(),
    inferenceReason: z.string().optional()
  })
  .strict()
  .superRefine((decision, context) => {
    if (decision.status !== 'Confirmed') return

    // Confirmed 的可信度只来自 SourceReference：直接来源、所选候选或冲突备选均可。
    const hasDirectSource = (decision.sources?.length ?? 0) > 0
    const hasAlternativeSource =
      decision.alternatives?.some((alternative) => alternative.sources.length > 0) ?? false
    const hasCandidateSource = decision.candidates.some((candidate) => candidate.sources.length > 0)
    if (!hasDirectSource && !hasAlternativeSource && !hasCandidateSource) {
      context.addIssue({ code: 'custom', message: 'Confirmed 字段必须包含至少一个来源引用' })
    }
  })

export const providerBindingSchema = z
  .object({
    providerId: z.string().min(1),
    modelId: z.string().min(1),
    adapterVersion: z.string().min(1),
    capabilityVersion: z.string().min(1).optional()
  })
  .strict()

export const formFieldSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    semanticType: z.string().min(1).optional(),
    sheet: z.string().min(1),
    targetRange: z.string().min(1),
    dataType: z.enum(['string', 'number', 'date', 'boolean']),
    required: z.boolean(),
    maxLength: z.number().int().positive().optional(),
    format: z.string().min(1).optional(),
    existingValue: z.string().optional(),
    generative: z.boolean()
  })
  .strict()

export const formSchemaSchema = z
  .object({
    taskId: z.string().min(1),
    workbookName: z.string().min(1),
    fields: z.array(formFieldSchema),
    unrecognizedRegions: z.array(
      z.object({ sheet: z.string(), range: z.string(), reason: z.string() }).strict()
    )
  })
  .strict()

export const directAnalysisInputSchema = z
  .object({
    taskId: z.string().min(1),
    analysisVersion: z.number().int().positive(),
    target: wholeFileInputSchema,
    sources: z.array(wholeFileInputSchema).min(1),
    formSchema: formSchemaSchema,
    outputSchemaVersion: z.string().min(1)
  })
  .strict()
  .superRefine((input, context) => {
    if (input.target.sourceId) {
      context.addIssue({ code: 'custom', message: '目标工作簿不能包含 sourceId' })
    }
    if (input.sources.some((source) => !source.sourceId)) {
      context.addIssue({ code: 'custom', message: '每个来源文件必须包含 sourceId' })
    }
  })

export const analysisStepSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    status: z.enum(['pending', 'running', 'completed', 'failed'])
  })
  .strict()

// 报告完整形状【阶段 8 对齐 spec §4.9】：统计摘要之外补齐任务上下文——analysisVersion
// 为产出该报告的分析版本号；sourceFiles 为本次任务使用的来源文件清单（脱敏三元组，
// 不含路径与读取状态）；providerBinding 为执行时固定的 Provider 四元组。
// 报告为读回派生（loadAggregate 每次用当前 decisions+issues 重算），无旧 JSON 兼容负担。
export const fillReportSchema = reportSummarySchema
  .extend({
    taskId: z.string().min(1),
    analysisVersion: z.number().int().positive(),
    sourceFiles: z.array(
      z
        .object({
          sourceId: z.string().min(1),
          fileName: z.string().min(1),
          contentHash: z.string().min(1)
        })
        .strict()
    ),
    providerBinding: providerBindingSchema,
    fields: z.array(fieldDecisionSchema),
    issues: z.array(validationIssueSchema)
  })
  .strict()

// 产物类型【3.5 追加 markdown】：生成任务的 Markdown 输出与填表任务的
// Excel/报告产物共用产物登记链路；枚举与数据库 task_artifact.artifact_type CHECK 对齐。
export const taskArtifactTypeSchema = z.enum([
  'original_excel',
  'output_excel',
  'report',
  'preview',
  'markdown'
])

export const taskArtifactSchema = z
  .object({
    artifactId: z.string().min(1),
    artifactType: taskArtifactTypeSchema,
    version: z.number().int().positive(),
    fileName: z.string().min(1),
    createdAt: z.string().datetime({ offset: true })
  })
  .strict()

// 产物正文读取结果【3.5 追加】：供 Markdown 预览/复制消费；超过读取上限时
// truncated=true 且 text 为截断后内容，Renderer 必须按截断态提示。
export const taskArtifactContentSchema = z
  .object({
    text: z.string(),
    truncated: z.boolean()
  })
  .strict()

// 操作历史动作与 Main 登记的活动一一对应，Renderer 不解析动作以外的字段。
export const taskActivitySchema = z
  .object({
    activityId: z.string().min(1),
    action: z.enum(['review_saved', 'review_reopened', 'result_generated', 'exported']),
    summary: z.string().min(1),
    fieldId: z.string().min(1).optional(),
    createdAt: z.string().datetime({ offset: true })
  })
  .strict()

export const fillTaskStateSchema = z
  .object({
    taskId: z.string().min(1),
    userId: z.string().min(1),
    name: z.string().min(1),
    taskType: taskTypeSchema,
    status: taskStatusSchema,
    analysisVersion: z.number().int().positive().optional(),
    providerBinding: providerBindingSchema,
    targetFile: taskFileSchema.optional(),
    sourceFiles: z.array(taskFileSchema).optional(),
    // 任务提示词【3.6/3.8】：生成任务必填、填表任务选填；随版本进入模型上下文，
    // 修改即产生新 Analysis Version。生成任务在创建与重执行保存时由服务层强制非空。
    prompt: z.string().min(1).max(TASK_PROMPT_MAX_LENGTH).optional(),
    // 生成任务无目标表：originalFileName 仅填表任务在选定目标后有意义，
    // draft 态（尚未选目标）允许缺省，由服务层在进入分析前校验填表任务必须存在。
    originalFileName: z.string().min(1).optional(),
    progress: z.number().min(0).max(100),
    steps: z.array(analysisStepSchema),
    formSchema: formSchemaSchema.optional(),
    decisions: z.array(fieldDecisionSchema),
    validationIssues: z.array(validationIssueSchema),
    report: fillReportSchema.optional(),
    outputFileRef: z.string().min(1).optional(),
    reportRef: z.string().min(1).optional(),
    outputFileName: z.string().min(1).optional(),
    artifacts: z.array(taskArtifactSchema).optional(),
    activities: z.array(taskActivitySchema).optional(),
    error: easyFillErrorSchema.optional(),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true })
  })
  .strict()

// 创建任务入参：任务类型必选且创建后不可更改。提示词完全可选【用户实测反馈】：
// 文件选择随时可用，名称留空由 Renderer 以「未命名任务」暂存；生成任务的提示词
// 必填门禁在准备文件/开始生成侧收口（prepareTaskFiles 服务层二次校验），不再
// 阻塞草稿建立——先选文件后补提示词是合法顺序。
export const createTaskDraftInputSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    taskType: taskTypeSchema,
    prompt: z.string().trim().min(1).max(TASK_PROMPT_MAX_LENGTH).optional()
  })
  .strict()

// 修改任务名称入参【用户实测反馈】：草稿建立后名称仍可编辑（默认名需要可修正），
// 仅可编辑状态接受；名称不参与输入指纹，改名不派生新 Analysis Version。
export const updateTaskNameInputSchema = z
  .object({
    taskId: z.string().min(1),
    name: z.string().trim().min(1).max(80)
  })
  .strict()

// 修改任务提示词入参【3.6 追加】：仅在任务可编辑状态接受；prompt 缺省表示清空
// （填表任务允许，生成任务清空由服务层拒绝），长度上限与创建一致。
export const updateTaskPromptInputSchema = z
  .object({
    taskId: z.string().min(1),
    prompt: z.string().trim().min(1).max(TASK_PROMPT_MAX_LENGTH).optional()
  })
  .strict()

// 审核人工输入值的长度上限：阶段 5 会把该值写入 Excel 单元格，2000 字符已覆盖
// 常见表单字段容量，同时阻断超长字符串进入写入链路；输入框 maxLength 与其共用。
export const REVIEW_INPUT_MAX_LENGTH = 2_000

export const reviewDecisionInputSchema = z
  .object({
    fieldId: z.string().min(1),
    action: z.enum(['accept', 'select_candidate', 'manual_input', 'keep_empty']),
    candidateIndex: z.number().int().nonnegative().optional(),
    value: z.string().max(REVIEW_INPUT_MAX_LENGTH).optional()
  })
  .strict()
  .superRefine((decision, context) => {
    if (decision.action === 'select_candidate' && decision.candidateIndex === undefined) {
      context.addIssue({ code: 'custom', message: '选择候选值时必须提供候选索引' })
    }
    if (decision.action === 'manual_input' && decision.value === undefined) {
      context.addIssue({ code: 'custom', message: '手动填写时必须提供字段值' })
    }
  })

export const reviewInputSchema = z
  // 决策数量上限 500 对齐单任务表单字段规模：正常审核不会超过该值，
  // 超大数组视为恶意或异常客户端提交，在 IPC 边界直接拒绝。
  .object({ decisions: z.array(reviewDecisionInputSchema).min(1).max(500) })
  .strict()

export const taskIdInputSchema = z.object({ taskId: z.string().min(1) }).strict()
export const taskFileIdInputSchema = z
  .object({ taskId: z.string().min(1), taskFileId: z.string().min(1) })
  .strict()
export const taskArtifactIdInputSchema = z
  .object({ taskId: z.string().min(1), artifactId: z.string().min(1) })
  .strict()
// 从资料库选择来源材料【3.2 追加】：单次最多 20 个条目，防止异常客户端一次提交超大
// 数组（与 reviewInputSchema 决策数上限同一动机）；entryId 归属由 Main 校验。
export const LIBRARY_SOURCE_MAX_ENTRIES = 20
export const addSourceFilesFromLibraryInputSchema = z
  .object({
    taskId: z.string().min(1),
    entryIds: z.array(z.string().min(1)).min(1).max(LIBRARY_SOURCE_MAX_ENTRIES)
  })
  .strict()
export const submitReviewInputSchema = z
  .object({ taskId: z.string().min(1), review: reviewInputSchema })
  .strict()

// ===== 人工审核提交 resume（阶段 7）：服务端收口载荷 =====
// 请求由 main/apis/task-api.ts 组装上送（线上 snake_case：analysis_version/
// fields[{field_id, action, final_value?, user_modified}]/output{file_name,
// content_hash}，与服务端 schema/resume.py 对齐——载荷最小化，不上送来源
// 正文、提示词与完整决策）；此处只冻结 200 响应形状，写入链路不走 IPC
// （confirmTask 在 Main 内完成写入与提交，preload 方法零增删）。
export const resumeAcceptedDataSchema = z
  .object({
    task_id: z.string().min(1),
    status: z.literal('completed'),
    analysis_version: z.number().int().positive()
  })
  .strict()

// ===== 字段草稿 AI 生成（风险字段 AI 草稿批次）：IPC 输入/回执/推送负载/快照 =====
// 触发为 Renderer invoke（返回受理回执后由 tasks:field-draft-stream 单向推送
// 流事件）；草稿是建议不是答案——最终仍经 submitReview 的 manual_input 落库。

/** tasks:generate-field-draft 输入：字段约束由 Main 从本地 Form Schema 推导。 */
export const generateFieldDraftInputSchema = z
  .object({ taskId: z.string().min(1), fieldId: z.string().min(1) })
  .strict()

/**
 * 触发回执（客户端形状）：real 链路携带 requestId/streamPath（绑定服务端流、
 * 防错接）；mock 链路无远端流（本地泵），两个远端字段缺省。
 */
export const fieldDraftTriggerAckSchema = z
  .object({
    fieldId: z.string().min(1),
    requestId: z.string().min(1).optional(),
    streamPath: z.string().min(1).optional()
  })
  .strict()

/** tasks:field-draft-stream 推送负载（Main→Renderer 单向，event 为线上形状）。 */
export const fieldDraftStreamPushSchema = z
  .object({
    taskId: z.string().min(1),
    fieldId: z.string().min(1),
    event: fieldDraftStreamEventSchema
  })
  .strict()

/** 草稿会话状态（快照与推送共用口径）。 */
export const fieldDraftSessionStatusSchema = z.enum(['streaming', 'done', 'error', 'cancelled'])

/** tasks:watch-field-draft 快照：运行中草稿会话才返回，无会话为 null。 */
export const fieldDraftWatchSnapshotSchema = z
  .object({
    taskId: z.string().min(1),
    fieldId: z.string().min(1),
    status: fieldDraftSessionStatusSchema,
    draftText: z.string(),
    startedAt: z.string().min(1)
  })
  .strict()

// ===== 阶段 8：校验、报告、历史与清理——新 IPC 契约（计划 §3 契约点 5/7 冻结）=====

/** 服务端 Provider 临时文件摘要（GET /tasks/{id} 附加 temporary_files，脱敏最小集）。 */
export const providerTemporaryFileSummarySchema = z
  .object({
    fileName: z.string().min(1),
    isTarget: z.boolean(),
    cleanupStatus: z.enum(['pending', 'deleted', 'expired', 'failed']),
    expiresAt: z.string().datetime({ offset: true })
  })
  .strict()

/**
 * tasks:get-cleanup-summary 出参：删除任务前展示的清理范围。本地计数恒可得；
 * remoteFiles 为服务端临时文件摘要（real 模式且查询成功时），mock 或远端不可达
 * 时为 null——调用方如实降级为说明文案，不伪造"已清理"状态。
 */
export const cleanupSummarySchema = z
  .object({
    localFileCount: z.number().int().nonnegative(),
    localArtifactCount: z.number().int().nonnegative(),
    remoteFiles: z.array(providerTemporaryFileSummarySchema).nullable()
  })
  .strict()

/**
 * tasks:read-output-preview 出参：输出 Excel 产物的真实预览矩阵（Main 用 exceljs
 * 读回产物文件构建）。行列上限截断时 truncated=true 且 rows 为截断后内容，
 * Renderer 必须按截断态提示；单元格统一转字符串呈现，不回传文件字节。
 */
export const outputPreviewSchema = z
  .object({
    fileName: z.string().min(1),
    sheetName: z.string().min(1),
    rows: z.array(z.array(z.string())),
    truncated: z.boolean(),
    mergedRegionCount: z.number().int().nonnegative()
  })
  .strict()

/** tasks:list-versions 单条版本摘要：analysisVersion 与产物数为该版本的确定性事实。 */
export const taskVersionSummarySchema = z
  .object({
    analysisVersion: z.number().int().positive(),
    createdAt: z.string().datetime({ offset: true }),
    artifactCount: z.number().int().nonnegative(),
    // 版本说明（004 起）：产生该版本的输入变化描述（建草稿/增删文件/改提示词），
    // 由服务层生成、随版本行不可变；004 前的旧行无说明，省略键。
    reason: z.string().min(1).optional(),
    promptSnippet: z.string().optional()
  })
  .strict()

/**
 * tasks:get-version-detail 出参：指定历史版本的只读复现快照。report 按该版本
 * decisions+issues 重算（读回派生既有机制）；对比/切换查看均为只读路径，
 * 不产生新版本行。promptSnippet 为该版本提示词快照（未填写时省略）。
 */
export const taskVersionDetailSchema = z
  .object({
    analysisVersion: z.number().int().positive(),
    prompt: z.string().optional(),
    decisions: z.array(fieldDecisionSchema),
    issues: z.array(validationIssueSchema),
    report: fillReportSchema,
    artifacts: z.array(taskArtifactSchema)
  })
  .strict()

/** tasks:get-version-detail 输入：目标版本号（正整数，与本地 analysis_version 对齐）。 */
export const taskVersionInputSchema = z
  .object({ taskId: z.string().min(1), analysisVersion: z.number().int().positive() })
  .strict()

export type FieldStatus = z.infer<typeof fieldStatusSchema>
export type TaskType = z.infer<typeof taskTypeSchema>
export type TaskStatus = z.infer<typeof taskStatusSchema>
export type TaskFilter = z.infer<typeof taskFilterSchema>
// 入参类型取 z.input：page/pageSize 有默认值，调用方可以省略（省略即契约默认页）。
export type TaskListQuery = z.input<typeof taskListQuerySchema>
export type TaskFileRole = z.infer<typeof taskFileRoleSchema>
export type TaskFileStatus = z.infer<typeof taskFileStatusSchema>
export type ContentTransport = z.infer<typeof contentTransportSchema>
export type SourceLocation = z.infer<typeof sourceLocationSchema>
export type SourceReference = z.infer<typeof sourceReferenceSchema>
export type TaskFile = z.infer<typeof taskFileSchema>
export type WholeFileInput = z.infer<typeof wholeFileInputSchema>
export type DirectAnalysisInput = z.infer<typeof directAnalysisInputSchema>
export type Candidate = z.infer<typeof candidateSchema>
export type FieldDecision = z.infer<typeof fieldDecisionSchema>
export type AnalysisStep = z.infer<typeof analysisStepSchema>
export type FillReport = z.infer<typeof fillReportSchema>
export type FillTaskState = z.infer<typeof fillTaskStateSchema>
export type TaskArtifact = z.infer<typeof taskArtifactSchema>
export type TaskArtifactType = z.infer<typeof taskArtifactTypeSchema>
export type TaskArtifactContent = z.infer<typeof taskArtifactContentSchema>
export type LibraryOrigin = z.infer<typeof libraryOriginSchema>
export type TaskActivity = z.infer<typeof taskActivitySchema>
export type CreateTaskDraftInput = z.infer<typeof createTaskDraftInputSchema>
export type UpdateTaskPromptInput = z.infer<typeof updateTaskPromptInputSchema>
export type ReviewDecisionInput = z.infer<typeof reviewDecisionInputSchema>
export type ReviewInput = z.infer<typeof reviewInputSchema>
export type TaskIdInput = z.infer<typeof taskIdInputSchema>
export type TaskFileIdInput = z.infer<typeof taskFileIdInputSchema>
export type TaskArtifactIdInput = z.infer<typeof taskArtifactIdInputSchema>
export type AddSourceFilesFromLibraryInput = z.infer<typeof addSourceFilesFromLibraryInputSchema>
export type SubmitReviewInput = z.infer<typeof submitReviewInputSchema>
export type ResumeAcceptedData = z.infer<typeof resumeAcceptedDataSchema>
export type GenerateFieldDraftInput = z.infer<typeof generateFieldDraftInputSchema>
export type FieldDraftTriggerAck = z.infer<typeof fieldDraftTriggerAckSchema>
export type FieldDraftStreamPush = z.infer<typeof fieldDraftStreamPushSchema>
export type FieldDraftSessionStatus = z.infer<typeof fieldDraftSessionStatusSchema>
export type FieldDraftWatchSnapshot = z.infer<typeof fieldDraftWatchSnapshotSchema>
// ===== 阶段 8 新 IPC 契约类型 =====
export type ProviderTemporaryFileSummary = z.infer<typeof providerTemporaryFileSummarySchema>
export type CleanupSummary = z.infer<typeof cleanupSummarySchema>
export type OutputPreview = z.infer<typeof outputPreviewSchema>
export type TaskVersionSummary = z.infer<typeof taskVersionSummarySchema>
export type TaskVersionDetail = z.infer<typeof taskVersionDetailSchema>
export type TaskVersionInput = z.infer<typeof taskVersionInputSchema>
