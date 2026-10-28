import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { createEasyFillError, normalizeEasyFillError, type EasyFillError } from '@shared/errors'
import {
  analysisAcceptedDataSchema,
  analysisResultDataSchema,
  fieldDraftAcceptedDataSchema,
  generationAcceptedDataSchema
} from '@shared/contracts/generation-stream'
import type {
  AnalysisFieldDecision,
  AnalysisResultData,
  AnalysisSourceLocation,
  AnalysisSourceReference
} from '@shared/contracts/generation-stream'
import {
  fieldDecisionSchema,
  formSchemaSchema,
  resumeAcceptedDataSchema
} from '@shared/contracts/task'
import type {
  FieldDecision,
  ProviderTemporaryFileSummary,
  ReviewDecisionInput,
  SourceLocation,
  SourceReference
} from '@shared/contracts/task'
import type { BackendClient } from '../services/backend-client/client'

// 任务域客户端封装【阶段 5 步骤 9 传输封装 / 步骤 10 契约对表与映射层】：
// 五个生成链路端点（创建 / 整批上传 / 生成触发 / 状态查询 / 取消）的传输封装 +
// 服务端 snake_case 载荷到客户端 camelCase 契约的映射。
// SSE 流式改造批次（2026-09-05）：generate 端点改 202 受理（triggerGeneration），
// 产物正文经 SSE 事件流推送（消费编排在 easyfill-service，订阅经
// BackendClient.openEventStream）；旧同步 generate 方法与 RemoteGenerationResult
// 已随步骤 8 的编排接管删除。
//
// 服务端错误码 → 客户端错误码映射只允许在本文件（main/apis）内做，
// shared/contracts 保持冻结不动。
//
// 请求契约按后端 api/tasks/schema（步骤 4/8 冻结口径）：
// - 创建请求体只携带 client_task_id / task_type / file_set_hash / prompt 四键
//   （extra=forbid，多余键 400）；prompt 原文服务端 trim 后只落 prompt_hash；
// - 上传走 multipart/form-data（files 字段），由 Main 读取任务目录内受控副本字节组装；
// - 生成请求体必须重新提交 prompt 原文（服务端不存原文，按指纹比对一致性）。
//
// 阶段 6 填表接入（2026-09-06）：新增 triggerAnalysis（POST /analyze 202 受理，
// 客户端构建的 Form Schema 以 snake_case 声明整体提交）与 GET 状态可选
// analysis_result 恢复通道（决策载荷映射为既有 FieldDecision 消费形状）。
//
// 风险字段 AI 草稿批次（2026-09-06）：新增 triggerFieldDraft（POST /field-draft
// 202 受理，multipart 重传来源材料 + 声明约束表单域），草稿正文经 streamPath
// 指向的既有 events SSE 流以 delta/done 推送——订阅由 easyfill-service 的草稿泵
// 经 BackendClient.openEventStream 完成（与 generate/analyze 同一分工）。
//
// 阶段 7 人工审核收口（2026-09-06）：新增 resumeTask（POST /resume，200 同步收口）：
// 上送审核后字段终值的最小字段集与输出产物事实（文件名 + 内容指纹），服务端对
// analyzed 检查点复核字段集合后置 completed。写入器与确认编排接线在
// easyfill-service（步骤 6），本层只负责传输组装与 200 载荷契约映射。

/** 远端任务类型（对齐 remote_task.task_type：填表 / 生成）。 */
export type RemoteTaskType = 'form_fill' | 'generate'

/** 创建远程任务输入（客户端字段名；发送时映射为服务端 snake_case）。 */
export interface CreateRemoteTaskInput {
  /** 客户端任务 ID（幂等键之一，填 task-direct-N 本地任务 ID）。 */
  clientTaskId: string
  taskType: RemoteTaskType
  /** 文件集合指纹（幂等键之一：相同指纹重试命中同一 Analysis Version）。 */
  fileSetHash: string
  /** 任务提示词原文（仅生成任务必填；原文不落服务端任何表/日志）。 */
  prompt?: string
}

/** 上传文件条目：绝对路径只在 Main 进程内解析，Renderer 永不提供路径。 */
export interface TaskFileUploadEntry {
  fileName: string
  mimeType: string
  absolutePath: string
}

/** Provider Binding 四元组（任务创建时在服务端固定，此后不可变更）。 */
export interface RemoteProviderBinding {
  providerId: string
  modelId: string
  adapterVersion: string
  capabilityVersion: string
}

/** POST /api/tasks 成功载荷（映射后；幂等命中与新建同形状）。 */
export interface RemoteTaskCreated {
  /** 远程任务 ID（UUID）：写入 fill_task.remote_task_id 的关联值。 */
  taskId: string
  /** true = (client_task_id, file_set_hash, prompt_hash) 完全一致命中既有任务。 */
  idempotent: boolean
  /** 幂等命中时的远端当前状态（终态命中 = 重新执行未改输入，见服务层守卫）。 */
  status: string
  analysisVersion: number
  providerBinding: RemoteProviderBinding
}

