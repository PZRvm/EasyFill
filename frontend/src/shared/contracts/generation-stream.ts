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

/** 工作流节点枚举（四节点；容量精算节点已移除，2026-09 产品决策）。 */
export const generationStreamPhaseSchema = z.enum([
  'verify_files',
  'adapt_inputs',
  'generate_output',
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

export type GenerationArtifactMeta = z.infer<typeof generationArtifactMetaSchema>
export type GenerationResultData = z.infer<typeof generationResultDataSchema>
export type GenerationAcceptedData = z.infer<typeof generationAcceptedDataSchema>
export type GenerationStreamPhase = z.infer<typeof generationStreamPhaseSchema>
export type GenerationStreamEventType = z.infer<typeof generationStreamEventTypeSchema>
export type GenerationStreamEvent = z.infer<typeof generationStreamEventSchema>
export type GenerationWatchSnapshot = z.infer<typeof generationWatchSnapshotSchema>
