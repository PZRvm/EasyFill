import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import type { ContextBudget } from '@shared/contracts/task'
import { createEasyFillError, normalizeEasyFillError, type EasyFillError } from '@shared/errors'
import { nowCstIso } from '../database'
import type { BackendClient } from '../services/backend-client/client'

// 任务域客户端封装【阶段 5 步骤 9 传输封装 / 步骤 10 契约对表与映射层】：
// 六个生成链路端点（创建 / 整批上传 / 容量复核 / 生成触发 / 状态查询 / 取消）的
// 传输封装 + 服务端 snake_case 载荷到客户端 camelCase 契约的映射。
//
// 映射层边界（计划步骤 10 冻结）：budget 的 snake_case → ContextBudget 映射与
// 服务端错误码 → 客户端错误码映射只允许在本文件（main/apis）内做，
// shared/contracts 保持冻结不动。
//
// 请求契约按后端 api/tasks/schema（步骤 4/8 冻结口径）：
// - 创建请求体只携带 client_task_id / task_type / file_set_hash / prompt 四键
//   （extra=forbid，多余键 400）；prompt 原文服务端 trim 后只落 prompt_hash；
// - 上传走 multipart/form-data（files 字段），由 Main 读取任务目录内受控副本字节组装；
// - 生成请求体必须重新提交 prompt 原文（服务端不存原文，按指纹比对一致性）。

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
}

/** POST /api/tasks/{id}/generate 成功载荷（映射后）。 */
export interface RemoteGenerationResult {
  taskId: string
  status: string
  analysisVersion: number
  /** 产物 Markdown 正文（仅经响应返回，服务端不留档）。 */
  markdown: string
  artifactMeta: { artifactType: 'markdown'; contentHash: string; characterCount: number }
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
   * POST /api/tasks/{id}/capacity-check：服务端精算并把 snake_case 预算映射为
   * 客户端 ContextBudget（binding 为预算展示所需的四元组，经 getTaskStatus 取得）。
   * 容量超限（422 CONTEXT_CAPACITY_EXCEEDED）同样返回映射后的 exceeded 预算
   * （沿用客户端"超限预算 + 阻断原因"既有语义），不抛错。
   */
  checkCapacity(request: { taskId: string; binding: RemoteProviderBinding }): Promise<ContextBudget>
  /** POST /api/tasks/{id}/generate：触发同步生成，Markdown 产物经响应返回。 */
  generate(request: { taskId: string; prompt: string }): Promise<RemoteGenerationResult>
  /** GET /api/tasks/{id}：查询远端任务状态（脱敏视图，绑定四元组随载荷返回）。 */
  getTaskStatus(taskId: string): Promise<RemoteTaskStatus>
  /** POST /api/tasks/{id}/cancel：取消远端调用并触发临时文件清理。 */
  cancelTask(taskId: string): Promise<{ taskId: string; status: string }>
}

export interface TaskApiOptions {
  client: BackendClient
}

// ===== 服务端载荷 Schema（与 backend/src/api/tasks/schema 冻结模型逐字段对齐） =====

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

/** 服务端 CapacityBudget（步骤 6 冻结，全 snake_case + extra=forbid）。 */
const capacityBudgetDataSchema = z
  .object({
    files: z.array(
      z
        .object({
          file_name: z.string().min(1),
          content_hash: z.string().min(1),
          character_count: z.number().int().nonnegative(),
          estimated_tokens: z.number().int().nonnegative()
        })
        .strict()
    ),
    file_count: z.number().int().nonnegative(),
    total_input_tokens: z.number().int().nonnegative(),
    reserved_output_tokens: z.number().int().nonnegative(),
    safety_margin_tokens: z.number().int().nonnegative(),
    context_limit_tokens: z.number().int().positive(),
    total_required_tokens: z.number().int().nonnegative(),
    remaining_tokens: z.number().int(),
    passed: z.boolean()
  })
  .strict()

const generationResultDataSchema = z
  .object({
    task_id: z.string().min(1),
    status: z.string().min(1),
    analysis_version: z.number().int().positive(),
    markdown: z.string().min(1),
    artifact_meta: z
      .object({
        artifact_type: z.literal('markdown'),
        content_hash: z.string().length(64),
        character_count: z.number().int().positive()
      })
      .strict()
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
    updated_at: z.string().min(1)
  })
  .strict()

const taskCancelledDataSchema = z
  .object({ task_id: z.string().min(1), status: z.string().min(1) })
  .strict()