/** GET /api/tasks/{id} 成功载荷（映射后的脱敏状态视图）。 */
export interface RemoteTaskStatus {
  taskId: string
  status: string
  taskType: RemoteTaskType
  analysisVersion: number
  errorCode: string | null
  providerBinding: RemoteProviderBinding
  /** 阶段 6：analyzed 填表任务携带的决策快照（其余状态/生成任务缺省）。 */
  analysisResult?: RemoteAnalysisResult
  /**
   * 阶段 8：服务端 Provider 临时文件清理摘要（存在 provider_temporary_file 登记
   * 行时携带，无登记行缺省；契约形状 providerTemporaryFileSummarySchema）。
   * 消费方 getCleanupSummary 据此组装 remoteFiles。
   */
  temporaryFiles?: ProviderTemporaryFileSummary[]
}

/**
 * POST /api/tasks/{id}/generate 202 受理载荷（映射后；SSE 流式改造批次）。
 * 触发请求秒回即返回，产物正文改由 streamPath 指向的 SSE 事件流推送——
 * 15s 默认超时不再作用于生成本体（改造前的核心隐患）。
 */
export interface RemoteGenerationAccepted {
  taskId: string
  /** 服务端冻结字面量 'generating'（受理即进入生成中）。 */
  status: 'generating'
  /** SSE 事件流路径（如 /api/tasks/{id}/events），直接交给 openEventStream 订阅。 */
  streamPath: string
  analysisVersion: number
}

/**
 * 客户端 Form Schema DTO（契约文件未单独导出该类型，由 Schema 推导，
 * 与 form-schema-repository 的推导方式一致）。
 */
type FormSchema = z.infer<typeof formSchemaSchema>

/** 触发填表分析输入（客户端字段名；发送时映射为服务端 snake_case 冻结请求体）。 */
export interface TriggerAnalysisRequest {
  taskId: string
  /** 客户端构建的目标表结构快照（PRD §3.3：读取与构建属客户端，随请求整体提交）。 */
  formSchema: FormSchema
  /** 目标表文件名（须在本批上传中唯一匹配；服务端复核声明，不信任客户端自述）。 */
  targetFileName: string
  /** 来源声明（source_id 任务内稳定 ID ↔ 本批上传文件名的映射）。 */
  sources: Array<{ sourceId: string; fileName: string }>
  /** 填表提示词原文（选填；服务端只留指纹，触发时按指纹比对一致性）。 */
  prompt?: string
}

/** POST /api/tasks/{id}/analyze 202 受理载荷（映射后；与 RemoteGenerationAccepted 同构）。 */
export interface RemoteAnalysisAccepted {
  taskId: string
  /** 服务端冻结字面量 'analyzing'（受理即进入分析中）。 */
  status: 'analyzing'
  /** SSE 事件流路径（填表流不发布 delta，决策经 done 事件携带）。 */
  streamPath: string
  analysisVersion: number
}

/** GET /api/tasks/{id} 的可选 analysis_result（映射后）：analyzed 态的决策恢复通道。 */
export interface RemoteAnalysisResult {
  taskId: string
  /** 服务端冻结字面量 'analyzed'（远程暂停终点，阶段 7 resume 消费）。 */
  status: 'analyzed'
  analysisVersion: number
  /** 客户端契约形状的决策清单（shared/contracts/task 的 FieldDecision）。 */
  fields: FieldDecision[]
}

/**
 * 字段草稿声明约束（multipart request 表单域 JSON 的客户端形状；对应后端
 * FieldDraftRequest，extra=forbid）。只携带"客户端本地 Form Schema 才有的约束"，
 * label/required 等展示事实由服务端从 analyzed 检查点取，不上送防自述漂移。
 */
export interface FieldDraftDeclaration {
  /** 目标字段 ID（与 Form Schema 字段 ID 同口径，≤64 字符）。 */
  fieldId: string
  /** 长度约束（缺省不约束；来自客户端 Form Schema 的 max_length）。 */
  maxLength?: number
  /** 数据类型（缺省不约束；可解析性口径同 FormFieldData）。 */
  dataType?: 'string' | 'number' | 'date' | 'boolean'
  /** 是否生成性字段（缺省不约束；影响服务端提示口径）。 */
  generative?: boolean
}

/** 触发字段草稿输入（客户端字段名；request 域发送时映射为服务端 snake_case）。 */
export interface TriggerFieldDraftRequest {
  taskId: string
  /** 来源材料受控副本（analyzed 后服务端零留存，草稿材料需一次性重传过境）。 */
  files: TaskFileUploadEntry[]
  /** 声明约束（multipart request 表单域，序列化为冻结 JSON 串）。 */
  request: FieldDraftDeclaration
}

