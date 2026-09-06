import { z } from 'zod'
import { easyFillErrorSchema } from '../errors'

// 生成任务 SSE 流式契约（SSE 改造批次冻结，与 backend/src/api/tasks/schema/generation.py
// 的 Pydantic 模型逐字段对齐）。线上形态：`event: <type>` + `id: <seq>` + `data: <json>`，
// 心跳为 SSE 注释行 `: ping`（不占 seq、不进本契约）。字段名沿用服务端 snake_case
// 线上格式——Main 经 tasks:generation-stream 推送的负载就是本契约的校验产物，
// 不做二次改名（计划 §3.7 冻结口径），Renderer 消费方按此命名取值。

/** 产物元数据指纹（与 task-api 的远端生成结果同构，服务端 snake_case 原样）。 */
export const generationArtifactMetaSchema = z
  .object({
    artifact_type: z.literal('markdown'),
    content_hash: z.string().length(64),
    character_count: z.number().int().positive()
  })
  .strict()

/** done 事件携带的生成成功载荷：与旧同步响应 data 完全同构（全文 + 指纹）。 */
export const generationResultDataSchema = z
  .object({
    task_id: z.string().min(1),
    status: z.string().min(1),
    analysis_version: z.number().int().positive(),
    markdown: z.string().min(1),
    artifact_meta: generationArtifactMetaSchema
  })
  .strict()

/** POST /api/tasks/{id}/generate 202 受理载荷（正文改由 SSE done 事件携带）。 */
export const generationAcceptedDataSchema = z
  .object({
    task_id: z.string().min(1),
    status: z.literal('generating'),
    stream_path: z.string().min(1),
    analysis_version: z.number().int().positive()
  })
  .strict()

/** 工作流节点枚举（容量精算节点已移除，2026-09 产品决策；阶段 6 增 analyze_output：
 * 填表分析流的唯一模型调用节点——生成流永不发布该 phase，填表流永不发布
 * generate_output 与 delta）。 */
export const generationStreamPhaseSchema = z.enum([
  'verify_files',
  'adapt_inputs',
  'generate_output',
  'analyze_output',
  'validate'
])

/** SSE 事件类型枚举：discriminated union 的判别字段（对应 SSE event: 行）。 */
export const generationStreamEventTypeSchema = z.enum([
  'meta',
  'status',
  'delta',
  'done',
  'error',
  'cancelled'
])

// ---- 六种事件的 data 载荷（与服务端 Pydantic 模型逐字段对齐） ------------------

const generationStreamMetaSchema = z
  .object({
    request_id: z.string().min(1),
    task_id: z.string().min(1),
    analysis_version: z.number().int().positive(),
    provider: z
      .object({
        provider_id: z.string().min(1),
        model_id: z.string().min(1)
      })
      .strict(),
    replayed: z.boolean()
  })
  .strict()

const generationStreamStatusSchema = z
  .object({
    phase: generationStreamPhaseSchema,
    started_at: z.string().min(1)
  })
  .strict()

const generationStreamDeltaSchema = z
  .object({
    seq: z.number().int().positive(),
    text: z.string()
  })
  .strict()

const generationStreamDoneSchema = z
  .object({
    result: generationResultDataSchema
  })
  .strict()

const generationStreamErrorSchema = z
  .object({
    error: easyFillErrorSchema,
    last_seq: z.number().int().nonnegative()
  })
  .strict()

const generationStreamCancelledSchema = z
  .object({
    last_seq: z.number().int().nonnegative()
  })
  .strict()