// ===== 错误码映射表（服务端 error.code → 客户端既有错误码） =====
//
// 沿用客户端字符串错误码模式（不建集中枚举）：服务端码能直传的直传（语义一致，
// 如 PROVIDER_TIMEOUT / AUTH_REQUIRED / TASK_INVALID_STATE），语义在客户端另有
// 既有码的按下表归一；retryable 取客户端码的语义（与 analysis-mock-engine 的
// RETRYABLE_ERROR_CODES 表一致，保证持久化读回的 retryable 还原口径不漂移）。
// 映射关系已在 shared/errors.ts 注释登记。
const REMOTE_ERROR_MAPPINGS: Readonly<Record<string, { code: string; retryable: boolean }>> = {
  // 模型输出未过校验 → 客户端生成产物无效（生成步骤失败，同输入可重试）
  PROVIDER_INVALID_OUTPUT: { code: 'GENERATION_OUTPUT_INVALID', retryable: true },
  // 文件级适配/读取失败（服务端 FILE_* / 容量无法精算）→ 客户端来源读取失败
  FILE_UNSUPPORTED: { code: 'TASK_FILE_READ_FAILED', retryable: true },
  FILE_UNREADABLE: { code: 'TASK_FILE_READ_FAILED', retryable: true },
  CONTEXT_CHECK_FAILED: { code: 'TASK_FILE_READ_FAILED', retryable: true },
  // 生成阶段的容量拒绝（容量阶段已前置拦截，此处属意外路径）→ 客户端容量拒绝码
  CONTEXT_CAPACITY_EXCEEDED: { code: 'PROVIDER_CONTEXT_REJECTED', retryable: true },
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

// ===== 预算映射（snake_case CapacityBudget → 客户端 camelCase ContextBudget） =====

/** 映射所需的非负整数键集合（422 超限 details 与成功载荷同形，见后端 _capacity_exceeded_details）。 */
interface BudgetNumbers {
  totalInputTokens: number
  reservedOutputTokens: number
  safetyMarginTokens: number
  totalRequiredTokens: number
  contextLimitTokens: number
}

/** 服务端载荷键 → 客户端字段的一一映射（estimatedInput=总输入，providerLimit=上限）。 */
function toContextBudget(
  numbers: BudgetNumbers,
  binding: RemoteProviderBinding,
  passed: boolean,
  blockingReasons: string[],
  checkedAt: string
): ContextBudget {
  return {
    providerId: binding.providerId,
    modelId: binding.modelId,
    capabilityVersion: binding.capabilityVersion,
    providerLimit: numbers.contextLimitTokens,
    estimatedInput: numbers.totalInputTokens,
    reservedOutput: numbers.reservedOutputTokens,
    safetyMargin: numbers.safetyMarginTokens,
    estimatedTotal: numbers.totalRequiredTokens,
    status: passed ? 'fits' : 'exceeded',
    checkedAt,
    blockingReasons
  }
}

/**
 * 容量超限（422）错误 → exceeded ContextBudget：
 * 服务端超限不走成功载荷，预算数字在 error.details（全数字键，与成功载荷同形，
 * 见后端 _capacity_exceeded_details）；缺失必需键视为不可信错误，原样抛回。
 */
function exceededBudgetFromError(
  error: EasyFillError,
  binding: RemoteProviderBinding,
  checkedAt: string
): ContextBudget {
  const details = error.details ?? {}
  const read = (key: string): number | null => {
    const value = details[key]
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
  }
  const totalInputTokens = read('total_input_tokens')
  const reservedOutputTokens = read('reserved_output_tokens')
  const safetyMarginTokens = read('safety_margin_tokens')
  const totalRequiredTokens = read('total_required_tokens')
  const contextLimitTokens = read('context_limit_tokens')
  if (
    totalInputTokens === null ||
    reservedOutputTokens === null ||
    safetyMarginTokens === null ||
    totalRequiredTokens === null ||
    contextLimitTokens === null
  ) {
    // details 形状异常：不能编造预算数字，按原错误上抛（交由上层映射为任务失败态）
    throw error
  }
  return toContextBudget(
    {
      totalInputTokens,
      reservedOutputTokens,
      safetyMarginTokens,
      totalRequiredTokens,
      contextLimitTokens
    },
    binding,
    false,
    // 阻断原因使用服务端固定文案（如实转述，不额外编造）
    [error.message],
    checkedAt
  )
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

    async checkCapacity(request: {
      taskId: string
      binding: RemoteProviderBinding
    }): Promise<ContextBudget> {
      try {
        const data = await client.request<unknown>(taskPath(request.taskId, '/capacity-check'), {
          method: 'POST'
        })
        const parsed = capacityBudgetDataSchema.parse(data)
        // passed=true 的预算恒有 blockingReasons=[]；超限走下方 422 分支
        return toContextBudget(
          {
            totalInputTokens: parsed.total_input_tokens,
            reservedOutputTokens: parsed.reserved_output_tokens,
            safetyMarginTokens: parsed.safety_margin_tokens,
            totalRequiredTokens: parsed.total_required_tokens,
            contextLimitTokens: parsed.context_limit_tokens
          },
          request.binding,
          parsed.passed,
          [],
          nowCstIso()
        )
      } catch (error) {
        // 容量超限不是异常态：服务端 422 携带同形数字预算，映射为客户端
        // "超限预算 + 阻断原因"（既有 UI 分段展示语义），其余错误按映射表抛回。
        if (
          typeof error === 'object' &&
          error !== null &&
          (error as { code?: unknown }).code === 'CONTEXT_CAPACITY_EXCEEDED'
        ) {
          return exceededBudgetFromError(
            normalizeEasyFillError(error),
            request.binding,
            nowCstIso()
          )
        }
        throw mapRemoteTaskError(error)
      }
    },

    async generate(request: { taskId: string; prompt: string }): Promise<RemoteGenerationResult> {
      // 服务端不保存提示词原文：生成必须重新提交原文（按创建时指纹比对一致性）
      const data = await client.request<unknown>(taskPath(request.taskId, '/generate'), {
        method: 'POST',
        body: JSON.stringify({ prompt: request.prompt })
      })
      const parsed = generationResultDataSchema.parse(data)
      return {
        taskId: parsed.task_id,
        status: parsed.status,
        analysisVersion: parsed.analysis_version,
        markdown: parsed.markdown,
        artifactMeta: {
          artifactType: parsed.artifact_meta.artifact_type,
          contentHash: parsed.artifact_meta.content_hash,
          characterCount: parsed.artifact_meta.character_count
        }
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
        }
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