/**
 * POST /api/tasks/{id}/field-draft 202 受理载荷（映射后；风险字段 AI 草稿批次）。
 * 形状与 shared 契约的 fieldDraftTriggerAckSchema 兼容（real 链路两远端字段必有）：
 * requestId 供草稿泵绑定流防错接（首条 meta 比对），streamPath 直交 openEventStream。
 */
export interface RemoteFieldDraftAccepted {
  fieldId: string
  requestId: string
  streamPath: string
}

/** resume 上送的单字段终值事实（客户端字段名；发送时映射为服务端 snake_case 最小字段集）。 */
export interface ResumeFieldSubmission {
  fieldId: string
  /** 审核动作四值枚举（由 reviewDecisionInputSchema 的 action 同源推导，双处不漂移）。 */
  action: ReviewDecisionInput['action']
  /** 字段终值（keep_empty 等无终值动作缺省；长度上限由 submitReview 侧契约收口）。 */
  finalValue?: string
  /** 用户是否人工修改过该字段（与 submitReview 落库的 user_modified 同口径回传）。 */
  userModified: boolean
}

/** 输出产物事实（审计锚点）：客户端已写入的输出文件名与内容指纹，服务端只留痕不重写。 */
export interface ResumeOutputFact {
  fileName: string
  contentHash: string
}

/** resume 请求体（taskId 走路径参数不入 body；多余键由服务端 extra=forbid 拒绝）。 */
export interface ResumeTaskRequest {
  /** 必须等于任务当前 analysis_version（不一致 409 TASK_INVALID_STATE）。 */
  analysisVersion: number
  /** 字段集合须与该版本 analyzed 检查点决策一致（不一致 400 INVALID_REQUEST）。 */
  fields: ResumeFieldSubmission[]
  output: ResumeOutputFact
}

/** POST /api/tasks/{id}/resume 成功载荷（映射后；幂等重发与 completed 再确认同形状）。 */
export interface RemoteResumeAccepted {
  taskId: string
  /** 服务端冻结字面量 'completed'（resume 即远程任务收口终点）。 */
  status: 'completed'
  analysisVersion: number
}

/** 任务域 API 对外形状。 */
export interface TaskApi {
  /** POST /api/tasks：创建远程任务并固定 Provider Binding。 */
  createTask(input: CreateRemoteTaskInput): Promise<RemoteTaskCreated>
  /** POST /api/tasks/{id}/files：整批上传任务来源文件（multipart，任一失败整批拒绝）。 */
  uploadTaskFiles(request: { taskId: string; files: TaskFileUploadEntry[] }): Promise<{
    taskId: string
    status: string
    fileCount: number
  }>
  /**
   * POST /api/tasks/{id}/generate（SSE 流式改造批次）：触发异步生成，202 受理即返回。
   * 正文经 streamPath 指向的 SSE 事件流推送（done 事件携带与旧同步响应同构的载荷）。
   */
  triggerGeneration(request: { taskId: string; prompt: string }): Promise<RemoteGenerationAccepted>
  /**
   * POST /api/tasks/{id}/analyze（阶段 6 填表接入）：提交 Form Schema 与来源声明，
   * 202 受理即返回；决策正文经 streamPath 指向的 SSE 事件流以 done 事件推送。
   */
  triggerAnalysis(request: TriggerAnalysisRequest): Promise<RemoteAnalysisAccepted>
  /**
   * POST /api/tasks/{id}/field-draft（风险字段 AI 草稿批次）：multipart 重传来源
   * 材料 + 声明约束，202 受理即返回；草稿正文经 streamPath 指向的 SSE 事件流以
   * delta/done 推送（订阅由服务层草稿泵完成，本方法不自带订阅出口）。
   */
  triggerFieldDraft(request: TriggerFieldDraftRequest): Promise<RemoteFieldDraftAccepted>
  /**
   * POST /api/tasks/{id}/resume（阶段 7 人工审核确认）：上送字段终值最小字段集与
   * 输出产物事实，服务端对 analyzed 检查点复核后收口为 completed；200 同步载荷经
   * 冻结 schema 解析（409/400 失败信封按错误映射注释区登记的直传口径穿透）。
   */
  resumeTask(taskId: string, request: ResumeTaskRequest): Promise<RemoteResumeAccepted>
  /** GET /api/tasks/{id}：查询远端任务状态（脱敏视图，绑定四元组随载荷返回）。 */
  getTaskStatus(taskId: string): Promise<RemoteTaskStatus>
  /** POST /api/tasks/{id}/cancel：取消远端调用并触发临时文件清理。 */
  cancelTask(taskId: string): Promise<{ taskId: string; status: string }>
}