/** SSE 解析器产物 → 契约校验入参：以 event 类型判别的联合（id 即事件 seq）。 */
export const generationStreamEventSchema = z.discriminatedUnion('event', [
  z
    .object({
      event: z.literal('meta'),
      id: z.number().int().nonnegative(),
      data: generationStreamMetaSchema
    })
    .strict(),
  z
    .object({
      event: z.literal('status'),
      id: z.number().int().nonnegative(),
      data: generationStreamStatusSchema
    })
    .strict(),
  z
    .object({
      event: z.literal('delta'),
      id: z.number().int().positive(),
      data: generationStreamDeltaSchema
    })
    .strict(),
  z
    .object({
      event: z.literal('done'),
      id: z.number().int().nonnegative(),
      data: generationStreamDoneSchema
    })
    .strict(),
  z
    .object({
      event: z.literal('error'),
      id: z.number().int().nonnegative(),
      data: generationStreamErrorSchema
    })
    .strict(),
  z
    .object({
      event: z.literal('cancelled'),
      id: z.number().int().nonnegative(),
      data: generationStreamCancelledSchema
    })
    .strict()
])

/** tasks:watch-generation 的流式快照（运行中任务才返回，未运行为 null）。 */
export const generationWatchSnapshotSchema = z
  .object({
    task_id: z.string().min(1),
    phase: generationStreamPhaseSchema,
    text: z.string(),
    started_at: z.string().min(1)
  })
  .strict()

// ===== 填表分析流契约（阶段 6 冻结，与 backend/src/api/tasks/schema/analysis.py
// 的 Pydantic 模型逐字段对齐；线上 snake_case 原样，客户端 task-api 映射为既有
// fieldDecisionSchema 消费形状）。同一 SSE 端点复用：meta/status/error/cancelled
// 与生成流共用上方模型；填表流不发布 delta，done 的 result 为 AnalysisResultData。 =====

/** DEC-005 上限（与后端 analysis.py 常量同源）。 */
export const ANALYSIS_MAX_FORM_FIELDS = 500
export const ANALYSIS_MAX_CANDIDATES_PER_FIELD = 10
export const ANALYSIS_MAX_PROPOSED_VALUE_LENGTH = 2000

export const analysisFieldStatusSchema = z.enum(['Confirmed', 'Inferred', 'Missing', 'Conflict'])

/** 来源定位（spec §4.3 的 snake_case 线上形状；line_end 不得早于 line_start）。 */
export const analysisSourceLocationSchema = z
  .object({
    page: z.number().int().positive().optional(),
    sheet: z.string().min(1).optional(),
    range: z.string().min(1).optional(),
    section: z.string().min(1).optional(),
    paragraph: z.number().int().nonnegative().optional(),
    line_start: z.number().int().positive().optional(),
    line_end: z.number().int().positive().optional(),
    bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional()
  })
  .strict()
  .superRefine((location, context) => {
    if (
      location.line_start !== undefined &&
      location.line_end !== undefined &&
      location.line_end < location.line_start
    ) {
      context.addIssue({ code: 'custom', message: '来源结束行不能早于开始行' })
    }
  })

/** 来源引用：决策/候选指向本任务来源文件与位置。 */
export const analysisSourceReferenceSchema = z
  .object({
    source_id: z.string().min(1),
    file_name: z.string().min(1),
    location: analysisSourceLocationSchema.optional(),
    excerpt: z.string().trim().min(1).max(500).optional()
  })
  .strict()

/** 冲突候选（DEC-002：全量返回，含各自来源）。 */
export const analysisAlternativeSchema = z
  .object({
    value: z.string().min(1).max(ANALYSIS_MAX_PROPOSED_VALUE_LENGTH),
    sources: z.array(analysisSourceReferenceSchema).min(1)
  })
  .strict()

/** 决策候选值（Conflicted 候选按稳定顺序全量返回）。 */
export const analysisCandidateSchema = z
  .object({
    value: z.string().min(1).max(ANALYSIS_MAX_PROPOSED_VALUE_LENGTH),
    sources: z.array(analysisSourceReferenceSchema).min(1),
    confidence: z.number().min(0).max(1).optional()
  })
  .strict()