export interface TaskApiOptions {
  client: BackendClient
}

// ===== 服务端载荷 Schema（与 backend/src/api/tasks/schema 冻结模型逐字段对齐） =====

// 阶段 6 填表分析双端冻结常量（单一事实源在后端，客户端按冻结值原样提交/复核）：
// - 模型输出 Schema 版本：backend analysis.py ANALYSIS_OUTPUT_SCHEMA_VERSION；
// - Form Schema 结构版本：backend FormSchemaData.schema_version 冻结值（计划 §4 裁决 8，
//   契约 FormSchema 本身不携带版本字段，提交时由此常量注入）。
const ANALYSIS_OUTPUT_SCHEMA_VERSION = 'analysis-output-v1'
const FORM_SCHEMA_VERSION = 'form-schema-v1'

const providerBindingDataSchema = z
  .object({
    provider_id: z.string().min(1),
    model_id: z.string().min(1),
    adapter_version: z.string().min(1),
    capability_version: z.string().min(1)
  })
  .strict()

const remoteTaskTypeSchema = z.enum(['form_fill', 'generate'])

const taskCreatedDataSchema = z
  .object({
    task_id: z.string().min(1),
    client_task_id: z.string().min(1),
    status: z.string().min(1),
    task_type: remoteTaskTypeSchema,
    analysis_version: z.number().int().positive(),
    file_set_hash: z.string().length(64),
    prompt_hash: z.string().length(64).nullable(),
    provider_binding: providerBindingDataSchema,
    idempotent: z.boolean(),
    created_at: z.string().min(1)
  })
  .strict()

const filesUploadedDataSchema = z
  .object({
    task_id: z.string().min(1),
    status: z.string().min(1),
    file_count: z.number().int().positive(),
    files: z
      .array(
        z
          .object({
            file_name: z.string().min(1),
            mime_type: z.string().min(1),
            size_bytes: z.number().int().nonnegative(),
            content_hash: z.string().length(64)
          })
          .strict()
      )
      .min(1)
  })
  .strict()

const taskStatusDataSchema = z
  .object({
    task_id: z.string().min(1),
    client_task_id: z.string().min(1),
    status: z.string().min(1),
    task_type: remoteTaskTypeSchema,
    analysis_version: z.number().int().positive(),
    error_code: z.string().min(1).nullable(),
    prompt_hash: z.string().length(64).nullable(),
    file_set_hash: z.string().length(64),
    provider_binding: providerBindingDataSchema,
    created_at: z.string().min(1),
    updated_at: z.string().min(1),
    // 阶段 6 恢复通道：analyzed 填表任务携带决策快照（其余状态/生成任务缺省）；
    // 复用 generation-stream 已导出的冻结 schema，不在此重复定义。
    analysis_result: analysisResultDataSchema.optional(),
    // 阶段 8 临时文件台账：存在登记行时服务端附加 temporary_files（脱敏最小集，
    // 无登记行省略该键）；expires_at 为北京墙钟 ISO 字符串（见映射处偏移归一注释）。
    temporary_files: z
      .array(
        z
          .object({
            file_name: z.string().min(1),
            is_target: z.boolean(),
            cleanup_status: z.enum(['pending', 'deleted', 'expired', 'failed']),
            expires_at: z.string().min(1)
          })
          .strict()
      )
      .optional()
  })
  .strict()

const taskCancelledDataSchema = z
  .object({ task_id: z.string().min(1), status: z.string().min(1) })
  .strict()

// ===== 错误码映射表（服务端 error.code → 客户端既有错误码） =====
//
// 沿用客户端字符串错误码模式（不建集中枚举）：服务端码能直传的直传（语义一致，
// 如 PROVIDER_TIMEOUT / AUTH_REQUIRED / TASK_INVALID_STATE），语义在客户端另有
// 既有码的按下表归一；retryable 取客户端码的语义（与 task-state 的
// RETRYABLE_ERROR_CODES 表一致，保证持久化读回的 retryable 还原口径不漂移）。
// 映射关系已在 shared/errors.ts 注释登记。
//
// 阶段 6 analyze 受理层错误码处理口径（本注释为 task-api 侧登记处）：
// - TARGET_FILE_REQUIRED / SOURCE_FILE_REQUIRED：目标表/来源声明级文件问题 →
//   归一 TASK_FILE_READ_FAILED（retryable，与 FILE_* 同族；重试语义 = 补齐或
//   更换文件后重新准备并整批重传，服务端 400 不可重试但客户端归一后按族语义置 true）；
// - FORM_SCHEMA_INVALID：Form Schema/声明/版本非法——客户端本地构建产物缺陷，
//   不入映射表直传原码（语义清晰、无需客户端既有码兜底，未命中映射表原样返回
//   是既有行为）。
// - PROVIDER_INVALID_OUTPUT：直传原码【用户实测反馈 2026-09-06】——旧映射到
//   GENERATION_OUTPUT_INVALID 是阶段 5 生成语境产物，阶段 6 起分析失败也走该码，
//   显示生成码会误导；服务端码自明（模型输出未过校验），retryable 随服务端信封
//   （校验器违规 502 retryable=true，同输入可重试）。
//
// 风险字段 AI 草稿批次（2026-09-06，field-draft 受理层错误码处理口径登记）：
// 零新增行，既有表已全覆盖——
// - 409 TASK_INVALID_STATE（details.reason=field_draft_in_progress，异字段并发
//   仲裁）：按既有口径直传原码（语义一致，服务端 retryable=false 如实保留）；
// - FILE_UNSUPPORTED / FILE_UNREADABLE（含 file_count_exceeded / 超总量 reason，
//   服务端复用同一码族）：命中既有行归一 TASK_FILE_READ_FAILED；
// - PROVIDER_TIMEOUT / PROVIDER_INVALID_OUTPUT：直传原码（草稿执行段错误经
//   SSE error 事件推送，不走本触发响应）。
//
// 阶段 7 人工审核 resume 受理层错误码处理口径（2026-09-06，task-api 侧登记处）：
// 零新增映射行——resume 的两枚失败码均属 shared/errors.ts 已登记的直传名单，且
// 服务端 message 已带可读原因，审核页确认失败时直接展示该 message 即满足语义：
// - 409 TASK_INVALID_STATE（状态非 analyzed|completed / analysis_version 不一致 /
//   generate 任务 resume）：直传原码，retryable 如实随服务端信封；
// - 400 INVALID_REQUEST（details.reason=fields_mismatch，上送字段集合与该版本
//   analyzed 检查点不一致）：直传原码——该失败意味着客户端决策快照与服务端漂移
//   （如分析已重跑出新版本），映射成客户端既有码不会更友好，消费路径是页面按
//   服务端 message 提示后引导重新拉取决策再确认。
const REMOTE_ERROR_MAPPINGS: Readonly<Record<string, { code: string; retryable: boolean }>> = {
  // 文件级适配/读取失败（服务端 FILE_* / 容量无法精算）→ 客户端来源读取失败
  FILE_UNSUPPORTED: { code: 'TASK_FILE_READ_FAILED', retryable: true },
  FILE_UNREADABLE: { code: 'TASK_FILE_READ_FAILED', retryable: true },
  CONTEXT_CHECK_FAILED: { code: 'TASK_FILE_READ_FAILED', retryable: true },
  // analyze 受理层文件级缺失（目标表缺失/非 xlsx、来源声明不对应）→ 来源读取失败族
  TARGET_FILE_REQUIRED: { code: 'TASK_FILE_READ_FAILED', retryable: true },
  SOURCE_FILE_REQUIRED: { code: 'TASK_FILE_READ_FAILED', retryable: true },
  // 会话过期：客户端历史码为 AUTH_TOKEN_EXPIRED（与服务端 TOKEN_EXPIRED 同语义）
  TOKEN_EXPIRED: { code: 'AUTH_TOKEN_EXPIRED', retryable: false }
}

/**
 * 服务端错误 → 客户端错误归一【阶段 5 步骤 10】：
 * - 非结构化异常先经 normalizeEasyFillError 收敛；
 * - 命中映射表的码替换为客户端既有码（message/details 原样保留，服务端文案如实）；
 * - 未命中的码（含传输层 BACKEND_* 与服务端直传码）原样返回。
 */
export function mapRemoteTaskError(error: unknown): EasyFillError {
  const normalized = normalizeEasyFillError(error)
  const mapping = REMOTE_ERROR_MAPPINGS[normalized.code]
  if (!mapping) return normalized
  return { ...normalized, code: mapping.code, retryable: mapping.retryable }
}

// ===== analysis_result 映射（服务端 snake_case → 客户端 FieldDecision 契约形状） =====
// 口径：null 与 undefined 统一收敛为缺省键（客户端契约字段多为 optional 且不可空）；
// 服务端已先经 analysisResultDataSchema（generation-stream 冻结 schema）校验。

/** 来源定位映射：仅 line_start/line_end 需改名，其余键名双端一致原样保留。 */
function mapSourceLocation(location: AnalysisSourceLocation): SourceLocation {
  const { line_start, line_end, ...rest } = location
  return {
    ...rest,
    ...(line_start !== undefined ? { lineStart: line_start } : {}),
    ...(line_end !== undefined ? { lineEnd: line_end } : {})
  }
}

/** 来源引用映射：source_id/file_name 改名，定位与摘录为 null/缺省时键整体省略。 */
function mapSourceReference(ref: AnalysisSourceReference): SourceReference {
  return {
    sourceId: ref.source_id,
    fileName: ref.file_name,
    ...(ref.location != null ? { location: mapSourceLocation(ref.location) } : {}),
    ...(ref.excerpt != null ? { excerpt: ref.excerpt } : {})
  }
}