/** 服务端决策条目（校验器产物；user_modified 服务端恒 false）。 */
export const analysisFieldDecisionSchema = z
  .object({
    field_id: z.string().min(1),
    label: z.string().min(1),
    required: z.boolean(),
    status: analysisFieldStatusSchema,
    proposed_value: z.string().max(ANALYSIS_MAX_PROPOSED_VALUE_LENGTH).nullable().optional(),
    reason: z.string().min(1).max(500).nullable().optional(),
    candidates: z.array(analysisCandidateSchema).max(ANALYSIS_MAX_CANDIDATES_PER_FIELD),
    alternatives: z.array(analysisAlternativeSchema).nullable().optional(),
    sources: z.array(analysisSourceReferenceSchema).nullable().optional(),
    user_modified: z.boolean(),
    requires_review: z.boolean()
  })
  .strict()
  .superRefine((decision, context) => {
    if (decision.status !== 'Confirmed') return
    // Confirmed 的可信度只来自来源引用：直接来源、候选或备选均可（与客户端
    // fieldDecisionSchema 的 superRefine 同语义，双端双保险）。
    const hasDirectSource = (decision.sources?.length ?? 0) > 0
    const hasAlternativeSource =
      decision.alternatives?.some((alternative) => alternative.sources.length > 0) ?? false
    const hasCandidateSource = decision.candidates.some((candidate) => candidate.sources.length > 0)
    if (!hasDirectSource && !hasAlternativeSource && !hasCandidateSource) {
      context.addIssue({ code: 'custom', message: 'Confirmed 字段必须包含至少一个来源引用' })
    }
  })

/** 分析成功载荷：SSE done 事件 result 与 GET analysis_result 共用形状。 */
export const analysisResultDataSchema = z
  .object({
    task_id: z.string().min(1),
    status: z.literal('analyzed'),
    analysis_version: z.number().int().positive(),
    fields: z.array(analysisFieldDecisionSchema).min(1).max(ANALYSIS_MAX_FORM_FIELDS)
  })
  .strict()

/** POST /api/tasks/{id}/analyze 202 受理载荷（与 GenerationAcceptedData 同构）。 */
export const analysisAcceptedDataSchema = z
  .object({
    task_id: z.string().min(1),
    status: z.literal('analyzing'),
    stream_path: z.string().min(1),
    analysis_version: z.number().int().positive()
  })
  .strict()

/** 填表流的 done 事件 data：result 为 AnalysisResultData（与生成流的 done 分型）。 */
export const analysisStreamDoneSchema = z
  .object({
    result: analysisResultDataSchema
  })
  .strict()

/** 填表分析流的事件联合：六事件同 wire 形态，meta/status/error/cancelled 复用
 * 生成流模型（同一端点），delta 不出现（填表流禁发），done 携带决策载荷。 */
export const analysisStreamEventSchema = z.discriminatedUnion('event', [
  z
    .object({
      event: z.literal('meta'),
      id: z.number().int().nonnegative(),
      data: generationStreamMetaSchema
    })
    .strict(),
  z
    .object({
      event: z.literal('status'),
      id: z.number().int().nonnegative(),
      data: generationStreamStatusSchema
    })
    .strict(),
  z
    .object({
      event: z.literal('done'),
      id: z.number().int().nonnegative(),
      data: analysisStreamDoneSchema
    })
    .strict(),
  z
    .object({
      event: z.literal('error'),
      id: z.number().int().nonnegative(),
      data: generationStreamErrorSchema
    })
    .strict(),
  z
    .object({
      event: z.literal('cancelled'),
      id: z.number().int().nonnegative(),
      data: generationStreamCancelledSchema
    })
    .strict()
])

// ===== 字段草稿流契约（风险字段 AI 草稿批次冻结，与 backend/src/api/tasks/schema/
// field_draft.py 的 Pydantic 模型逐字段对齐；线上 snake_case 原样）。同一 SSE 端点
// 复用：meta/status/delta/error/cancelled 与生成流共用上方模型——草稿流的 status
// 只发布 adapt_inputs/generate_output（适配→模型生成），delta 为草稿文本增量，
// done 的 result 为 FieldDraftResultData；fieldId↔流的绑定来自 202 受理载荷与
// tasks:field-draft-stream 推送包装（不扩 meta 形状）。 =====