/**
 * 服务端决策条目 → 客户端 FieldDecision：四状态字面量双端一致直传；映射产物
 * 逐条经 fieldDecisionSchema 复核——坏数据整体抛出（契约边界宁拒不脏，
 * 与既有 parse 风格一致），不产出半映射决策。
 */
function mapAnalysisDecision(decision: AnalysisFieldDecision): FieldDecision {
  return fieldDecisionSchema.parse({
    fieldId: decision.field_id,
    label: decision.label,
    required: decision.required,
    status: decision.status,
    ...(decision.proposed_value != null ? { proposedValue: decision.proposed_value } : {}),
    // Confirmed 即"已确认可直接写入"：分析产出的 proposed_value 同时就是终值
    // （与 mock 引擎 buildDecisions 的 finalValue 口径对齐——否则审核页的必填
    // 非空门禁会把所有 Confirmed 必填字段误判为"仍为空"而阻断确认）。
    ...(decision.status === 'Confirmed' && decision.proposed_value != null
      ? { finalValue: decision.proposed_value }
      : {}),
    ...(decision.reason != null ? { reason: decision.reason } : {}),
    candidates: decision.candidates.map((candidate) => ({
      value: candidate.value,
      sources: candidate.sources.map(mapSourceReference),
      ...(candidate.confidence != null ? { confidence: candidate.confidence } : {})
    })),
    ...(decision.alternatives != null
      ? {
          alternatives: decision.alternatives.map((alternative) => ({
            value: alternative.value,
            sources: alternative.sources.map(mapSourceReference)
          }))
        }
      : {}),
    ...(decision.sources != null ? { sources: decision.sources.map(mapSourceReference) } : {}),
    userModified: decision.user_modified,
    requiresReview: decision.requires_review
  })
}

/**
 * analysis_result 整体映射：task_id/analysis_version 改名，status 字面量直传。
 * 导出供 easyfill-service 复用【阶段 6 步骤 11】：SSE done 事件的 result 与 GET
 * analysis_result 是同一 snake_case 冻结形状（AnalysisResultData），映射逻辑单一
 * 出口，不在编排层复制一份。
 */
export function mapAnalysisResult(result: AnalysisResultData): RemoteAnalysisResult {
  return {
    taskId: result.task_id,
    status: result.status,
    analysisVersion: result.analysis_version,
    fields: result.fields.map(mapAnalysisDecision)
  }
}

/**
 * 服务端临时文件摘要的传输形状（taskStatusDataSchema.temporary_files 元素）。
 * 独立于冻结契约声明 snake_case 线上形态，映射产物直接满足
 * providerTemporaryFileSummarySchema（expiresAt 需带偏移的 ISO 形态）。
 */
interface TemporaryFileSummaryData {
  file_name: string
  is_target: boolean
  cleanup_status: 'pending' | 'deleted' | 'expired' | 'failed'
  expires_at: string
}

/**
 * temporary_files 条目映射【阶段 8 步骤 3】：snake_case → 契约 camelCase。
 * expires_at 偏移归一：服务端以北京墙钟 naive 落库（backend models.beijing_now，
 * isoformat() 不带时区段），而客户端契约要求带偏移的 ISO 字符串——补 '+08:00'
 * 是把既知的北京墙钟语义显式化（与客户端 nowCstIso 同口径），不是猜测性改写；
 * 若服务端将来改发带偏移/Z 的形态则原样透传。
 */
function mapTemporaryFileSummary(summary: TemporaryFileSummaryData): ProviderTemporaryFileSummary {
  const hasOffset = summary.expires_at.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(summary.expires_at)
  return {
    fileName: summary.file_name,
    isTarget: summary.is_target,
    cleanupStatus: summary.cleanup_status,
    expiresAt: hasOffset ? summary.expires_at : `${summary.expires_at}+08:00`
  }
}

/** 任务 ID 与路径拼接：仅接受任务域 ID 字符形态，杜绝路径注入。 */
function taskPath(taskId: string, suffix: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(taskId)) {
    throw createEasyFillError('INVALID_INPUT', '任务 ID 含非法字符', false)
  }
  return `/api/tasks/${taskId}${suffix}`
}