/** DEC-005 口径：草稿文本上限与人工输入单条上限同源。 */
export const FIELD_DRAFT_MAX_TEXT_LENGTH = 2_000

/** POST /api/tasks/{id}/field-draft 202 受理载荷（snake_case 线上形状）。 */
export const fieldDraftAcceptedDataSchema = z
  .object({
    task_id: z.string().min(1),
    field_id: z.string().min(1),
    request_id: z.string().min(1),
    stream_path: z.string().min(1)
  })
  .strict()

/** 草稿 done 事件 result：终态权威文本（delta 仅供流式呈现，回填以此为准）。 */
export const fieldDraftResultDataSchema = z
  .object({
    task_id: z.string().min(1),
    field_id: z.string().min(1),
    draft_text: z.string().min(1).max(FIELD_DRAFT_MAX_TEXT_LENGTH)
  })
  .strict()

/** 草稿流的 done 事件 data。 */
export const fieldDraftStreamDoneSchema = z
  .object({
    result: fieldDraftResultDataSchema
  })
  .strict()

/** 字段草稿流的事件联合：六事件同 wire 形态，delta 携带草稿文本增量。 */
export const fieldDraftStreamEventSchema = z.discriminatedUnion('event', [
  z
    .object({
      event: z.literal('meta'),
      id: z.number().int().nonnegative(),
      data: generationStreamMetaSchema
    })
    .strict(),
  z
    .object({
      event: z.literal('status'),
      id: z.number().int().nonnegative(),
      data: generationStreamStatusSchema
    })
    .strict(),
  z
    .object({
      event: z.literal('delta'),
      id: z.number().int().positive(),
      data: generationStreamDeltaSchema
    })
    .strict(),
  z
    .object({
      event: z.literal('done'),
      id: z.number().int().nonnegative(),
      data: fieldDraftStreamDoneSchema
    })
    .strict(),
  z
    .object({
      event: z.literal('error'),
      id: z.number().int().nonnegative(),
      data: generationStreamErrorSchema
    })
    .strict(),
  z
    .object({
      event: z.literal('cancelled'),
      id: z.number().int().nonnegative(),
      data: generationStreamCancelledSchema
    })
    .strict()
])

export type GenerationArtifactMeta = z.infer<typeof generationArtifactMetaSchema>
export type GenerationResultData = z.infer<typeof generationResultDataSchema>
export type GenerationAcceptedData = z.infer<typeof generationAcceptedDataSchema>
export type GenerationStreamPhase = z.infer<typeof generationStreamPhaseSchema>
export type GenerationStreamEventType = z.infer<typeof generationStreamEventTypeSchema>
export type GenerationStreamEvent = z.infer<typeof generationStreamEventSchema>
export type GenerationWatchSnapshot = z.infer<typeof generationWatchSnapshotSchema>
export type AnalysisFieldStatus = z.infer<typeof analysisFieldStatusSchema>
export type AnalysisSourceLocation = z.infer<typeof analysisSourceLocationSchema>
export type AnalysisSourceReference = z.infer<typeof analysisSourceReferenceSchema>
export type AnalysisAlternative = z.infer<typeof analysisAlternativeSchema>
export type AnalysisCandidate = z.infer<typeof analysisCandidateSchema>
export type AnalysisFieldDecision = z.infer<typeof analysisFieldDecisionSchema>
export type AnalysisResultData = z.infer<typeof analysisResultDataSchema>
export type AnalysisAcceptedData = z.infer<typeof analysisAcceptedDataSchema>
export type AnalysisStreamEvent = z.infer<typeof analysisStreamEventSchema>
export type FieldDraftAcceptedData = z.infer<typeof fieldDraftAcceptedDataSchema>
export type FieldDraftResultData = z.infer<typeof fieldDraftResultDataSchema>
export type FieldDraftStreamEvent = z.infer<typeof fieldDraftStreamEventSchema>