export function createTaskApi(options: TaskApiOptions): TaskApi {
  const { client } = options
  return {
    async createTask(input: CreateRemoteTaskInput): Promise<RemoteTaskCreated> {
      const data = await client.request<unknown>('/api/tasks', {
        method: 'POST',
        body: JSON.stringify({
          client_task_id: input.clientTaskId,
          task_type: input.taskType,
          file_set_hash: input.fileSetHash,
          ...(input.prompt !== undefined ? { prompt: input.prompt } : {})
        })
      })
      const parsed = taskCreatedDataSchema.parse(data)
      return {
        taskId: parsed.task_id,
        idempotent: parsed.idempotent,
        status: parsed.status,
        analysisVersion: parsed.analysis_version,
        providerBinding: {
          providerId: parsed.provider_binding.provider_id,
          modelId: parsed.provider_binding.model_id,
          adapterVersion: parsed.provider_binding.adapter_version,
          capabilityVersion: parsed.provider_binding.capability_version
        }
      }
    },

    async uploadTaskFiles(request: {
      taskId: string
      files: TaskFileUploadEntry[]
    }): Promise<{ taskId: string; status: string; fileCount: number }> {
      // multipart 组装：由 Main 读取受控副本字节流；Content-Type 交由 fetch 生成
      // （含随机 boundary），手工设置会破坏分片格式。
      const form = new FormData()
      for (const file of request.files) {
        const bytes = await readFile(file.absolutePath)
        form.append(
          'files',
          new Blob([new Uint8Array(bytes)], { type: file.mimeType }),
          file.fileName
        )
      }
      const data = await client.request<unknown>(taskPath(request.taskId, '/files'), {
        method: 'POST',
        body: form
      })
      const parsed = filesUploadedDataSchema.parse(data)
      return { taskId: parsed.task_id, status: parsed.status, fileCount: parsed.file_count }
    },

    async triggerGeneration(request: {
      taskId: string
      prompt: string
    }): Promise<RemoteGenerationAccepted> {
      // 服务端不保存提示词原文：触发必须重新提交原文（按创建时指纹比对一致性）；
      // 响应语义为 202 受理载荷（generation-stream 契约冻结 schema），产物正文
      // 改由 streamPath 指向的 SSE 事件流推送（done 事件携带）。
      const data = await client.request<unknown>(taskPath(request.taskId, '/generate'), {
        method: 'POST',
        body: JSON.stringify({ prompt: request.prompt })
      })
      const parsed = generationAcceptedDataSchema.parse(data)
      return {
        taskId: parsed.task_id,
        status: parsed.status,
        streamPath: parsed.stream_path,
        analysisVersion: parsed.analysis_version
      }
    },

    async triggerAnalysis(request: TriggerAnalysisRequest): Promise<RemoteAnalysisAccepted> {
      // 请求体冻结口径（backend AnalyzeTriggerData，extra=forbid）：客户端 Form
      // Schema 以 snake_case 整体声明提交（契约的 taskId 不上送；schema_version
      // 与 output_schema_version 由双端冻结常量注入，服务端原样复核一致性）；
      // prompt 原文不落服务端任何表/日志，触发时重新提交（缺省或空串键整体省略）。
      const data = await client.request<unknown>(taskPath(request.taskId, '/analyze'), {
        method: 'POST',
        body: JSON.stringify({
          form_schema: {
            workbook_name: request.formSchema.workbookName,
            schema_version: FORM_SCHEMA_VERSION,
            fields: request.formSchema.fields.map((field) => ({
              id: field.id,
              label: field.label,
              ...(field.semanticType !== undefined ? { semantic_type: field.semanticType } : {}),
              sheet: field.sheet,
              target_range: field.targetRange,
              data_type: field.dataType,
              required: field.required,
              ...(field.maxLength !== undefined ? { max_length: field.maxLength } : {}),
              ...(field.format !== undefined ? { format: field.format } : {}),
              ...(field.existingValue !== undefined ? { existing_value: field.existingValue } : {}),
              generative: field.generative
            })),
            unrecognized_regions: request.formSchema.unrecognizedRegions.map((region) => ({
              sheet: region.sheet,
              range: region.range,
              reason: region.reason
            }))
          },
          target_file_name: request.targetFileName,
          sources: request.sources.map((source) => ({
            source_id: source.sourceId,
            file_name: source.fileName
          })),
          ...(request.prompt !== undefined && request.prompt !== ''
            ? { prompt: request.prompt }
            : {}),
          output_schema_version: ANALYSIS_OUTPUT_SCHEMA_VERSION
        })
      })
      // 202 受理载荷复用 generation-stream 已导出的冻结 schema（不重复定义）。
      const parsed = analysisAcceptedDataSchema.parse(data)
      return {
        taskId: parsed.task_id,
        status: parsed.status,
        streamPath: parsed.stream_path,
        analysisVersion: parsed.analysis_version
      }
    },

    async triggerFieldDraft(request: TriggerFieldDraftRequest): Promise<RemoteFieldDraftAccepted> {
      // multipart 组装沿用 uploadTaskFiles 范式：files 多文件部件由 Main 读取受控
      // 副本字节流（Content-Type 交由 fetch 生成随机 boundary）；request 表单域为
      // 冻结 JSON 串——可选约束缺省时键整体省略（与 analyze 请求体口径一致），
      // 服务端 extra=forbid 会拒绝多余键，杜绝半约束脏提交。
      const form = new FormData()
      for (const file of request.files) {
        const bytes = await readFile(file.absolutePath)
        form.append(
          'files',
          new Blob([new Uint8Array(bytes)], { type: file.mimeType }),
          file.fileName
        )
      }
      form.append(
        'request',
        JSON.stringify({
          field_id: request.request.fieldId,
          ...(request.request.maxLength !== undefined
            ? { max_length: request.request.maxLength }
            : {}),
          ...(request.request.dataType !== undefined
            ? { data_type: request.request.dataType }
            : {}),
          ...(request.request.generative !== undefined
            ? { generative: request.request.generative }
            : {})
        })
      )
      // 202 受理与 generate/analyze 同口径：BackendClient.request 对 2xx 成功信封
      // 无特殊化（response.ok 覆盖 202、不进重试），失败信封照常归一为 EasyFillError
      // 交由服务层 mapRemoteTaskError 查表；草稿正文不在本响应内（SSE 流推送）。
      const data = await client.request<unknown>(taskPath(request.taskId, '/field-draft'), {
        method: 'POST',
        body: form
      })
      // 202 受理载荷复用 generation-stream 已导出的冻结 schema（不重复定义）；
      // 幂等重复触发（同字段在跑）由服务端返回同一载荷，本层不做区分。
      const parsed = fieldDraftAcceptedDataSchema.parse(data)
      return {
        fieldId: parsed.field_id,
        requestId: parsed.request_id,
        streamPath: parsed.stream_path
      }
    },

    async resumeTask(taskId: string, request: ResumeTaskRequest): Promise<RemoteResumeAccepted> {
      // 请求体冻结口径（backend resume.py，extra=forbid）：fields 只上送最小字段集
      // （field_id/action/final_value?/user_modified）——label/candidates/sources 等
      // 展示事实服务端可从 analyzed 检查点自取，上送即扩大自述漂移面；final_value
      // 缺省时键整体省略（keep_empty 无终值，不发空字符串）；output 为客户端已写入
      // 的产物事实（文件名 + 内容指纹，审计锚点），服务端不复核重写。
      const data = await client.request<unknown>(taskPath(taskId, '/resume'), {
        method: 'POST',
        body: JSON.stringify({
          analysis_version: request.analysisVersion,
          fields: request.fields.map((field) => ({
            field_id: field.fieldId,
            action: field.action,
            ...(field.finalValue !== undefined ? { final_value: field.finalValue } : {}),
            user_modified: field.userModified
          })),
          output: {
            file_name: request.output.fileName,
            content_hash: request.output.contentHash
          }
        })
      })
      // 200 同步收口载荷：复用 shared 契约冻结 schema（不重复定义），坏载荷整体抛出，
      // 不产出半映射结果；status 冻结字面量 'completed' 直传映射。
      const parsed = resumeAcceptedDataSchema.parse(data)
      return {
        taskId: parsed.task_id,
        status: parsed.status,
        analysisVersion: parsed.analysis_version
      }
    },

    async getTaskStatus(taskId: string): Promise<RemoteTaskStatus> {
      const data = await client.request<unknown>(taskPath(taskId, ''))
      const parsed = taskStatusDataSchema.parse(data)
      return {
        taskId: parsed.task_id,
        status: parsed.status,
        taskType: parsed.task_type,
        analysisVersion: parsed.analysis_version,
        errorCode: parsed.error_code,
        providerBinding: {
          providerId: parsed.provider_binding.provider_id,
          modelId: parsed.provider_binding.model_id,
          adapterVersion: parsed.provider_binding.adapter_version,
          capabilityVersion: parsed.provider_binding.capability_version
        },
        // 阶段 6 恢复通道：仅 analyzed 填表任务携带决策快照，缺省时键整体省略。
        ...(parsed.analysis_result !== undefined
          ? { analysisResult: mapAnalysisResult(parsed.analysis_result) }
          : {}),
        // 阶段 8 清理摘要：仅存在登记行时携带，缺省时键整体省略（无行 ≠ 查询失败，
        // 消费方按"远端无临时文件"呈现空数组，与降级 null 语义区分）。
        ...(parsed.temporary_files !== undefined
          ? { temporaryFiles: parsed.temporary_files.map(mapTemporaryFileSummary) }
          : {})
      }
    },

    async cancelTask(taskId: string): Promise<{ taskId: string; status: string }> {
      const data = await client.request<unknown>(taskPath(taskId, '/cancel'), {
        method: 'POST'
      })
      const parsed = taskCancelledDataSchema.parse(data)
      return { taskId: parsed.task_id, status: parsed.status }
    }
  }
}
