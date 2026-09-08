import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { type Dirent, existsSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { appendFile, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join, posix } from 'node:path'
import type { LoginInput, RegisterInput, Session } from '@shared/contracts/auth'
import type { ProviderDescriptor } from '@shared/contracts/provider'
import type { AppSettings, AppSettingsUpdateInput } from '@shared/contracts/settings'
import { appSettingsUpdateInputSchema } from '@shared/contracts/settings'
import type { StartupCheckResult, StartupServiceStatus } from '@shared/contracts/startup'
import type { SystemDiagnostics } from '@shared/contracts/system'
import type {
  CleanupSummary,
  CreateTaskDraftInput,
  FieldDraftTriggerAck,
  FieldDraftWatchSnapshot,
  FillTaskState,
  OutputPreview,
  ReviewInput,
  TaskArtifactContent,
  TaskFile,
  TaskListQuery,
  TaskStatus,
  TaskVersionDetail,
  TaskVersionSummary
} from '@shared/contracts/task'
import {
  addSourceFilesFromLibraryInputSchema,
  createTaskDraftInputSchema,
  generateFieldDraftInputSchema,
  taskListQuerySchema,
  taskStatusesForFilter,
  updateTaskNameInputSchema,
  updateTaskPromptInputSchema
} from '@shared/contracts/task'
import type { PagedResult } from '@shared/contracts/pagination'
import {
  analysisStreamEventSchema,
  type GenerationResultData,
  type GenerationStreamPhase,
  type GenerationWatchSnapshot
} from '@shared/contracts/generation-stream'
import type { FieldDecision } from '@shared/contracts/task'
import type { ValidationIssue } from '@shared/contracts/report'
import { createEasyFillError, normalizeEasyFillError, type EasyFillError } from '@shared/errors'
import { createAuthApi } from '../apis/auth-api'
import { createProviderApi } from '../apis/provider-api'
import { createTaskApi, mapAnalysisResult, mapRemoteTaskError } from '../apis/task-api'
import type { ResumeFieldSubmission } from '../apis/task-api'
import { MIGRATIONS, closeDatabase, nowCstIso, openDatabase } from '../database'
import { getOrCreateInstallId } from '../database/repositories/app-meta-repository'
import { getActiveAnalysisVersion } from '../database/repositories/analysis-version-repository'
import {
  getLibraryEntriesByIds,
  getLibraryEntryById,
  listLibraryEntries
} from '../database/repositories/library-repository'
import {
  MISSING_TARGET_FILE_NAME,
  createTask,
  deleteTaskById,
  deriveFillReport,
  getTaskById,
  listAllTaskIds,
  listTaskVersionSummaries,
  listTasksByOwner,
  listTasksByOwnerPage,
  loadAggregate,
  loadTaskVersionDetail,
  saveAggregate,
  updateTaskCore
} from '../database/repositories/task-repository'
import type {
  ArtifactStorageFact,
  SaveAggregateOptions,
  TaskRecord
} from '../database/repositories/task-repository'
import { getTaskFiles, getTaskFilePathRef } from '../database/repositories/task-file-repository'
import {
  appendAuditAction,
  appendTaskEvent,
  getArtifactPathRef,
  listTaskArtifacts,
  listTaskEvents
} from '../database/repositories/task-record-repository'
import type { NewTaskEvent } from '../database/repositories/task-record-repository'
import { mockProvider, mockSession, mockSettings } from '../mocks/mock-fixtures'
import {
  analysisFailureForScenario,
  applyAnalysisFailure,
  applyFileCollectionChanged,
  applyPromptChanged,
  buildDecisions,
  buildFieldDraft,
  buildFormSchema,
  buildGenerationMarkdown,
  chunkFieldDraftText,
  completedAnalysisSteps,
  completedGenerationSteps,
  computeFileSetHash,
  computePromptHash,
  defaultProviderBinding,
  deriveDraftTaskState,
  generationArtifactFileName,
  generationFailureForScenario,
  generationStepsAt,
  initialStepsForTaskType,
  retryableForErrorCode,
  reviewStatusFor,
  stepsAt,
  stepsForReviewPhase
} from './analysis-mock-engine'
import type { MockScenario } from './analysis-mock-engine'
import { createLibraryFileStore } from './library-file-store'
import type { LibraryFileStore } from './library-file-store'
// form-schema 模块【阶段 6 步骤 3】（只读复用）：目标 Excel 真实读取与 Form Schema
// 构建。别名导入避免与 mock 引擎的同名夹具构造（buildFormSchema(taskId, name, version)）混淆。
import {
  buildFormSchema as buildWorkbookFormSchema,
  loadWorkbookFromBytes,
  readWorkbook
} from './form-schema'
// excel-writer 写入器【阶段 7 步骤 2 交付，本层只消费不修改】：real 确认链路的
// 白名单写入与输出命名纯函数（OUT-001/OUT-002 的执行方在写入器，编排时序在服务层）。
import ExcelJS from 'exceljs'
import {
  isEmptyFinalValue,
  topLeftAddressOf,
  writeFilledWorkbook
} from './excel-writer/write-filled-workbook'
import type { FilledFieldWrite } from './excel-writer/write-filled-workbook'
// 值语义等价判定公共纯函数【阶段 8 步骤 2 交付，本层消费】：写入一致性校验与
// 同版本重试的幂等复用判定（filledOutputAlreadyMaterialized）同源共用一套口径。
import { compareCellValue } from './excel-writer/compare-cell-value'
// 确定性校验器【阶段 8 步骤 2 交付，本层消费不修改】：confirm 链路（mock/real
// 双轨归一）在写入成功后执行五类规则——validateFill 四类值规则（纯同步）+
// validateWriteConsistency 读回核对（输出字节由本层读取后传入，读回失败如实上抛）。
import { validateFill, validateWriteConsistency } from './fill-validator/validate-fill'
// 输出产物预览矩阵【阶段 8 步骤 5】：readOutputPreview 的纯函数依赖（字节 → 矩阵），
// 服务层只负责会话/归属校验与物理读取，解析口径在模块内闭环。
import { readOutputMatrix } from './output-preview/read-output-matrix'
import { buildFilledOutputFileName, buildFilledReportFileName } from './excel-writer/output-naming'
import {
  GenerationStreamSessions,
  type GenerationStreamListener,
  type RawGenerationStreamEvent
} from './generation-stream-session'
import { OpenEventStream, StreamPumpDomain, consumeSseStream } from './stream-pump'
import {
  FieldDraftStreamSessions,
  type FieldDraftStreamListener,
  type RawFieldDraftStreamEvent
} from './field-draft-stream-session'

/**
 * 任务状态变更监听器（进程内，register-handlers 桥接为 tasks:state-changed 推送）：
 * taskId + 变更后的客户端状态字面量。负载刻意最小化——Renderer 收到后重取任务快照，
 * 状态口径单一来自 tasks:get，推送本身不携带业务数据（无契约漂移面）。
 */
export type TaskStateListener = (taskId: string, status: TaskStatus) => void
import { BackendClient } from './backend-client/client'
import {
  createCredentialStore,
  type CredentialStore,
  type SafeStorageAdapter
} from './backend-client/credential-store'
import {
  SOURCE_FILE_WHITELIST,
  TARGET_WORKBOOK_WHITELIST,
  createTaskFileStore
} from './task-file-store'
import type { TaskFileStore } from './task-file-store'

// EasyFill 核心服务（阶段 2 步骤 6）：任务域从内存 Mock 切换为真实 SQLite 仓储 +
// 任务文件存储 + 分析 Mock 引擎。SQLite 是任务数据唯一事实来源——本类不持有任何
// 任务内存态字段，每次状态推进都是"load → 引擎计算 → saveAggregate → 读回"；
// 文件选择走真实系统对话框，取消返回 FILE_SELECTION_CANCELLED 且不写任何行。
//
// IPC 边界零变化：方法名、入参与出参与退役前的内存 Mock 服务完全一致；文件/对话框
// 相关方法因真实 I/O 改为 async（IPC Handler 本就 await action，Renderer 无感知）。
//
// 内存态边界（仅允许四类）：session（鉴权 Mock 至阶段 4）、settings（仅两项可编辑值，
// localDataPath 由数据根实时派生）、scenario（场景开关）、generationStreams（生成流式
// 会话——实时增量只在内存与推送流中，绝不写 SQLite，计划 §2.2 数据原则）。任务与
// 资料库数据一律查库。
//
// 阶段 4 扩展：任务类型分叉（生成任务无目标表/Form Schema/字段决策，confirmTask
// 为生成入口）、任务提示词（analysis_version.prompt 唯一存储点，修改即新版本）、
// 重新执行（startRerun 编辑态 → 输入变化派生新版本完整重跑）、产物正文读取
// （readArtifactContent，1MB 截断）与组装态韧性（副本缺失 FILE_MISSING 文件级
// 错误 + 资料库回链 libraryOrigin，均不抛异常保证页面可打开）。

/** 打开对话框选项（与 electron OpenDialogOptions 的交集，properties 只取打开语义）。 */
export interface EasyFillOpenDialogOptions {
  title?: string
  filters?: Array<{ name: string; extensions: string[] }>
  properties?: Array<'openFile' | 'multiSelections'>
}

/** 保存对话框选项（与 electron SaveDialogOptions 的交集）。 */
export interface EasyFillSaveDialogOptions {
  title?: string
  defaultPath?: string
}

/** 对话框适配器：生产使用 electron.dialog，单测注入桩以覆盖取消与选中路径。 */
export interface EasyFillDialogs {
  showOpenDialog(
    options: EasyFillOpenDialogOptions
  ): Promise<{ canceled: boolean; filePaths: string[] }>
  showSaveDialog(
    options: EasyFillSaveDialogOptions
  ): Promise<{ canceled: boolean; filePath?: string }>
}

export interface EasyFillServiceOptions {
  /** SQLite 数据库文件绝对路径（服务负责打开与关闭）。 */
  dbPath: string
  /** 任务文件存储根目录（任务目录布局为 <tasksRootDir>/tasks/<taskId>/）。 */
  tasksRootDir: string
  /** 资料库副本根目录（可选）：提供时纳入 storageBytes 统计口径。 */
  libraryRootDir?: string
  scenario?: MockScenario
  dialogs?: EasyFillDialogs
  /**
   * 后端 HTTP 传输实现注入位【阶段 5 步骤 9】：real 模式经 BackendClient 发起请求，
   * 生产缺省 Node 内置 fetch；单测注入桩以验证 mock|real 模式分派（mock 不发请求）。
   */
  fetch?: typeof globalThis.fetch
  /**
   * safeStorage 适配器注入位【阶段 5 步骤 10】：real 模式 Token 加密落盘用；
   * 生产缺省延迟加载 Electron safeStorage，单测注入确定性桩避免依赖原生模块。
   */
  safeStorage?: SafeStorageAdapter
  /**
   * mock 生成流的事件间隔（毫秒）【SSE 流式改造批次·步骤 8】：生产默认 30
   * （进度页可观察逐段渲染）；单测注入 0 消除等待、E2E 显式设置保证时序稳定。
   */
  mockStreamIntervalMs?: number
}

/** 一次性文件读取失败注入的 task_event 标记（替代 mock 时代的内存去重集合）。 */
const FILE_READ_FAILURE_EVENT = 'mock_file_read_failure_injected'

/** 单个任务文件物理副本清理失败的审计事件类型。 */
const FILE_CLEANUP_FAILED_EVENT = 'task_file_cleanup_failed'

/**
 * 资料库来源回链登记的 task_event 类型【阶段 4 步骤 5】：
 * 从资料库加入来源材料时按新文件行追加，detail 携带 {sourceId, entryId, entryName}。
 * task_file 与 library_entry 零外键是既定架构（database-design §2.12，副本语义），
 * 该 append-only 事件流因此成为 libraryOrigin 的唯一持久化事实源——条目日后删除
 * 仍能凭事件快照提示"来源条目已删除"，而不依赖条目行存在。
 */
const LIBRARY_SOURCE_LINKED_EVENT = 'library_source_linked'

/** 物理副本缺失的文件级错误码（组装态装饰写入，不升级为任务级错误）。 */
const FILE_MISSING_ERROR_CODE = 'FILE_MISSING'

/** 覆盖确认审计登记失败降级的 task_event 类型（审计尽力而为，不阻断已完成的确认）。 */
const OVERWRITE_AUDIT_FAILED_EVENT = 'overwrite_confirm_audit_failed'

/**
 * 写入一致性无法核对时的降级 issue【阶段 8 步骤 3 裁决】：输出文件读回失败
 * （物理缺失/损坏/非 xlsx——mock 演示链路的原件字节副本占位即此形态）按
 * FILE_UNREADABLE 语义处理，但此时写入已成功、任务状态不能丢——如实降级为
 * 一条任务级 warning（不虚构核对通过），不阻断完成；用户可导出产物自行复核。
 */
const WRITE_CONSISTENCY_UNREADABLE_ISSUE: ValidationIssue = {
  type: 'write_consistency',
  severity: 'warning',
  message: '写入一致性无法核对（输出文件读取失败），请导出结果文件后自行复核'
}

/**
 * mock 演示链路的写一致性口径【审查 B1 裁决，2026-09-08】：mock 输出恒为
 * 原件字节副本占位（非写入器产物），逐格值核对在该语境不适用——无论原件
 * 是否可按 xlsx 读回，一律收敛为这条解释性 warning，不产出"请返回审核复核"
 * 却无用户修复路径的逐字段 error（真实链路仍对写入器产物逐格核对）。
 */
const MOCK_WRITE_CONSISTENCY_PLACEHOLDER_ISSUE: ValidationIssue = {
  type: 'write_consistency',
  severity: 'warning',
  message:
    'Mock 演示链路的输出产物为原件副本占位（未执行真实写入），写入一致性核对不适用；真实链路由写入器产物逐格核对。'
}

/** 产物正文读取上限（1MiB = 1_048_576 字节）：超出截断并置 truncated=true
 *  （契约 taskArtifactContentSchema）。system.ts 的 COPY_TEXT_MAX_LENGTH 与本上限
 *  数值对齐（字符数 ≥ 字节数口径），保证读到的正文总能走 system.copyText 复制。 */
const ARTIFACT_CONTENT_MAX_BYTES = 1024 * 1024

function clone<T>(value: T): T {
  return structuredClone(value)
}

function taskError(
  code: string,
  message: string,
  retryable: boolean,
  details?: EasyFillError['details']
): EasyFillError {
  return createEasyFillError(code, message, retryable, details)
}

/** 判别携带 Node 错误码的异常（如复制源消失的 ENOENT），用于转译底层 IO 错误。 */
function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  )
}

/** 缓冲区 SHA-256（产物事实指纹；与 writeTaskTextFile 的文本哈希同构造）。 */
function sha256Bytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * 幂等复用判定中 keep_empty（未写入）面的格值归一：空值收敛为 ''，其余按
 * String 归一（Date 等原生形态两侧同进程确定性一致；富文本等对象形态两侧同为
 * '[object Object]'，仅用于"两侧是否同一原件形态"的严格比较，不做语义解析）。
 */
function normalizeCellForCompare(value: unknown): string {
  if (value === null || value === undefined) return ''
  return String(value)
}

function nowIso(): string {
  // 北京时间口径（2026-09-03 裁决）：服务层产出的 DTO 时间字段（checkedAt、
  // updatedAt、活动 createdAt 等）统一走 nowCstIso，与仓储读出 fromStoredTime
  // 共用同一毫秒→+08:00 格式化路径，杜绝 Z / +08:00 双格式混排。
  return nowCstIso()
}

function collectTaskFiles(state: FillTaskState): TaskFile[] {
  return [state.targetFile, ...(state.sourceFiles ?? [])].filter((file): file is TaskFile =>
    Boolean(file)
  )
}

/**
 * 按服务端元凶信息标记来源文件【R1 提取，prepare/confirm 远程失败共用】：
 * 服务端文件级错误（FILE_UNREADABLE 等）在 details.file_name 里点名元凶文件
 * （如图片类 MarkItDown 提不出文本），此时只把该文件标 failed + 错误、其余文件
 * 统一回 pending 并清错误（prepare 侧入口文件本就 pending、confirm 侧从 ready
 * 回 pending，两处口径合一），避免无辜文件陪绑红字。
 * 无点名信息时的口径两处刻意不同，由 noCulprit 显式声明、不得互相混用：
 * - 'all-failed'（prepare）：整批标 failed + 错误，对齐 mock 读取失败口径，
 *   retryTask 会走"文件回 pending、回 draft"分支重新准备；
 * - 'untouched'（confirm）：文件态不动——generate-output 阶段失败多为超时等
 *   非文件错误，文件在 prepare 已验证就绪，不制造文件级红字。
 */
function markFilesByCulprit(
  files: readonly TaskFile[],
  error: EasyFillError,
  noCulprit: 'all-failed' | 'untouched'
): TaskFile[] {
  const details = error.details as { file_name?: unknown } | undefined
  const culpritName = typeof details?.file_name === 'string' ? details.file_name : undefined
  if (!culpritName) {
    return noCulprit === 'all-failed'
      ? files.map((file) => ({ ...file, status: 'failed' as const, error }))
      : [...files]
  }
  return files.map((file) =>
    file.fileName === culpritName
      ? { ...file, status: 'failed' as const, error }
      : { ...file, status: 'pending' as const, error: undefined }
  )
}

/**
 * 未读取文件内容前的确定性容量占位估算（每 8 字节 1 单位，至少 1）。
 * 真实估算依赖阶段 3 的内容读取；此处仅保证 DTO 字段稳定可展示。
 */
function estimateInputUnits(sizeBytes: number): number {
  return Math.max(1, Math.ceil(sizeBytes / 8))
}

function cancelledSelectionError(): EasyFillError {
  return taskError('FILE_SELECTION_CANCELLED', '已取消文件选择', false)
}

/**
 * 生成触发的本地 analyzing 快照【SSE 流式改造批次·步骤 8，real/mock 共用形状】：
 * 202 受理（或 mock 等价触发）后立即落库并返回给 Renderer——进度页可马上进入，
 * 生成本体在 Main 后台流式推进（生成期间状态恒为 analyzing）。
 */
function generationAnalyzingState(current: FillTaskState, now: string): FillTaskState {
  return {
    ...current,
    status: 'analyzing',
    progress: 70,
    steps: generationStepsAt('generate-output', 'running'),
    error: undefined,
    updatedAt: now
  }
}

/**
 * 把 Markdown 按行切块（保留行尾换行、跳过空块），供 mock 生成流逐 delta 输出：
 * 切块拼接结果与原文逐字符一致（诚实性：增量即产物原文，不加工）。
 */
function chunkMarkdownByLine(markdown: string): string[] {
  const lines = markdown.split('\n')
  const chunks: string[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const chunk = index === lines.length - 1 ? lines[index] : `${lines[index]}\n`
    if (chunk !== '') chunks.push(chunk)
  }
  return chunks
}

/** 可取消的毫秒等待（生成流泵的事件间隔；abort 后立即返回，用于页面离场中止泵）。 */
function sleepCancellable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish)
  })
}

/**
 * 服务端分析节点 phase → 本地填表步骤条的呈现映射表【阶段 6 步骤 11，口径登记】：
 * - verify_files → submit-batch running / progress 58（服务端校验整批上传）；
 * - adapt_inputs → direct-analysis running / progress 64（来源适配属分析前段，
 *   不回退步骤条——触发快照已定位 direct-analysis running）；
 * - analyze_output → direct-analysis running / progress 70（唯一模型调用节点）；
 * - validate → validate-output running / progress 76（结构化输出校验）。
 * progress 数值沿 mock 口径在 56（触发快照）与 82（决策产出）之间单调递进；
 * generate_output 不在填表流出现，无映射（收到即忽略）。
 */
const ANALYSIS_PHASE_PRESENTATION: Partial<
  Record<GenerationStreamPhase, { stepId: string; progress: number }>
> = {
  verify_files: { stepId: 'submit-batch', progress: 58 },
  adapt_inputs: { stepId: 'direct-analysis', progress: 64 },
  analyze_output: { stepId: 'direct-analysis', progress: 70 },
  validate: { stepId: 'validate-output', progress: 76 }
}

/** SSE 事件 id 归一（与 generation-stream-session 同口径）：十进制字符串转数值。 */
function normalizeStreamEventId(id: string | number | null): string | number | null {
  if (typeof id === 'number') return id
  if (typeof id === 'string' && /^\d+$/.test(id)) return Number(id)
  return id
}

/**
 * 按字节上限截断 UTF-8 文本【阶段 4 步骤 5】：未超限原样返回（truncated=false）；
 * 超限时以二分收缩字符数，保证截断点落在字符边界（不把多字节字符劈成两半），
 * 截断后字节数必然不超过上限。
 */
function truncateUtf8Text(text: string, maxBytes: number): TaskArtifactContent {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false }
  }
  // 在 [0, text.length] 上二分查找"前 m 个字符的 UTF-8 字节数 ≤ maxBytes"的最大 m：
  // 该谓词随 m 单调（前缀只增不减），标准的"找最后一个真值"二分。
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  return { text: text.slice(0, low), truncated: true }
}

/**
 * linkage 事件 detail 的运行时形状校验（JSON 文本列容错）：
 * 缺字段或类型不符的事件直接忽略，不让脏数据中断组装。
 */
function isLibraryLinkDetail(
  detail: Record<string, unknown> | null
): detail is { sourceId: string; entryId: string; entryName: string } {
  return (
    detail !== null &&
    typeof detail.sourceId === 'string' &&
    typeof detail.entryId === 'string' &&
    typeof detail.entryName === 'string'
  )
}

/** 当前数据库已应用的最新迁移版本（迁移链唯一入口 MIGRATIONS 的末项）。 */
function latestSchemaVersion(): number {
  return MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0
}

/** 当前 Schema 版本标识（诊断与启动检查展示用，如 sqlite-v1）。 */
function schemaVersionLabel(): string {
  return `sqlite-v${latestSchemaVersion()}`
}

/**
 * 递归统计目录字节总数（同步执行以保持诊断方法同步签名）。
 * 目录不存在（新装用户尚无任务副本）返回 0；单个文件读取失败跳过，统计尽力而为。
 */
function directorySizeBytes(dir: string): number {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  let total = 0
  for (const entry of entries) {
    const child = join(dir, entry.name)
    if (entry.isDirectory()) {
      total += directorySizeBytes(child)
    } else if (entry.isFile()) {
      try {
        total += statSync(child).size
      } catch {
        // 权限或并发删除导致的读取失败只影响该文件计数，不中断整体统计。
      }
    }
  }
  return total
}

function whitelistFilter(
  name: string,
  whitelist: Readonly<Record<string, string>>
): { name: string; extensions: string[] } {
  return { name, extensions: Object.keys(whitelist).map((ext) => ext.replace(/^\./, '')) }
}

function appendActivity(
  state: FillTaskState,
  action: NonNullable<FillTaskState['activities']>[number]['action'],
  summary: string,
  fieldId: string | undefined,
  now: string
): FillTaskState {
  const activities = [
    ...(state.activities ?? []),
    {
      activityId: `${state.taskId}-activity-${(state.activities?.length ?? 0) + 1}`,
      action,
      summary,
      // 可选字段仅在有值时写入键，保证与契约缺省形状一致。
      ...(fieldId ? { fieldId } : {}),
      createdAt: now
    }
  ]
  return { ...state, activities }
}

/**
 * 仓储读回后的状态归一：还原 mock 语义的 error.retryable + 容量退役兼容。
 *
 * 容量门禁移除（2026-09）后的历史快照兼容：presentation_json 里可能仍存有
 * contextBudget 字段与 checking_context 状态（契约已删除，严格 Schema 会拒绝）。
 * 读回时就地降级——contextBudget 丢弃、checking_context 视为"文件已就绪的
 * draft"（新流程下用户直接点开始即可，行为无损）。
 */
function repairStateFidelity(state: FillTaskState): FillTaskState {
  if (state.error) {
    state.error = { ...state.error, retryable: retryableForErrorCode(state.error.code) }
  }
  for (const file of collectTaskFiles(state)) {
    if (file.error)
      file.error = { ...file.error, retryable: retryableForErrorCode(file.error.code) }
  }
  const legacy = state as unknown as { contextBudget?: unknown; status?: string }
  if (legacy.contextBudget !== undefined) {
    delete legacy.contextBudget
  }
  if (legacy.status === 'checking_context') {
    state.status = 'draft'
  }
  // 契约外 user_action 审计行（如 overwrite_confirmed）不进入组装态 activities：
  // taskActivitySchema 的 action 是四值枚举，IPC 出口的 fillTaskStateSchema 校验会
  // 拒绝整份状态（阶段 7 步骤 6）。该过滤已下沉到仓储读侧——loadAggregate 经
  // listTaskActivities 映射时排除契约外动作（审计事实仍完整保留在 user_action 表），
  // 服务层不再二次过滤。
  return state
}

export class EasyFillService {
  private readonly db: Database.Database
  private readonly store: TaskFileStore
  private readonly scenario: MockScenario
  private readonly injectedDialogs?: EasyFillDialogs
  private readonly dbPath: string
  /** 应用数据根（库文件所在目录；生产即 userData）：可写探针与 localDataPath 派生依据。 */
  private readonly dataRootDir: string
  /** 任务文件存储根：任务副本目录 <tasksRootDir>/tasks/ 的容量统计依据。 */
  private readonly tasksRootDir: string
  /** 资料库副本根（可选）：提供时纳入 storageBytes 统计口径。 */
  private readonly libraryRootDir: string | undefined
  /** real 模式 HTTP 传输实现（生产缺省 Node 内置 fetch；单测注入桩）。 */
  private readonly injectedFetch?: typeof globalThis.fetch
  /** 会话 Token 安全存储（real 模式鉴权链路消费；mock 模式不触碰）。 */
  private readonly credentialStore: CredentialStore
  // ---- 以下为允许的内存态：会话、设置与场景；任务/资料库数据一律查库 ----
  private session: Session | null = null
  // 设置内存态只保留三项可编辑值（含阶段 5 的连接模式）；localDataPath 由 Main 从
  // 数据根实时派生（只读）。mockSettings 夹具仅提供默认值，其 localDataPath 不被消费。
  private settings: AppSettingsUpdateInput = {
    flaskBaseUrl: mockSettings.flaskBaseUrl,
    backendConnection: mockSettings.backendConnection,
    autoCheckUpdates: mockSettings.autoCheckUpdates
  }
  private closed = false
  /** 惰性创建的资料库副本存储：首次从资料库加入来源材料时才构造（见 resolveLibraryStore）。 */
  private libraryFileStore?: LibraryFileStore
  /**
   * 生成流式会话登记表【SSE 流式改造批次·步骤 8】：每任务一条内存会话
   * （phase/text/startedAt），实时增量不写 SQLite（计划 §2.2 数据原则）；
   * 订阅出口由主会话在 register-handlers 桥接到 webContents.send。
   */
  private readonly generationStreams = new GenerationStreamSessions()
  /**
   * 三个后台事件泵执行域（审查修复 L2/L5）：中止控制器表 + fire-and-forget
   * 包装的公共骨架（stream-pump.ts），替代原先三张 Aborters 表与三个同构
   * run*Pump 方法；域级异常收尾回调保持各链路既有口径与日志文案。
   */
  private readonly generationPumps = new StreamPumpDomain(
    '生成流',
    '生成失败落库未完成',
    (taskId, error) => this.failGenerationIfActive(taskId, error as EasyFillError)
  )
  private readonly analysisPumps = new StreamPumpDomain(
    '分析流',
    '分析异常对账未完成',
    (taskId, error, context) =>
      this.reconcileAnalysisRun(
        taskId,
        context as NonNullable<FillTaskState['formSchema']>,
        error as EasyFillError
      )
  )
  /**
   * 字段草稿流式会话登记表【风险字段 AI 草稿批次·步骤 4】：每任务一条内存会话
   * （fieldId/status/draftText），实时增量不写 SQLite（草稿是建议不是答案）；
   * 订阅出口由主会话在 register-handlers 桥接为 tasks:field-draft-stream 推送。
   */
  private readonly fieldDraftStreams = new FieldDraftStreamSessions()
  private readonly fieldDraftPumps = new StreamPumpDomain(
    '草稿流',
    '草稿收尾未完成',
    (taskId, error) => {
      // 草稿无任务级副作用：异常按会话 fail 收束（可重试呈现），不落库。
      void error
      this.fieldDraftStreams.fail(taskId, {
        code: 'GENERATION_INTERRUPTED',
        message: '草稿流后台执行异常，已停止接收（可重试）',
        retryable: true
      })
    }
  )
  /**
   * 任务状态变更监听器【用户实测反馈 2026-09-06】：后台执行体（分析泵）改变任务
   * 状态后通知 Renderer 即时刷新——分析无生成流那样的逐事件推送面板，此前 Renderer
   * 只能靠轮询（30s 预算 < 真实百炼分析时长），完成后停在进度页不自动跳转。
   */
  private readonly taskStateListeners = new Set<TaskStateListener>()
  /** mock 生成流的事件间隔（毫秒）：生产默认 30，单测注入 0 消除等待。 */
  private readonly mockStreamIntervalMs: number

  constructor(options: EasyFillServiceOptions) {
    this.scenario = options.scenario ?? 'success'
    this.injectedDialogs = options.dialogs
    this.injectedFetch = options.fetch
    this.mockStreamIntervalMs = options.mockStreamIntervalMs ?? 30
    this.dbPath = options.dbPath
    this.dataRootDir = dirname(options.dbPath)
    this.tasksRootDir = options.tasksRootDir
    this.libraryRootDir = options.libraryRootDir
    // real 模式 Token 存储落在数据根（与库文件同目录），safeStorage 适配器可注入
    this.credentialStore = createCredentialStore({
      dataRootDir: this.dataRootDir,
      safeStorage: options.safeStorage
    })
    // E2E / 本地联调注入位【阶段 5 步骤 10】：环境变量覆盖初始连接设置（backendConnection
    // 与 flaskBaseUrl）。选择环境变量而非设置持久化，是现有代码侵入最小的方案——
    // E2E 的 electron.launch 可直接注入 env，Main 装配（index.ts）零改动；生产环境
    // 不设置这两个变量，行为与默认夹具完全一致。非法 URL 直接抛错（fail-fast，
    // 不静默吞掉显式配置错误）；连接模式只接受 'real'|'mock'，其余值回落默认。
    const envConnection = process.env['EASYFILL_BACKEND_CONNECTION']
    const envBaseUrl = process.env['EASYFILL_FLASK_BASE_URL']
    if (envConnection !== undefined || envBaseUrl !== undefined) {
      this.settings = appSettingsUpdateInputSchema.parse({
        flaskBaseUrl: envBaseUrl ?? mockSettings.flaskBaseUrl,
        backendConnection:
          envConnection === 'real' || envConnection === 'mock'
            ? envConnection
            : mockSettings.backendConnection,
        autoCheckUpdates: mockSettings.autoCheckUpdates
      })
    }
    // 服务自己打开数据库并执行迁移；close() 统一关闭连接。
    // 重启持久化测试依赖"同一路径先后构造两次服务"验证跨实例可见性。
    this.db = openDatabase(options.dbPath)
    this.store = createTaskFileStore(options.tasksRootDir)
  }

  /** 幂等关闭数据库连接（应用 before-quit 时调用）。 */
  close(): void {
    if (this.closed) return
    this.closed = true
    // 生成流与分析流是可能跨越 close 的后台任务：先中止订阅（泵体感知 abort 后
    // 不再写库），再关闭数据库连接，避免后台终态落库撞上已关闭的连接。
    // 三类后台泵（生成/分析/草稿）统一中止订阅（abort 后泵体不再写库/推送；
    // 草稿会话随进程消亡——纯内存态，重启后不可恢复属既定口径）。
    this.generationPumps.abortAll()
    this.analysisPumps.abortAll()
    this.fieldDraftPumps.abortAll()
    closeDatabase(this.db)
  }

  private assertOpen(): void {
    if (this.closed) {
      throw taskError('INTERNAL_ERROR', '服务已关闭，不能再处理请求', false)
    }
  }

  // ===== 启动检查（步骤 9 真实化）/ 会话（鉴权 Mock 至阶段 4）=====

  /**
   * 启动检查（真实探针 + 连接模式分派【阶段 5 步骤 9】）：
   * - app-data：数据根目录写删临时文件探针；
   * - task-storage：数据库连接与迁移结果——服务构造成功即代表 openDatabase（含迁移）
   *   已通过，故正常路径恒 ready；真实初始化失败发生在构造期（Main 据此退出应用），
   *   failed 路径由 local_startup_failure 场景注入保留；
   * - client-capability：本地能力自检（分析引擎能力清单可解析即 ready）；
   * - remote-provider：mock 模式明示"未连接真实后端"（场景注入保留 degraded 口径）；
   *   real 模式真实探测 GET /api/health，失败置 failed 且消息如实携带错误码。
   * canContinue 规则：app-data / task-storage 任一 failed 即 false（remote 降级不阻断）。
   * 方法改为 async（real 模式探测是异步 I/O）：IPC Handler 本就 await action，零契约变化。
   */
  async checkStartup(): Promise<StartupCheckResult> {
    this.assertOpen()
    const injected = this.scenario === 'local_startup_failure'
    const appDataWritable = !injected && this.probeDataRootWritable()
    const taskStorageReady = !injected && this.db.open
    const capabilityReady = !injected && this.localCapabilitiesReady()
    const remote = await this.checkRemoteProviderService()
    const services: StartupCheckResult['services'] = [
      {
        id: 'app-data',
        label: '应用数据目录',
        status: appDataWritable ? 'ready' : 'failed',
        message: appDataWritable ? '数据目录写入探针通过' : '无法访问应用数据目录，请检查系统权限'
      },
      {
        id: 'task-storage',
        label: '任务存储',
        status: taskStorageReady ? 'ready' : 'failed',
        message: taskStorageReady
          ? `本地数据库已就绪，Schema 版本 ${schemaVersionLabel()}`
          : '本地数据库初始化失败，请重启应用或检查数据目录'
      },
      {
        id: 'client-capability',
        label: '客户端能力',
        status: capabilityReady ? 'ready' : 'failed',
        message: capabilityReady
          ? '容量检查与结构化校验能力可用'
          : '客户端能力检查未通过，请重试启动检查'
      },
      {
        id: 'remote-provider',
        label: 'Flask / AI 服务',
        status: remote.status,
        message: remote.message
      }
    ]
    const canContinue = services
      .filter((service) => ['app-data', 'task-storage'].includes(service.id))
      .every((service) => service.status !== 'failed')
    return { services, canContinue, checkedAt: nowIso() }
  }

  /**
   * remote-provider 检查项按 backendConnection 分派【阶段 5 步骤 9】：
   * - mock：不发任何 HTTP 请求，文案必须明示 Mock 模式（不冒充真实后端）；
   *   ai_timeout / provider_rejected 场景注入保留 degraded 口径（E2E 失败注入依赖）。
   * - real：真实探测 GET /api/health（信封 data.status==='ok' 即健康）；失败置 failed，
   *   消息如实携带错误码（传输层码或服务端业务码），不吞错、不谎报可用。
   */
  private async checkRemoteProviderService(): Promise<{
    status: StartupServiceStatus
    message: string
  }> {
    if (this.settings.backendConnection === 'real') {
      try {
        await createProviderApi({ client: this.backendClient() }).probeHealth()
        return { status: 'ready', message: `已连接真实后端（${this.settings.flaskBaseUrl}）` }
      } catch (error) {
        const normalized = normalizeEasyFillError(error)
        return {
          status: 'failed',
          message: `真实后端连接失败（${normalized.code}）：${normalized.message}`
        }
      }
    }
    const degraded = ['ai_timeout', 'provider_rejected'].includes(this.scenario)
    return degraded
      ? { status: 'degraded', message: 'Mock 模式：未连接真实后端（Mock Provider 暂不可用）' }
      : { status: 'ready', message: 'Mock 模式：未连接真实后端（使用内置 Mock Provider）' }
  }

  /** 数据根目录可写探针：写入并删除一个带时间戳的临时文件，任何一步失败都视为不可写。 */
  private probeDataRootWritable(): boolean {
    try {
      const probeFile = join(this.dataRootDir, `.easyfill-probe-${process.pid}-${Date.now()}`)
      writeFileSync(probeFile, 'easyfill-startup-probe', 'utf8')
      rmSync(probeFile, { force: true })
      return true
    } catch {
      return false
    }
  }

  /** 本地能力自检：分析引擎依赖的能力清单（Provider 绑定与容量上限）可解析即视为可用。 */
  private localCapabilitiesReady(): boolean {
    const binding = defaultProviderBinding()
    return (
      Boolean(binding.providerId && binding.modelId) &&
      (mockProvider.capabilities.maxContext ?? 0) > 0
    )
  }

  /**
   * 注册【阶段 5 步骤 10 真实化】：按连接模式分派——real 经 auth-api 调后端并把
   * Token 存 credential-store（safeStorage 加密），成功才建立本地会话；mock 保持
   * 既有内存夹具行为。返回类型为联合：IPC Handler 本就 await action，Renderer 零
   * 感知；mock 分支同步返回保证既有单测调用形态不变。
   */
  register(input: RegisterInput): Session | Promise<Session> {
    this.assertOpen()
    if (this.settings.backendConnection === 'real') {
      return this.registerRemote(input)
    }
    this.session = {
      ...clone(mockSession),
      user: { ...clone(mockSession.user), account: input.account, displayName: input.displayName }
    }
    return clone(this.session)
  }

  /** real 模式注册：后端失败原样抛出（本地会话保持未建立），成功写入会话并返回。 */
  private async registerRemote(input: RegisterInput): Promise<Session> {
    const session = await createAuthApi({
      client: this.backendClient(),
      credentialStore: this.credentialStore
    }).register(input)
    this.session = clone(session)
    return clone(session)
  }

  login(input: LoginInput): Session | Promise<Session> {
    this.assertOpen()
    if (this.settings.backendConnection === 'real') {
      return this.loginRemote(input)
    }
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

  /** real 模式登录：经 auth-api 换取 Token 并保存，Session 由映射层构造（见 auth-api 注释）。 */
  private async loginRemote(input: LoginInput): Promise<Session> {
    const session = await createAuthApi({
      client: this.backendClient(),
      credentialStore: this.credentialStore
    }).login(input)
    this.session = clone(session)
    return clone(session)
  }

  /**
   * 退出登录【阶段 5 步骤 10 真实化】：real 模式先请求后端撤销（logout 端点携带
   * Bearer Token），后端确认后本地 Token 由 auth-api 清除；后端不可达时本地退出
   * 仍必须完成（用户视角退出不该被远端故障卡死）——此时强制清理本地 Token，
   * 服务端会话由 TTL 自然过期兜底。mock 模式维持仅清内存会话的既有行为。
   */
  logout(): void | Promise<void> {
    this.assertOpen()
    if (this.settings.backendConnection === 'real') {
      return this.logoutRemote()
    }
    this.session = null
  }

  private async logoutRemote(): Promise<void> {
    try {
      await createAuthApi({
        client: this.backendClient(),
        credentialStore: this.credentialStore
      }).logout()
    } catch {
      // 后端撤销失败：仍强制完成本地退出（清会话 + 清 Token），不把远端故障直达用户
      await this.credentialStore.clearToken().catch(() => undefined)
    }
    this.session = null
  }

  getSession(): Session | null {
    this.assertOpen()
    this.assertSessionScenario()
    return this.session ? clone(this.session) : null
  }

  clearSession(): void {
    this.assertOpen()
    this.session = null
  }

  /**
   * 会话断言（公开方法）：任务域方法入口与 LibraryService 共用，
   * 未登录统一 AUTH_REQUIRED，token_expired 场景清理会话并抛 AUTH_TOKEN_EXPIRED。
   */
  assertSession(): Session {
    this.assertOpen()
    this.assertSessionScenario()
    if (!this.session) throw taskError('AUTH_REQUIRED', '请先登录后继续操作', false)
    return this.session
  }

  private assertSessionScenario(): void {
    if (this.scenario === 'token_expired') {
      this.session = null
      throw taskError('AUTH_TOKEN_EXPIRED', '登录状态已过期，请重新登录', false)
    }
  }

  // ===== 任务域：读取与草稿 =====

  createTaskDraft(input: CreateTaskDraftInput): FillTaskState {
    const session = this.assertSession()
    // 纵深防御：名称长度、提示词长度上限等过一遍创建契约【用户实测反馈】：提示词
    // 建草稿时完全可选（先选文件后补提示词是合法顺序），生成任务的提示词必填
    // 门禁收口在 prepareTaskFiles（准备文件侧），不再阻塞草稿建立。
    const { name, taskType, prompt } = createTaskDraftInputSchema.parse(input)
    const taskId = this.nextTaskId()
    createTask(this.db, {
      taskId,
      ownerLocalId: session.user.id,
      name,
      taskType
    })
    // 草稿创建即保存版本 1 聚合【阶段 4】：taskType 经 fill_task 行落库（创建后不可
    // 更改，读取路径不再垫默认值）；prompt 的唯一持久化位置是 analysis_version.prompt
    // ——服务不持有任务内存态，纯草稿若不建版本行，提示词在首次文件操作前就会丢失。
    const draft = deriveDraftTaskState(getTaskById(this.db, taskId), getTaskFiles(this.db, taskId))
    const initial: FillTaskState = prompt ? { ...draft, prompt } : draft
    this.saveTaskState(initial)
    return clone(this.loadTaskState(taskId))
  }

  /**
   * 任务列表（步骤 8 服务端分页与筛选）：筛选值经 taskStatusesForFilter 映射为
   * SQL 状态集合，LIMIT/OFFSET 与 COUNT 全部在仓储执行；入参在此重新过一遍契约
   * Schema——绕过 IPC 直接调用（单测）时同样收敛默认值（第 1 页、每页 20 条）。
   */
  listTasks(query?: TaskListQuery): PagedResult<FillTaskState> {
    const session = this.assertSession()
    const { filter, page, pageSize } = taskListQuerySchema.parse(query ?? {})
    // 'all'（或缺省）映射为 null：仓储跳过状态 WHERE，不拼空 IN 列表。
    const statuses = taskStatusesForFilter(filter ?? 'all')
    const { items, total } = listTasksByOwnerPage(this.db, session.user.id, {
      statuses,
      page,
      pageSize
    })
    return {
      items: items.map((record) => clone(this.assembleTaskState(record))),
      total,
      page,
      pageSize
    }
  }

  getTask(taskId: string): FillTaskState {
    this.assertSession()
    return clone(this.loadTaskState(taskId))
  }

  // ===== 任务域：真实文件选择 =====

  async setTargetFile(taskId: string): Promise<TaskFile> {
    this.assertSession()
    const record = getTaskById(this.db, taskId)
    // 类型分叉防御【阶段 4】：生成任务没有目标工作簿概念（无 Form Schema/字段决策），
    // 类型创建后不可更改，入口直接拒绝而非静默忽略。
    if (record.taskType === 'generate') {
      throw taskError('TASK_TYPE_MISMATCH', '生成任务没有目标工作簿，不能选择目标表', false)
    }
    this.assertFileCollectionEditable(record.status)

    const picked = await (
      await this.resolveDialogs()
    ).showOpenDialog({
      title: '选择目标工作簿',
      filters: [whitelistFilter('Excel 工作簿', TARGET_WORKBOOK_WHITELIST)],
      properties: ['openFile']
    })
    if (picked.canceled || picked.filePaths.length === 0) {
      // 用户取消：不写任何行、不复制任何文件（契约约定的静默错误）。
      throw cancelledSelectionError()
    }
    const sourcePath = picked.filePaths[0]
    const copy = await this.store.copyIntoTask(taskId, sourcePath, 'target_workbook')

    const current = this.loadTaskState(taskId)
    if (current.targetFile && current.targetFile.contentHash === copy.contentHash) {
      // 相同内容复用：清理刚复制的冗余副本，返回既有行（对齐 mock：不递增版本）。
      await this.store.removeFile(copy.pathRef)
      return clone(current.targetFile)
    }

    // 文件行 id 全任务递增（与来源同一序列）：替换目标表时旧行走删除、新行走插入，
    // 拷贝期事实（hash/pathRef/大小）绝不会被原地覆盖（仓储的文件身份不可变约束）。
    const file: TaskFile = {
      id: `${taskId}-file-${this.nextFileSequence(current)}`,
      taskId,
      role: 'target_workbook',
      fileName: basename(sourcePath),
      extension: copy.extension,
      mimeType: copy.mimeType,
      sizeBytes: copy.sizeBytes,
      contentHash: copy.contentHash,
      status: 'pending',
      estimatedInputUnits: estimateInputUnits(copy.sizeBytes)
    }
    const next = applyFileCollectionChanged(
      { ...current, targetFile: file, originalFileName: file.fileName },
      nowIso()
    )
    // 替换目标表前先捕获旧副本位置（聚合保存删除旧行后无法回查）。
    const replacedTargetPathRef = current.targetFile
      ? getTaskFilePathRef(this.db, taskId, current.targetFile.id)
      : null
    this.saveTaskState(next, new Map([[file.id, copy.pathRef]]))
    // 被替换的旧目标副本不再被任何行引用，尽力清理（失败仅记录事件）。
    if (replacedTargetPathRef) await this.removePhysicalCopies(taskId, [replacedTargetPathRef])
    return clone(file)
  }

  async addSourceFiles(taskId: string): Promise<TaskFile[]> {
    this.assertSession()
    const record = getTaskById(this.db, taskId)
    this.assertFileCollectionEditable(record.status)

    const picked = await (
      await this.resolveDialogs()
    ).showOpenDialog({
      title: '添加来源材料',
      filters: [whitelistFilter('来源材料', SOURCE_FILE_WHITELIST)],
      properties: ['openFile', 'multiSelections']
    })
    if (picked.canceled || picked.filePaths.length === 0) {
      throw cancelledSelectionError()
    }

    // 系统文件来源的展示 fileName 取源文件 basename，与历史行为一致。
    return this.appendSourceFiles(
      taskId,
      picked.filePaths.map((sourcePath) => ({ sourcePath, fileName: basename(sourcePath) }))
    )
  }

  /**
   * 从本地资料库多选条目，把其受控副本复制为任务来源材料【3.2 追加】。
   *
   * 复制语义（docs/steps/02.5）：
   * - 复制即事实：加入后的材料是任务目录内独立副本（重新计算 Hash、独立 pathRef），
   *   与资料库条目零外键零引用——删除任务不清理资料库，删除条目不影响已加入材料；
   * - fileName 覆盖为条目入库文件名快照（不用副本 UUID 名）；extension/mimeType
   *   仍取 copyIntoTask 结果——副本存储键保留扩展名，与白名单同源；
   * - 与系统文件来源共用 appendSourceFiles 助手，按 contentHash 交叉去重。
   */
  async addSourceFilesFromLibrary(taskId: string, entryIds: string[]): Promise<TaskFile[]> {
    const session = this.assertSession()
    // 纵深防御：绕过 IPC 边界直接调用（单测）时同样过输入契约（entryIds 1..20、严格模式）。
    const { taskId: id, entryIds: ids } = addSourceFilesFromLibraryInputSchema.parse({
      taskId,
      entryIds
    })
    const record = getTaskById(this.db, id)
    this.assertFileCollectionEditable(record.status)

    // 入口归一去重：绕过 UI 的重复 entryId 不做整文件复制（结果一致但纯浪费 IO，
    // 且重复项会虚占 20 的数量上限）；保序去重后重新过一遍契约上限。
    const uniqueIds = [...new Set(ids)]
    const { entryIds: normalizedIds } = addSourceFilesFromLibraryInputSchema.parse({
      taskId: id,
      entryIds: uniqueIds
    })

    // 先全部校验再开始复制：任一条目不存在（含跨 owner 不可见，仓储按 owner 隔离
    // 读取、不泄露存在性）即整体失败，保证零复制零写入，不产生半写状态；
    // 失效 entryId 进 details（不含任何路径），便于定位是哪几条已失效。
    const missingEntryIds: string[] = []
    const entries = normalizedIds.map((entryId) => {
      const entry = getLibraryEntryById(this.db, session.user.id, entryId)
      if (!entry) {
        missingEntryIds.push(entryId)
        return null
      }
      return entry
    })
    if (missingEntryIds.length > 0) {
      throw taskError(
        'LIBRARY_ENTRY_NOT_FOUND',
        '所选资料条目已不存在（可能已被删除），请重新打开选择器重选',
        false,
        { entryIds: missingEntryIds.join(',') }
      )
    }
    const libraryStore = this.resolveLibraryStore()
    // storageKey 只在 Main 内解析为库内绝对路径，Renderer 全程零路径；
    // libraryOrigin 携带条目名快照随加入流程落 linkage 事件（回链事实源，见
    // appendSourceFiles），条目日后删除仍可凭快照提示来源名。
    const picks = entries.map((entry) => ({
      sourcePath: libraryStore.resolve(entry!.storageKey),
      fileName: entry!.fileName,
      libraryOrigin: { entryId: entry!.entryId, entryName: entry!.name }
    }))
    try {
      return await this.appendSourceFiles(id, picks)
    } catch (error) {
      // 校验与复制之间存在竞态窗口：条目副本若被并发删除/暂存改名，copyIntoTask
      // 会抛原始 ENOENT（英文）。转译为契约错误码与中文提示，不把底层错误直达用户。
      if (isNodeErrorWithCode(error, 'ENOENT')) {
        throw taskError('LIBRARY_ENTRY_NOT_FOUND', '条目副本已不存在，请刷新资料库后重选', false)
      }
      throw error
    }
  }

  /**
   * 复制+去重+组装的共享私有助手（系统对话框与资料库两条来源路径共用，避免两份
   * 循环漂移导致去重/序号/清理不一致）：
   * - 入参为"来源绝对路径 + 展示 fileName + 可选资料库回链快照"列表——系统来源取
   *   源文件 basename，资料库来源取条目入库文件名快照并携带 entryId/entryName；
   * - 与现有来源同 contentHash 的副本即时 removeFile 清理并跳过：按内容 Hash
   *   复用，容量不会二次累计；
   * - 资料库来源在聚合保存成功后追加 linkage 事件（libraryOrigin 唯一事实源）；
   * - 返回保存后的完整来源列表（全部来源而非仅新增），与 addSourceFiles 历史形状一致。
   */
  private async appendSourceFiles(
    taskId: string,
    picks: Array<{
      sourcePath: string
      fileName: string
      libraryOrigin?: { entryId: string; entryName: string }
    }>
  ): Promise<TaskFile[]> {
    const current = this.loadTaskState(taskId)
    const existingHashes = new Set((current.sourceFiles ?? []).map((file) => file.contentHash))
    const newFileRefs = new Map<string, string>()
    const additions: TaskFile[] = []
    // 新增文件的资料库回链快照（file.id → entryId/entryName），保存成功后据此落事件。
    const additionOrigins = new Map<string, { entryId: string; entryName: string }>()
    // 本批已成功复制、尚未落库的副本引用：批次中途失败时整体回收，
    // 避免"文件已写、数据库零行"的跨资源孤儿（对齐资料库上传的整批回收口径）。
    const batchCopiedRefs: string[] = []
    let fileSeq = this.nextFileSequence(current)
    let sourceSeq = this.nextSourceSequence(current)
    try {
      for (const { sourcePath, fileName, libraryOrigin } of picks) {
        const copy = await this.store.copyIntoTask(taskId, sourcePath, 'source')
        batchCopiedRefs.push(copy.pathRef)
        if (existingHashes.has(copy.contentHash)) {
          // 重复内容即时清理副本并跳过：按内容 Hash 复用，容量不会二次累计。
          await this.store.removeFile(copy.pathRef)
          batchCopiedRefs.pop()
          continue
        }
        existingHashes.add(copy.contentHash)
        const file: TaskFile = {
          id: `${taskId}-file-${fileSeq}`,
          taskId,
          role: 'source',
          sourceId: `source-${sourceSeq}`,
          fileName,
          extension: copy.extension,
          mimeType: copy.mimeType,
          sizeBytes: copy.sizeBytes,
          contentHash: copy.contentHash,
          status: 'pending',
          estimatedInputUnits: estimateInputUnits(copy.sizeBytes)
        }
        fileSeq += 1
        sourceSeq += 1
        additions.push(file)
        newFileRefs.set(file.id, copy.pathRef)
        if (libraryOrigin) additionOrigins.set(file.id, libraryOrigin)
      }
    } catch (batchError) {
      // 本批复制中途失败：尽力回收已复制的副本（DB 侧尚无任何行，回收后回到
      // 零复制零写入状态）；单个回收失败记 task_event，不掩盖原始错误。
      for (const pathRef of batchCopiedRefs) {
        try {
          await this.store.removeFile(pathRef)
        } catch (reclaimError) {
          const message =
            reclaimError instanceof Error ? reclaimError.message : String(reclaimError)
          appendTaskEvent(this.db, {
            taskId,
            eventType: FILE_CLEANUP_FAILED_EVENT,
            errorCode: 'TASK_FILE_CLEANUP_FAILED',
            detail: { pathRef, message }
          })
        }
      }
      throw batchError
    }

    if (additions.length === 0) {
      // 所选内容全部重复：返回复用后的唯一集合，不递增版本（对齐 mock）。
      return clone(current.sourceFiles ?? [])
    }
    const next = applyFileCollectionChanged(
      { ...current, sourceFiles: [...(current.sourceFiles ?? []), ...additions] },
      nowIso()
    )
    // 资料库来源回链登记【审查 L6 收口】：事件随 saveTaskState 的聚合事务一并落库
    // （SaveAggregateOptions.taskEvents），聚合与回链要么同时提交、要么同时回滚，
    // 消除"文件行存在而事件缺失 → 重启后回链静默退化"的崩溃窗口。
    // 组装态（decorateLibraryOrigins）据此对照条目当前存在性计算回链/已删提示。
    const linkageEvents: NewTaskEvent[] = []
    for (const file of additions) {
      const origin = additionOrigins.get(file.id)
      if (origin && file.sourceId) {
        linkageEvents.push({
          taskId,
          eventType: LIBRARY_SOURCE_LINKED_EVENT,
          detail: {
            taskFileId: file.id,
            sourceId: file.sourceId,
            entryId: origin.entryId,
            entryName: origin.entryName
          }
        })
      }
    }
    this.saveTaskState(next, newFileRefs, { taskEvents: linkageEvents })
    return clone(next.sourceFiles ?? [])
  }

  async removeTaskFile(taskId: string, taskFileId: string): Promise<void> {
    this.assertSession()
    const record = getTaskById(this.db, taskId)
    this.assertFileCollectionEditable(record.status)

    // 行删除前回查物理副本位置：聚合保存会删除文件行，行没了就无法定位副本。
    const capturedPathRef = getTaskFilePathRef(this.db, taskId, taskFileId)
    const current = this.loadTaskState(taskId)
    if (current.targetFile?.id === taskFileId) {
      // 移除目标表：回退占位文案（对齐 mock），版本 +1 并清空结果域。
      const next = applyFileCollectionChanged(
        { ...current, originalFileName: MISSING_TARGET_FILE_NAME },
        nowIso()
      )
      delete next.targetFile
      this.saveTaskState(next)
      if (capturedPathRef) await this.removePhysicalCopies(taskId, [capturedPathRef])
      return
    }
    const before = current.sourceFiles?.length ?? 0
    const kept = (current.sourceFiles ?? []).filter((file) => file.id !== taskFileId)
    if (kept.length === before) {
      throw taskError('TASK_FILE_NOT_FOUND', '未找到要移除的任务文件', false)
    }
    const next = applyFileCollectionChanged({ ...current, sourceFiles: kept }, nowIso())
    this.saveTaskState(next)
    if (capturedPathRef) await this.removePhysicalCopies(taskId, [capturedPathRef])
  }

  // ===== 任务域：分析推进（load → 引擎 → save → 读回）=====

  async prepareTaskFiles(taskId: string): Promise<FillTaskState> {
    this.assertSession()
    const current = this.loadTaskState(taskId)
    // 完整性门槛按任务类型分叉【阶段 4】：填表任务需要目标表 + 来源；生成任务没有
    // 目标表概念（不构建 Form Schema 与字段决策），来源 ≥1 即可。
    if (current.taskType === 'generate') {
      // 生成任务提示词必填门禁【用户实测反馈】：草稿建立不再要求提示词（先选文件
      // 后补提示词合法），但准备/容量检查前必须补齐——real 模式远程登记会把当前
      // prompt 原文提交后端（后端按 generate 必带 prompt 拒绝空值），在此前置拦截
      // 避免注定失败的远程调用；mock 模式同口径，引擎生成也需要提示词。
      if (!current.prompt?.trim()) {
        throw taskError('TASK_PROMPT_REQUIRED', '生成任务必须填写任务提示词后才能准备文件', false)
      }
      if ((current.sourceFiles?.length ?? 0) === 0) {
        throw taskError('TASK_FILES_INCOMPLETE', '请至少选择一个来源文件', false)
      }
    } else if (!current.targetFile || (current.sourceFiles?.length ?? 0) === 0) {
      throw taskError('TASK_FILES_INCOMPLETE', '请选择一个目标工作簿和至少一个来源文件', false)
    }
    if (!['draft', 'failed', 'cancelled', 'preparing_files'].includes(current.status)) {
      throw taskError('TASK_STATE_MISMATCH', '当前任务状态不能准备文件', false)
    }
    // 韧性门禁【阶段 4】：物理副本缺失（组装态已置 failed + FILE_MISSING，见
    // decorateResilientState）不允许进入准备——继续推进只会把缺失副本当作可读输入，
    // 引导用户先移除缺失文件再重新选择。
    if (collectTaskFiles(current).some((file) => file.error?.code === FILE_MISSING_ERROR_CODE)) {
      throw taskError('TASK_FILES_NOT_READY', '存在物理副本缺失的文件，请移除后重新选择', false)
    }
    const now = nowIso()
    // 基础推进：进入 preparing_files，全部文件置 ready（对齐 mock）。生成任务没有
    // 目标表（setTargetFile 已拒绝），目标键按存在性条件展开。
    const base: FillTaskState = {
      ...current,
      status: 'preparing_files',
      progress: 12,
      error: undefined,
      decisions: [],
      ...(current.targetFile
        ? { targetFile: { ...current.targetFile, status: 'ready', error: undefined } }
        : {}),
      sourceFiles: (current.sourceFiles ?? []).map((file) => ({
        ...file,
        status: 'ready',
        error: undefined
      })),
      updatedAt: now
    }

    // 一次性读取失败注入：以 task_event 为持久标记（mock 时代是内存集合），
    // 重启与 retry 后都不会重复注入，下一次 prepare 确定性恢复。
    // real 模式两类任务都走真实后端【阶段 6 起填表任务接入远程登记与上传】，
    // 失败注入来自服务端 FILE_* 错误，跳过本地注入。
    const remoteTask = this.isRealBackend
    if (
      !remoteTask &&
      this.scenario === 'file_read_failed' &&
      !listTaskEvents(this.db, taskId).some((event) => event.eventType === FILE_READ_FAILURE_EVENT)
    ) {
      const sourceFiles = [...(base.sourceFiles ?? [])]
      const failedIndex = Math.max(0, sourceFiles.length - 1)
      sourceFiles[failedIndex] = {
        ...sourceFiles[failedIndex],
        status: 'failed',
        error: taskError('TASK_FILE_READ_FAILED', '无法读取来源文件，请移除后重试', true)
      }
      const failed: FillTaskState = {
        ...base,
        sourceFiles,
        status: 'failed',
        progress: 18,
        // 步骤条按类型分叉：生成任务定位到"适配来源材料"（四步序列首步），
        // 填表任务保持既有"准备任务文件"。
        steps:
          current.taskType === 'generate'
            ? generationStepsAt('adapt-inputs', 'failed')
            : stepsAt('prepare-files', 'failed'),
        error: taskError('TASK_FILE_READ_FAILED', '至少一个来源文件读取失败', true),
        updatedAt: now
      }
      this.saveTaskState(failed)
      appendTaskEvent(this.db, {
        taskId,
        eventType: FILE_READ_FAILURE_EVENT,
        status: 'failed',
        errorCode: 'TASK_FILE_READ_FAILED'
      })
      return clone(failed)
    }

    const prepared: FillTaskState = {
      ...base,
      // 容量复核已移除【2026-09】：准备完成即回到 draft（文件全部就绪），
      // "开始分析/开始生成"动作直接从 draft 推进，不再有 checking_context 中转态。
      status: 'draft',
      progress: 24,
      steps:
        current.taskType === 'generate'
          ? generationStepsAt('adapt-inputs', 'completed')
          : stepsAt('prepare-files', 'completed'),
      updatedAt: now
    }
    // real 模式：两类任务都先完成远程登记与整批上传（容量精算已随 capacity-check
    // 端点退役移除）——生成走既有远程准备，填表为阶段 6 新增（目标表在前整批上传）。
    if (remoteTask) {
      return current.taskType === 'generate'
        ? this.prepareRemoteGenerationTask(current, prepared, now)
        : this.prepareRemoteFormFillTask(current, prepared, now)
    }
    // prepare 完成时登记原件产物（original_excel 只增不改，同版本重复 prepare 幂等跳过；
    // 生成任务无目标表，登记自然跳过）。
    const { state, fact } = await this.registerOriginalArtifact(prepared, now)
    this.saveTaskState(state, new Map(), fact ? { artifactFacts: [fact] } : undefined)
    return this.loadTaskState(taskId)
  }

  /**
   * real 模式生成任务的准备编排【容量复核已移除，2026-09】：一次 IPC 内完成远程两步——
   * 1. createTask：client_task_id=本地任务 ID、task_type、file_set_hash=当前文件集
   *    指纹、prompt 原文；相同指纹幂等命中，指纹变化（重新执行改提示词/文件集）
   *    由服务端 restart_version 派生新 Analysis Version——与客户端"新版本完整重跑、
   *    旧版本保留"的聚合语义一一对应。返回 task_id 写入 fill_task.remote_task_id
   *    （该列由 updateTaskCore 维护，聚合更新路径不触碰）。
   * 2. uploadTaskFiles：从 task_file 的 path_ref 解析受控副本绝对路径（只在 Main 内）
   *    读取字节整批上传；服务端允许 created/files_received 重传，同输入重试天然幂等。
   *    服务端容量精算端点（capacity-check）已按产品决策删除，上传完成即可 generate。
   * 产出状态与 mock 口径对齐：progress 24、adapt-inputs completed。
   * 任一远程步骤失败：任务落 failed（错误码经 mapRemoteTaskError 归一、按阶段定位
   * 步骤条），错误原样抛给调用方。
   */
  private async prepareRemoteGenerationTask(
    current: FillTaskState,
    checking: FillTaskState,
    now: string
  ): Promise<FillTaskState> {
    const taskId = current.taskId
    const sourceFiles = current.sourceFiles ?? []
    const api = createTaskApi({ client: this.backendClient() })
    // 远程阶段标记：失败时据此定位步骤条（容量精算阶段已移除，仅剩上传首步）
    const phase = 'adapt-inputs'
    try {
      const created = await api.createTask({
        clientTaskId: this.remoteClientTaskId(taskId),
        taskType: 'generate',
        fileSetHash: computeFileSetHash(collectTaskFiles(current)),
        prompt: current.prompt ?? ''
      })
      updateTaskCore(this.db, taskId, { remoteTaskId: created.taskId })
      const uploads = sourceFiles.map((file) => {
        const pathRef = getTaskFilePathRef(this.db, taskId, file.id)
        if (!pathRef) {
          throw taskError('TASK_FILES_NOT_READY', `找不到来源文件副本：${file.fileName}`, false)
        }
        return {
          fileName: file.fileName,
          mimeType: file.mimeType,
          absolutePath: this.store.resolve(pathRef)
        }
      })
      await api.uploadTaskFiles({ taskId: created.taskId, files: uploads })
      const prepared: FillTaskState = {
        ...checking,
        progress: 24,
        steps: generationStepsAt('adapt-inputs', 'completed'),
        updatedAt: now
      }
      this.saveTaskState(prepared)
      return this.loadTaskState(taskId)
    } catch (error) {
      // 失败先落库（failed 可重试：重试会重新走 prepare → 幂等 createTask → 整批重传）。
      // 文件级错误同步标记（对齐 mock 读取失败口径）：retryTask 走"文件回 pending、
      // 回 draft"分支重新准备，避免落入不可推进态。
      const mapped = mapRemoteTaskError(error)
      // 文件级定位【用户实测反馈】：服务端适配/读取失败在 details.file_name 里点名
      // 元凶文件（如图片类 MarkItDown 提不出文本 → FILE_UNREADABLE），只标记该文件
      // 失败、其余保持 pending 等待重试，避免无辜文件陪绑红字；无定位信息（网络、
      // 容量等非文件错误）时保持整批标记的原口径（共用辅助见 markFilesByCulprit）。
      const markedFiles = markFilesByCulprit(sourceFiles, mapped, 'all-failed')
      this.saveTaskState({
        ...checking,
        status: 'failed',
        progress: 18,
        decisions: [],
        sourceFiles: markedFiles,
        steps: generationStepsAt(phase, 'failed'),
        error: mapped,
        updatedAt: nowIso()
      })
      throw mapped
    }
  }

  /**
   * real 模式填表任务的准备编排【阶段 6 步骤 11】：与生成路径同构的远程两步——
   * 1. createTask：task_type='form_fill'（提示词选填，缺省时不上送 prompt 键，
   *    服务端允许填表任务无提示词）；幂等键与生成一致（client_task_id +
   *    file_set_hash + prompt_hash 指纹），改文件集/提示词 → 指纹变化 →
   *    服务端 restart_version 派生新 Analysis Version，与本地新版本语义对应。
   * 2. uploadTaskFiles：上传清单 = 目标表在前 + 全部来源（经 path_ref 解析受控
   *    副本，analyze 阶段以 file_name 引用；与 computeFileSetHash 的规范序无关，
   *    服务端整批暂存不区分先后）。
   * 产出状态与 mock 口径对齐：progress 24、prepare-files completed。
   * 任一远程步骤失败：failed 落库（mapRemoteTaskError 归一 + 元凶文件标记 +
   * 步骤条定位 prepare-files），错误原样抛给调用方（重试幂等：重新 prepare 即
   * 幂等 createTask + 整批重传）。
   */
  private async prepareRemoteFormFillTask(
    current: FillTaskState,
    prepared: FillTaskState,
    now: string
  ): Promise<FillTaskState> {
    const taskId = current.taskId
    const api = createTaskApi({ client: this.backendClient() })
    try {
      const created = await api.createTask({
        clientTaskId: this.remoteClientTaskId(taskId),
        taskType: 'form_fill',
        fileSetHash: computeFileSetHash(collectTaskFiles(current)),
        // 填表提示词选填：undefined 时 createTask 不上送 prompt 键
        prompt: current.prompt
      })
      updateTaskCore(this.db, taskId, { remoteTaskId: created.taskId })
      // 上传清单：目标表在前 + 来源在后（analyze 声明校验以 file_name 引用整批）
      const uploads = collectTaskFiles(current).map((file) => {
        const pathRef = getTaskFilePathRef(this.db, taskId, file.id)
        if (!pathRef) {
          throw taskError('TASK_FILES_NOT_READY', `找不到任务文件副本：${file.fileName}`, false)
        }
        return {
          fileName: file.fileName,
          mimeType: file.mimeType,
          absolutePath: this.store.resolve(pathRef)
        }
      })
      await api.uploadTaskFiles({ taskId: created.taskId, files: uploads })
      // 登记原件产物【阶段 7 步骤 6，mock 对等补齐】：real 填表链路此前缺 original_excel
      // 产物行（mock prepare 既有登记）——确认写入的字节来源（findOriginalPathRef 按
      // 当前活动版本定位）与结果页产物列表均依赖该行；同版本重复 prepare 幂等跳过
      // （registerOriginalArtifact 内置 alreadyRegistered 门禁）。
      const { state, fact } = await this.registerOriginalArtifact(prepared, now)
      this.saveTaskState(state, new Map(), fact ? { artifactFacts: [fact] } : undefined)
      return this.loadTaskState(taskId)
    } catch (error) {
      // 失败落库口径与生成路径共用：错误映射 + 元凶文件标记（prepare 侧无点名时
      // 整批标 failed，对齐 mock 读取失败口径）+ 步骤条定位 prepare-files。
      const mapped = mapRemoteTaskError(error)
      const marked = markFilesByCulprit(collectTaskFiles(current), mapped, 'all-failed')
      const markedTarget = marked.find((file) => file.role === 'target_workbook')
      this.saveTaskState({
        ...prepared,
        status: 'failed',
        progress: 18,
        decisions: [],
        ...(markedTarget ? { targetFile: markedTarget } : {}),
        sourceFiles: marked.filter((file) => file.role === 'source'),
        steps: stepsAt('prepare-files', 'failed'),
        error: mapped,
        updatedAt: nowIso()
      })
      throw mapped
    }
  }

  /**
   * 触发填表分析【阶段 6 步骤 11 改为 async】：
   * - real：读目标表副本 → 真实构建 Form Schema → 触发 analyze 202 → 本地
   *   analyzing 快照 → Main 后台分析泵订阅 SSE（status 推进步骤条、done 决策写
   *   五表），方法触发即返回快照（Renderer 马上可进进度页）；
   * - mock：保持既有夹具链路零改动（IPC Handler 本就 await action，异步化对
   *   Renderer 的 invoke 调用零感知）。
   */
  async analyzeTask(taskId: string): Promise<FillTaskState> {
    this.assertSession()
    const current = this.loadTaskState(taskId)
    // 类型分叉防御【阶段 4】：生成任务不进入填表分析（不构建 Form Schema 与字段
    // 决策，不触碰五表），生成执行入口是 confirmTask 的生成分支。
    if (current.taskType === 'generate') {
      throw taskError('TASK_TYPE_MISMATCH', '生成任务不执行填表分析，请直接开始生成', false)
    }
    if (current.status !== 'draft') {
      throw taskError('TASK_STATE_MISMATCH', '只有完成文件准备的任务可以开始分析', false)
    }
    this.assertFilesReady(current)
    const now = nowIso()
    const started: FillTaskState = {
      ...current,
      status: 'analyzing',
      progress: 56,
      steps: stepsAt('direct-analysis', 'running'),
      error: undefined,
      decisions: [],
      updatedAt: now
    }
    // real 模式分派【阶段 6 步骤 11】：真实读取与远程触发；本地场景注入不参与
    // real 链路（失败注入来自服务端 FILE_*/PROVIDER_* 错误，与生成路径同口径）。
    if (this.isRealBackend) {
      return this.analyzeRemoteFormFillTask(current, started)
    }

    // 触发条件含来源文件名标记：在 Provider 启动健康时也能复现分析中途失败。
    const failure = analysisFailureForScenario(
      this.scenario,
      (current.sourceFiles ?? []).map((file) => file.fileName)
    )
    if (failure) {
      // 场景失败先落库（失败状态可重试），再把原始错误抛给调用方。
      this.saveTaskState(applyAnalysisFailure(started, failure, now))
      throw failure.error
    }

    // 决策/FormSchema 的字段 id 按版本全新生成（form_field.id 全局主键约束）。
    // 场景透传【阶段 8 步骤 3】：validation_failure 场景的夹具数据在引擎内注入
    // 可检出形态（非法电话候选/超长终值/时间倒挂对），供 confirm 时的真实校验器
    // 检出；其余场景夹具形状与既有完全一致。
    const version = current.analysisVersion ?? 1
    const decisions = buildDecisions(current.sourceFiles ?? [], version, this.scenario)
    // originalFileName 契约放宽后可能缺省（生成任务/未选目标）；Form Schema 构建仅在
    // 填表链路发生，此处置信目标文件存在，兜底防止 undefined 进入快照。
    const workbookName = current.originalFileName ?? current.targetFile?.fileName ?? '未命名工作簿'
    const next: FillTaskState = {
      ...started,
      formSchema: buildFormSchema(taskId, workbookName, version, this.scenario),
      decisions,
      status: reviewStatusFor(decisions),
      progress: 82,
      steps: stepsForReviewPhase(),
      updatedAt: now
    }
    this.saveTaskState(next)
    return this.loadTaskState(taskId)
  }

  /**
   * real 模式填表分析触发路径【阶段 6 步骤 11】：
   * 1. 读目标表副本字节 → readWorkbook → buildFormSchema（form-schema 模块真实
   *    构建，写入白名单）。目标表缺陷（副本缺失 TASK_FILES_NOT_READY、损坏/加密
   *    FILE_UNREADABLE、零字段 FORM_SCHEMA_INVALID）发生在分析开始前：原样抛出并
   *    落库 failed 态，步骤条定位 prepare-files（不进入 analyzing）。
   * 2. analyzing 快照（progress 56、direct-analysis running，镜像 mock started）
   *    先落本地，再 triggerAnalysis 提交 Form Schema 与来源声明；触发失败 → 既有
   *    失败落库（错误映射 + 元凶标记 + direct-analysis 定位）并抛出。
   * 3. 202 受理成功 → fire-and-forget 启动分析泵（SSE 订阅在后台推进）→ 返回快照。
   *    Form Schema 不在触发前单独落库：done 时与决策一起经聚合保存落五表
   *    （与 mock 决策产出态同构，保持聚合保存单一出口），期间由泵闭包携带。
   */
  private async analyzeRemoteFormFillTask(
    current: FillTaskState,
    started: FillTaskState
  ): Promise<FillTaskState> {
    const taskId = current.taskId
    const record = getTaskById(this.db, taskId)
    const remoteTaskId = record.remoteTaskId
    if (!remoteTaskId) {
      throw taskError(
        'TASK_STATE_MISMATCH',
        '任务尚未在真实后端登记，请重新准备文件后再分析',
        false
      )
    }
    const targetFile = current.targetFile
    if (!targetFile) {
      // prepareTaskFiles 门禁已保证填表任务必有目标表，此处为防御性兜底。
      throw taskError('TASK_FILES_NOT_READY', '任务缺少目标工作簿，不能开始分析', false)
    }
    // 目标表读取与 Form Schema 构建（失败定位 prepare-files，见方法注释第 1 步）
    let formSchema: NonNullable<FillTaskState['formSchema']>
    try {
      const targetRef = getTaskFilePathRef(this.db, taskId, targetFile.id)
      if (!targetRef) {
        throw taskError(
          'TASK_FILES_NOT_READY',
          `找不到目标工作簿副本：${targetFile.fileName}`,
          false
        )
      }
      let bytes: Buffer
      try {
        bytes = await readFile(this.store.resolve(targetRef))
      } catch {
        throw taskError(
          'TASK_FILES_NOT_READY',
          `目标工作簿副本读取失败：${targetFile.fileName}`,
          false
        )
      }
      const workbook = await readWorkbook(bytes, targetFile.fileName)
      formSchema = buildWorkbookFormSchema(taskId, workbook)
    } catch (error) {
      const mapped = normalizeEasyFillError(error)
      this.saveTaskState({
        ...current,
        status: 'failed',
        decisions: [],
        steps: stepsAt('prepare-files', 'failed'),
        error: mapped,
        updatedAt: nowIso()
      })
      throw mapped
    }
    // analyzing 快照先落本地：触发失败也有 analyzing 基线，步骤条定位 direct-analysis
    this.saveTaskState(started)
    try {
      const accepted = await createTaskApi({ client: this.backendClient() }).triggerAnalysis({
        taskId: remoteTaskId,
        formSchema,
        targetFileName: targetFile.fileName,
        sources: (current.sourceFiles ?? []).map((file) => ({
          sourceId: file.sourceId ?? '',
          fileName: file.fileName
        })),
        ...(current.prompt ? { prompt: current.prompt } : {})
      })
      // 受理成功：后台分析泵订阅 SSE（fire-and-forget，202 语义不等待分析完成）
      this.analysisPumps.run(
        taskId,
        (controller) =>
          this.consumeRemoteAnalysisStream(taskId, accepted.streamPath, formSchema, controller),
        formSchema
      )
      return this.loadTaskState(taskId)
    } catch (error) {
      // 触发失败：镜像生成触发失败口径（错误映射 + 元凶标记 + direct-analysis 定位）
      const mapped = mapRemoteTaskError(error)
      this.failAnalysisIfActive(taskId, mapped)
      throw mapped
    }
  }

  cancelTask(taskId: string): FillTaskState {
    this.assertSession()
    const current = this.loadTaskState(taskId)
    // draft 可取消【容量复核移除后】：准备完成态回到 draft（文件就绪），用户
    // 从"已就绪待开始"的任务上撤回仍走取消→重试恢复路径。
    if (!['draft', 'preparing_files', 'analyzing'].includes(current.status)) {
      throw taskError('TASK_NOT_CANCELLABLE', '当前任务状态不能取消', false)
    }
    const next: FillTaskState = {
      ...current,
      status: 'cancelled',
      error: taskError('TASK_CANCELLED', '任务已由用户取消', true),
      decisions: [],
      updatedAt: nowIso()
    }
    this.saveTaskState(next)
    // 生成中/分析中取消（analyzing 属可取消态）：本地置 cancelled 的同时中止后台
    // 生成流与分析流订阅，防止迟到的 done/error 事件覆盖本地终态（终态落库侧另有
    // analyzing 门禁双保险）。远端执行的协作取消由服务端流内取消机制负责，本调用
    // 不触碰远端端点。
    this.generationPumps.abort(taskId)
    this.analysisPumps.abort(taskId)
    // 直接返回刚保存的状态（retryable 为真值；读回路径按错误码还原，见 repairStateFidelity）。
    return clone(next)
  }

  retryTask(taskId: string): FillTaskState {
    this.assertSession()
    const current = this.loadTaskState(taskId)
    // retryable 语义按错误码还原（fill_task 只存 code/message，见引擎错误码表）。
    if (
      !['failed', 'cancelled'].includes(current.status) ||
      (current.error && !retryableForErrorCode(current.error.code))
    ) {
      throw taskError('TASK_NOT_RETRYABLE', '当前任务没有可重试的失败阶段', false)
    }
    const version = current.analysisVersion
    const targetId = current.targetFile?.id
    const sourceIds = (current.sourceFiles ?? []).map((file) => file.id)
    const hasFailedFile = collectTaskFiles(current).some((file) => file.status === 'failed')
    const now = nowIso()
    let next: FillTaskState
    if (hasFailedFile) {
      // 读取失败的重试：文件回 pending、回 draft，等待用户重新 prepare。
      next = {
        ...current,
        targetFile: current.targetFile
          ? { ...current.targetFile, status: 'pending', error: undefined }
          : undefined,
        sourceFiles: (current.sourceFiles ?? []).map((file) => ({
          ...file,
          status: 'pending',
          error: undefined
        })),
        status: 'draft',
        progress: 0,
        steps: initialStepsForTaskType(current.taskType),
        decisions: [],
        error: undefined,
        updatedAt: now
      }
    } else {
      next = {
        ...current,
        status: 'draft',
        progress: 24,
        steps: initialStepsForTaskType(current.taskType),
        decisions: [],
        error: undefined,
        updatedAt: now
      }
    }
    this.saveTaskState(next)
    // 防御式自检：retry 绝不能偷偷替换输入集合或 analysisVersion。
    if (
      next.analysisVersion !== version ||
      next.targetFile?.id !== targetId ||
      (next.sourceFiles ?? []).some((file, index) => file.id !== sourceIds[index])
    ) {
      throw taskError('TASK_RETRY_INVARIANT_BROKEN', '重试输入集合发生意外变化', false)
    }
    return this.loadTaskState(taskId)
  }

  submitReview(taskId: string, review: ReviewInput): FillTaskState {
    this.assertSession()
    const current = this.loadTaskState(taskId)
    if (!['awaiting_user_input', 'awaiting_confirmation'].includes(current.status)) {
      throw taskError('TASK_STATE_MISMATCH', '当前任务状态不能保存审核内容', false)
    }
    const now = nowIso()
    let next = current
    for (const input of review.decisions) {
      const field = next.decisions.find((decision) => decision.fieldId === input.fieldId)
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
      next = appendActivity(
        next,
        'review_saved',
        `已保存“${field.label}”的人工处理结果`,
        field.fieldId,
        now
      )
    }
    next = {
      ...next,
      status: reviewStatusFor(next.decisions),
      progress: next.decisions.some((decision) => decision.requiresReview) ? 82 : 88,
      updatedAt: now
    }
    this.saveTaskState(next)
    return this.loadTaskState(taskId)
  }

  async confirmTask(taskId: string): Promise<FillTaskState> {
    this.assertSession()
    const current = this.loadTaskState(taskId)
    // 任务类型分叉【阶段 4】：生成任务以 confirmTask 为"开始生成"入口——容量通过后
    // 直接走 生成 → markdown 产物登记 → completed，没有人工审核环节；填表任务保持
    // 既有"最终审核确认"语义（目标门禁 awaiting_confirmation 不变）。
    if (current.taskType === 'generate') {
      return this.confirmGenerationTask(current)
    }
    if (current.status !== 'awaiting_confirmation') {
      throw taskError('TASK_STATE_MISMATCH', '任务尚未进入最终审核状态', false)
    }
    const blocked = current.decisions.find(
      (decision) =>
        (decision.required && !decision.finalValue?.trim()) ||
        (decision.status === 'Conflict' && !decision.finalValue?.trim())
    )
    if (blocked) {
      throw taskError('TASK_REVIEW_BLOCKED', `“${blocked.label}”尚未完成，不能生成结果`, false)
    }
    // real 模式真实写入链路【阶段 7 步骤 6，替代阶段 6 的过渡拦断】：门禁复核通过后
    // 进入 写入 → resume 上送 → 产物登记 → completed 的同步序列；写入与提交失败
    // 均停留 awaiting_confirmation（用户输入与已写输出保留、可重试），不伪造成功。
    // mock 模式既有写入演示链路不受影响（下方原路径，错误码已收敛至 spec §4.13）。
    if (this.isRealBackend) {
      return this.confirmRemoteFillTask(current)
    }
    const now = nowIso()
    if (this.scenario === 'write_failure') {
      // 错误码收敛【阶段 7 步骤 6】：场景语义、文案与 retryable 不变，仅码字符串
      // 对齐 spec §4.13 的 EXCEL_WRITE_FAILED（旧自造码退役）。
      const error = taskError('EXCEL_WRITE_FAILED', 'Mock 写入失败，原始目标文件未被修改', true)
      this.saveTaskState({ ...current, status: 'failed', error, updatedAt: now })
      throw error
    }

    // 产物版本 = 输出产物序列 + 1（对齐 mock：第二次生成文件名带 _v2 后缀）。
    const storedArtifacts = listTaskArtifacts(this.db, taskId)
    const artifactVersion =
      storedArtifacts.filter((artifact) => artifact.artifactType === 'output_excel').length + 1
    // 填表完成路径置信目标已选定：originalFileName 缺省时回落目标文件名（契约放宽兜底）。
    const resultBaseName =
      current.originalFileName ?? current.targetFile?.fileName ?? '任务结果.xlsx'
    // 输出与报告命名统一走 excel-writer 的命名模块（与 real 链路同口径，产物名不漂移）。
    const outputFileName = buildFilledOutputFileName(resultBaseName, artifactVersion)
    const reportFileName = buildFilledReportFileName(resultBaseName, artifactVersion)

    // 输出 xlsx 占位：复制当前版本原件字节（mock 演示链路保持占位形态；real 模式的
    // 真实写入已由下方 confirmRemoteFillTask 接线）。原件来源经 locateOriginalRef
    // 统一入口（产物行优先，存量任务按目标文件副本回查兜底）。
    const originalRef = this.locateOriginalRef(taskId, current.targetFile)
    if (!originalRef) {
      throw taskError('EXCEL_WRITE_FAILED', '找不到可用的原件副本，无法生成结果', true)
    }
    const outputCopy = await this.store.copyIntoTask(
      taskId,
      this.store.resolve(originalRef),
      'target_workbook'
    )

    // 校验与报告管线【阶段 8 步骤 3 双轨归一】：与 real 链路共用同一校验器——
    // validateConfirmedFill 对 mock 的原件字节副本输出做同样的读回核对（占位字节
    // 非 xlsx 时按读回失败降级为 warning，见该函数注释）；validation_failure 场景
    // 的决策数据已在分析期由引擎注入可检出形态（非法电话/超长值/时间倒挂对），
    // 夹具文案注入（validationIssuesFor）已删除，issues 一律来自真实校验器。
    const issues = await this.validateConfirmedFill(current, outputCopy.pathRef, undefined, true)
    const report = deriveFillReport(
      taskId,
      current.decisions,
      issues,
      this.reportContextFor(current)
    )
    const reportCopy = await this.writeTaskTextFile(
      taskId,
      JSON.stringify(report, null, 2),
      '.json'
    )

    const outputDto = {
      artifactId: `${taskId}-artifact-${artifactVersion}`,
      artifactType: 'output_excel' as const,
      version: artifactVersion,
      fileName: outputFileName,
      createdAt: now
    }
    const reportDto = {
      artifactId: `${taskId}-report-${artifactVersion}`,
      artifactType: 'report' as const,
      version: artifactVersion,
      fileName: reportFileName,
      createdAt: now
    }
    let next: FillTaskState = {
      ...current,
      status: 'completed',
      progress: 100,
      steps: completedAnalysisSteps(),
      validationIssues: issues,
      artifacts: [...(current.artifacts ?? []), outputDto, reportDto],
      updatedAt: now
    }
    delete next.error
    next = appendActivity(
      next,
      'result_generated',
      `已生成结果文件 v${artifactVersion}`,
      undefined,
      now
    )
    this.saveTaskState(next, new Map(), {
      artifactFacts: [
        {
          artifactId: outputDto.artifactId,
          pathRef: outputCopy.pathRef,
          artifactType: 'output_excel',
          contentHash: outputCopy.contentHash
        },
        {
          artifactId: reportDto.artifactId,
          pathRef: reportCopy.pathRef,
          artifactType: 'report',
          contentHash: reportCopy.contentHash
        }
      ]
    })
    // 覆盖留痕与 real 链路对齐（审查 L9 + 修复轮 R2）：mock 演示链路同样按既有值
    // 覆盖字段落 overwrite_confirmed 审计行。调用位置与 real 分支一致——completed
    // 落库之后（先落库后审计：saveTaskState 失败的窗口内不产生孤儿审计行，重试
    // 不重复登记；审计自身尽力而为，失败降级 task_event 不阻断确认）。
    this.recordOverwriteConfirmation(next, now)
    return this.loadTaskState(taskId)
  }

  // ===== 内部：real 模式填表确认真实写入链路【阶段 7 步骤 6 / 阶段 8 步骤 3 校验接入】 =====
  //
  // 时序（单次 confirm IPC 内同步完成，无中间态落库——落库 filling/validating 会引入
  // 崩溃后"填写中/校验中"卡死的恢复洞，两枚举均保留给未来异步阶段，裁决与 filling
  // 同口径在 frontend-structure.md §8 登记）：
  // 1. 门禁复核已由 confirmTask 入口完成（必填/Conflict 阻断）；
  // 2. findOriginalPathRef 定位当前活动版本原件副本并读字节（原件不可变，OUT-002）；
  // 3. 按 Form Schema 白名单组装字段终值清单（空值/keep_empty 交写入器跳过）；
  // 4. writeFilledWorkbook 在内存产出新字节 → 确定性路径幂等落盘；
  // 5. 校验序列【阶段 8】：validateFill（四类值规则）+ validateWriteConsistency
  //    （读回已写输出文件字节核对白名单目标格）→ issues 落 validation_issue 表
  //    （既有先删后插通道）并随报告组装；校验 issue 不阻断完成（如实进报告，
  //    用户经"返回审核"修正后生成新产物版本）；读回失败按 FILE_UNREADABLE 语义
  //    降级为 warning issue（写入已成功，不虚构核对通过也不丢任务状态）；
  // 6. resumeTask 上送服务端收口（analyzed → completed，幂等/append 由服务端保证）；
  // 7. 成功后一次性保存：产物两行（output_excel + report）+ 覆盖确认 user_action
  //    留痕 + completed/progress 100。
  // 失败语义（任何一步失败都不保存任务状态、不伪造 completed）：
  // - 写入器/原件读取失败 → EXCEL_WRITE_FAILED（retryable，停留 awaiting_confirmation）；
  // - 白名单违规 → WRITE_RANGE_FORBIDDEN（retryable=false，文案提示检查目标表）；
  // - 校验序列不产生失败（issues 是数据不是异常，读回失败走 warning 降级）；
  // - resume 失败 → 同停留态，已写输出文件保留，错误信息说明可重试；
  //   同版本重试复用确定性路径与已写文件（白名单目标格等价即跳过重写）。

  private async confirmRemoteFillTask(current: FillTaskState): Promise<FillTaskState> {
    const taskId = current.taskId
    const remoteTaskId = getTaskById(this.db, taskId).remoteTaskId
    if (!remoteTaskId) {
      throw taskError(
        'TASK_STATE_MISMATCH',
        '任务尚未在真实后端登记，请重新准备文件后再确认',
        false
      )
    }
    // 原件副本：输出字节的唯一来源，经 locateOriginalRef 统一入口——优先当前活动
    // 版本的 original_excel 产物行；缺行时按目标文件行回查任务目录副本（兼容阶段 7
    // 波次 3 之前 prepare 的存量 real 任务，mock 分支同款口径）。两条路径均只读
    // 字节，不影响原件不可变约束（OUT-002）。
    const originalRef = this.locateOriginalRef(taskId, current.targetFile)
    if (!originalRef) {
      throw taskError('EXCEL_WRITE_FAILED', '找不到可用的原件副本，无法生成结果，请重试', true)
    }
    let originalBuffer: Buffer
    try {
      originalBuffer = await readFile(this.store.resolve(originalRef))
    } catch {
      // 副本物理缺失/读取失败：文件级写入失败（retryable），不暴露底层路径细节。
      throw taskError('EXCEL_WRITE_FAILED', '原件副本读取失败，无法生成结果，请重试', true)
    }

    // 字段终值清单：Form Schema 的 (sheet, targetRange) 即白名单本体，决策只提供
    // 终值与留痕事实；决策字段缺失对应 Schema 位置属白名单不变量破坏，拒绝整次。
    const writeFields = this.assembleFilledFields(current)

    // 确定性输出路径：tasks/<taskId>/outputs/filled_v<analysisVersion>_<outputVersion>.xlsx。
    // outputVersion = 既有 output_excel 产物行数 + 1——失败重试不递增（无产物行），
    // 重开再确认自然递增（vN+1），同版本重试恒命中同一路径。
    const analysisVersion = current.analysisVersion ?? 1
    const outputVersion =
      listTaskArtifacts(this.db, taskId).filter(
        (artifact) => artifact.artifactType === 'output_excel'
      ).length + 1
    const resultBaseName =
      current.originalFileName ?? current.targetFile?.fileName ?? '任务结果.xlsx'
    const outputFileName = buildFilledOutputFileName(resultBaseName, outputVersion)
    const outputPathRef = posix.join(
      'tasks',
      taskId,
      'outputs',
      `filled_v${analysisVersion}_${outputVersion}.xlsx`
    )

    // 写入器纯内存产出（两阶段复核：任一字段失败零写入副作用）→ 幂等落盘。
    const resultBuffer = await writeFilledWorkbook({ originalBuffer, fields: writeFields })
    const outputFact = await this.materializeFilledOutput(outputPathRef, resultBuffer, writeFields)

    // 校验序列【阶段 8 步骤 3】：写入成功后、resume 上送前执行（时序见本区块头
    // 注释第 5 步）。issues 是数据不是异常——不阻断 resume 与完成。
    const issues = await this.validateConfirmedFill(current, outputFact.pathRef, writeFields)

    // resume 上送：服务端复核字段集合后收口 completed；失败停留 awaiting_confirmation
    // （已写输出保留），传输类失败统一改写为"可重试"口径的错误信息。
    // analysis_version 的权威来源是服务端计数器：本地 analysisVersion 按"输入集合
    // 语义变化"计数（建稿/加文件/改提示词各 +1），与服务端 restart 计数不一致
    //（E2E 真实链路实测曾因此 409 analysis_version_mismatch）；确认前 GET 一次
    // 服务端状态取当前值，重开再确认与重跑后的版本漂移自然自愈。
    try {
      const taskApi = createTaskApi({ client: this.backendClient() })
      const remoteStatus = await taskApi.getTaskStatus(remoteTaskId)
      await taskApi.resumeTask(remoteTaskId, {
        analysisVersion: remoteStatus.analysisVersion,
        fields: this.buildResumeFields(current.decisions),
        output: { fileName: outputFileName, contentHash: outputFact.contentHash }
      })
    } catch (error) {
      const mapped = mapRemoteTaskError(error)
      if (mapped.retryable || mapped.code.startsWith('BACKEND_')) {
        throw taskError(
          mapped.code,
          `Excel 已生成，提交服务端确认失败（${mapped.message}），可重试`,
          true
        )
      }
      // 服务端守卫拒绝（状态/版本/字段集合不一致）：服务端 message 已带可读原因，
      // 直传呈现并停留审核态（task-api 注释区登记的直传口径）。
      throw mapped
    }

    // 服务端已收口：本地一次性落 completed（此前任何失败都不产生产物行）。
    const now = nowIso()
    // 报告命名统一走 excel-writer 的命名模块（与 mock 链路同口径，产物名不漂移）。
    const reportFileName = buildFilledReportFileName(resultBaseName, outputVersion)
    // issues 来自上方真实校验序列（validateFill + validateWriteConsistency 读回核对），
    // 随报告 JSON 落盘并经 saveTaskState 的先删后插通道写 validation_issue 表。
    const report = deriveFillReport(
      taskId,
      current.decisions,
      issues,
      this.reportContextFor(current)
    )
    const reportCopy = await this.writeTaskTextFile(
      taskId,
      JSON.stringify(report, null, 2),
      '.json'
    )
    const outputDto = {
      artifactId: `${taskId}-artifact-${outputVersion}`,
      artifactType: 'output_excel' as const,
      version: outputVersion,
      fileName: outputFileName,
      createdAt: now
    }
    const reportDto = {
      artifactId: `${taskId}-report-${outputVersion}`,
      artifactType: 'report' as const,
      version: outputVersion,
      fileName: reportFileName,
      createdAt: now
    }
    let next: FillTaskState = {
      ...current,
      status: 'completed',
      progress: 100,
      steps: completedAnalysisSteps(),
      validationIssues: issues,
      artifacts: [...(current.artifacts ?? []), outputDto, reportDto],
      updatedAt: now
    }
    delete next.error
    next = appendActivity(
      next,
      'result_generated',
      `已生成结果文件 v${outputVersion}`,
      undefined,
      now
    )
    this.saveTaskState(next, new Map(), {
      artifactFacts: [
        {
          artifactId: outputDto.artifactId,
          pathRef: outputFact.pathRef,
          artifactType: 'output_excel',
          contentHash: outputFact.contentHash
        },
        {
          artifactId: reportDto.artifactId,
          pathRef: reportCopy.pathRef,
          artifactType: 'report',
          contentHash: reportCopy.contentHash
        }
      ]
    })
    // 覆盖确认留痕：completed 已落库后尽力登记（失败降级 task_event，不阻断确认）。
    this.recordOverwriteConfirmation(current, now)
    return this.loadTaskState(taskId)
  }

  /**
   * 组装写入器字段清单：决策终值 + Form Schema 白名单位置/类型/标签。
   * 决策字段在 Form Schema 中无对应位置（或位置缺失）时按白名单违规拒绝整次
   * （OUT-001：未知 field_id 不猜测位置、不部分写入）。
   */
  private assembleFilledFields(current: FillTaskState): FilledFieldWrite[] {
    const schemaFields = current.formSchema?.fields ?? []
    return current.decisions.map((decision) => {
      const schemaField = schemaFields.find((field) => field.id === decision.fieldId)
      if (!schemaField || !schemaField.sheet || !schemaField.targetRange) {
        throw taskError(
          'WRITE_RANGE_FORBIDDEN',
          `字段“${decision.label}”不在目标表白名单内，已取消本次全部写入，请检查目标表`,
          false
        )
      }
      return {
        fieldId: decision.fieldId,
        label: schemaField.label,
        sheet: schemaField.sheet,
        targetRange: schemaField.targetRange,
        dataType: schemaField.dataType,
        // 空值/keep_empty 交由写入器跳过（finalValue 缺省归一为 null）
        finalValue: decision.finalValue ?? null
      }
    })
  }

  /**
   * resume 上送字段组装：与该版本 analyzed 检查点决策集合一致的最小字段集
   * （field_id/action/final_value?/user_modified）。action 由冻结事实回推：
   * 无终值 → keep_empty；人工改过 → manual_input；Conflict 已选备选 →
   * select_candidate；其余 → accept。空串终值归一为 keep_empty（不发空字符串）。
   */
  private buildResumeFields(decisions: readonly FieldDecision[]): ResumeFieldSubmission[] {
    return decisions.map((decision) => {
      const finalValue = decision.finalValue?.trim() ? decision.finalValue : undefined
      if (finalValue === undefined) {
        return {
          fieldId: decision.fieldId,
          action: 'keep_empty',
          userModified: decision.userModified
        }
      }
      if (decision.userModified) {
        return {
          fieldId: decision.fieldId,
          action: 'manual_input',
          finalValue,
          userModified: true
        }
      }
      const selected =
        decision.selectedAlternativeIndex ?? decision.selectedCandidateIndex ?? undefined
      if (decision.status === 'Conflict' && selected !== undefined) {
        return {
          fieldId: decision.fieldId,
          action: 'select_candidate',
          finalValue,
          userModified: false
        }
      }
      return { fieldId: decision.fieldId, action: 'accept', finalValue, userModified: false }
    })
  }

  /**
   * confirm 链路的统一校验序列【阶段 8 步骤 3，mock/real 双轨归一】：
   * 1. validateFill——四类值规则（required/format/length/logic），输入当前
   *    FormSchema 字段与冻结决策终值，纯同步、不触碰文件；
   * 2. validateWriteConsistency——写入一致性核对：从磁盘真读回输出产物字节
   *    （非内存字节——只有真读回才能捕获"物化丢失/落盘损坏"形态），与
   *    assembleFilledFields 同一白名单清单逐格比对（compareCellValue 语义等价）。
   *
   * mock 演示链路（mockPlaceholderOutput=true）不进入读回核对：产物为原件
   * 副本占位，值核对不适用，收敛为单条解释性 warning（审查 B1，见
   * MOCK_WRITE_CONSISTENCY_PLACEHOLDER_ISSUE 注释）。
   *
   * 读回失败（物理读取失败或字节非 xlsx 解析失败）的裁决：按 FILE_UNREADABLE
   * 语义处理但不上抛——此时写入已成功（real 链路）或产物即占位副本（mock 演示
   * 链路，原件字节副本本就不是写入器产物），如实降级为一条任务级 warning
   * （WRITE_CONSISTENCY_UNREADABLE_ISSUE，不虚构核对通过），不阻断完成、不丢
   * 任务状态；validateWriteConsistency 内部对"工作表缺失/值不等价"产出的
   * write_consistency error 原样透传（那是真实可复核的核对结论）。
   */
  private async validateConfirmedFill(
    current: FillTaskState,
    outputPathRef: string,
    fields: readonly FilledFieldWrite[] = this.assembleFilledFields(current),
    mockPlaceholderOutput = false
  ): Promise<ValidationIssue[]> {
    // 值规则四类：Form Schema 缺失（防御分支，awaiting_confirmation 恒有 Schema）
    // 时仅剩决策自带信息可校验，不虚构字段元数据。
    const valueIssues = validateFill({
      fields: current.formSchema?.fields ?? [],
      decisions: current.decisions
    })
    if (mockPlaceholderOutput) {
      // mock 演示链路（审查 B1）：产物为原件副本占位，值核对整体不适用——
      // 单条解释性 warning 如实说明口径，不产出无修复路径的逐字段 error。
      return [...valueIssues, MOCK_WRITE_CONSISTENCY_PLACEHOLDER_ISSUE]
    }
    let writeIssues: ValidationIssue[]
    try {
      const outputBytes = await readFile(this.store.resolve(outputPathRef))
      // validateWriteConsistency 的入参契约是可变数组形态（模块冻结只读消费），
      // 这里以浅拷贝适配 readonly 视图，不改变校验语义。
      writeIssues = await validateWriteConsistency({
        outputBuffer: outputBytes,
        fields: [...fields]
      })
    } catch {
      writeIssues = [WRITE_CONSISTENCY_UNREADABLE_ISSUE]
    }
    return [...valueIssues, ...writeIssues]
  }

  /**
   * 输出文件幂等落盘：确定性路径已存在且与本次将写结果在白名单目标格上等价 →
   * 跳过重写复用既有字节（同版本重试，resume 是唯一失败点时的优化路径）；
   * 其余情形（首写/决策已变化/既有文件不可读）覆盖写入新字节。
   * 说明：exceljs 产出字节含 zip 时间戳、跨运行不确定，无法按字节 Hash 直接比对，
   * 故按"写入语义面"（白名单目标格值）判定等价——等价判定与写入一致性校验
   * 同源消费 compareCellValue 公共函数（阶段 8 步骤 3 接线，见下方私有判定）。
   */
  private async materializeFilledOutput(
    outputPathRef: string,
    resultBuffer: Buffer,
    fields: readonly FilledFieldWrite[]
  ): Promise<{ pathRef: string; contentHash: string }> {
    const absolute = this.store.resolve(outputPathRef)
    const existing = await readFile(absolute).catch(() => null)
    if (
      existing !== null &&
      (await this.filledOutputAlreadyMaterialized(existing, resultBuffer, fields))
    ) {
      return { pathRef: outputPathRef, contentHash: sha256Bytes(existing) }
    }
    await mkdir(dirname(absolute), { recursive: true })
    await writeFile(absolute, resultBuffer)
    return { pathRef: outputPathRef, contentHash: sha256Bytes(resultBuffer) }
  }

  // exceljs 类型声明自带模块内 Buffer 接口（extends ArrayBuffer），与 Node 的
  // Buffer 泛型不兼容；运行时 load 接受任意 Buffer 字节（收窄类型见模块级
  // XlsxLoadInput，write-filled-workbook / read-workbook 同法）。

  /**
   * 白名单目标格等价判定（复用判定专用，见 materializeFilledOutput 注释）：
   * 既有输出与本次将写结果在写入语义面等价即视为已物化。
   * - 非空终值：与 write_consistency 校验同源消费 compareCellValue——期望侧为
   *   审核冻结终值（本次结果刚由写入器从同一终值产出），实际侧为既有输出的
   *   exceljs 原生读回值（Date 等原生形态才能进入 date 比较分支）；
   * - 空终值（keep_empty）：写入器不触碰该格，"本次结果"与"既有输出"的该格都
   *   应保持原件值——保持严格全等判定（陈旧值检测：上次写过、本次改为保持为空
   *   的形态必须触发覆盖重写，compareCellValue 的空值恒等价语义不适合此面）。
   */
  private async filledOutputAlreadyMaterialized(
    existing: Buffer,
    result: Buffer,
    fields: readonly FilledFieldWrite[]
  ): Promise<boolean> {
    try {
      // 类型收窄与 load 调用统一走 read-workbook 导出（审查 D1 收敛）
      const existingBook = await loadWorkbookFromBytes(existing)
      const resultBook = await loadWorkbookFromBytes(result)
      const cellValueOf = (
        book: ExcelJS.Workbook,
        field: FilledFieldWrite
      ): { found: boolean; value: unknown } => {
        const sheet = book.getWorksheet(field.sheet)
        if (!sheet) return { found: false, value: null }
        return { found: true, value: sheet.getCell(topLeftAddressOf(field.targetRange)).value }
      }
      return fields.every((field) => {
        // keep_empty 谓词为 excel-writer 共享导出（审查 D2 收敛）
        if (isEmptyFinalValue(field.finalValue)) {
          // 未写入面：两本工作簿的该格都应是原件值（工作表缺失视为不可比，按
          // 未物化处理覆盖重写——安全默认）。
          const existingCell = cellValueOf(existingBook, field)
          const resultCell = cellValueOf(resultBook, field)
          if (!existingCell.found || !resultCell.found) return false
          return (
            normalizeCellForCompare(existingCell.value) ===
            normalizeCellForCompare(resultCell.value)
          )
        }
        // 写入面：语义等价判定消费公共函数（与 write_consistency 同源）。
        const existingCell = cellValueOf(existingBook, field)
        if (!existingCell.found) return false
        return compareCellValue(field.dataType, field.finalValue, existingCell.value)
      })
    } catch {
      // 既有输出不可读（损坏/被占用）：按未物化处理，覆盖重写（安全默认）
      return false
    }
  }

  /**
   * 覆盖确认留痕【FRM-005】：确认成功时若存在"已有值被覆盖"字段（existingValue
   * 非空且 ≠ finalValue 且 finalValue 非空），经仓储 appendAuditAction 落一行
   * action=overwrite_confirmed、detail_json={fields:[fieldId...]} 的审计行
   * （SQL 与列白名单归 task-record-repository，本层只组装审计语义）。id 由仓储
   * 生成 UUID，避开契约活动的 "-activity-N" 序号空间（读侧过滤后序号推算不漂移）。
   */
  private recordOverwriteConfirmation(state: FillTaskState, now: string): void {
    const schemaFields = state.formSchema?.fields ?? []
    const overwritten = state.decisions.filter((decision) => {
      const schemaField = schemaFields.find((field) => field.id === decision.fieldId)
      const existingValue = schemaField?.existingValue?.trim()
      const finalValue = decision.finalValue?.trim()
      return (
        existingValue !== undefined &&
        existingValue !== '' &&
        !!finalValue &&
        existingValue !== finalValue
      )
    })
    if (overwritten.length === 0) return
    const versionId = getActiveAnalysisVersion(this.db, state.taskId)?.id ?? null
    try {
      appendAuditAction(this.db, state.taskId, {
        analysisVersionId: versionId,
        action: 'overwrite_confirmed',
        detailJson: { fields: overwritten.map((decision) => decision.fieldId) },
        createdAt: now
      })
    } catch (error) {
      // 审计尽力而为：completed 已落库，登记失败不回滚确认（导出活动同型先例），
      // 降级为 task_event 供排查，字段清单不进事件（控制敏感面）。
      appendTaskEvent(this.db, {
        taskId: state.taskId,
        eventType: OVERWRITE_AUDIT_FAILED_EVENT,
        errorCode: 'OVERWRITE_AUDIT_WRITE_FAILED',
        detail: { message: error instanceof Error ? error.message : String(error) }
      })
    }
  }

  reopenTaskReview(taskId: string): FillTaskState {
    this.assertSession()
    const current = this.loadTaskState(taskId)
    // 类型分叉防御：生成任务没有审核环节（无字段决策），返回审核只会落入
    // 生成入口不接受的状态；需要重做时走 startRerun 编辑态。
    if (current.taskType === 'generate') {
      throw taskError('TASK_TYPE_MISMATCH', '生成任务不支持返回审核，请使用重新执行', false)
    }
    if (current.status !== 'completed') {
      throw taskError('TASK_STATE_MISMATCH', '只有已完成任务可以返回审核', false)
    }
    // real 模式对齐【阶段 7 步骤 6】：completed → awaiting_confirmation 后改值再确认，
    // confirmRemoteFillTask 的 outputVersion 按 output_excel 产物行数 +1 自然递增
    // （vN+1 确定性路径），resume 上送由服务端幂等 append 语义收口（completed 再确认
    // 不需要本地额外分支，与 mock 链路同一编排）。
    const now = nowIso()
    const next = appendActivity(
      { ...current, status: 'awaiting_confirmation', progress: 88, updatedAt: now },
      'review_reopened',
      '已返回审核，下一次生成将保留为新版本',
      undefined,
      now
    )
    this.saveTaskState(next)
    return this.loadTaskState(taskId)
  }

  /**
   * 重新执行入口【阶段 4】：仅 completed/failed 任务可进入，进入后回到 draft 可编辑
   * 态——文件全部回 pending、清空结果域（report/输出引用/Form Schema/容量/错误）、
   * 步骤条按任务类型重置。分析版本号保持不变：新 Analysis Version 由后续输入变化
   * （改文件集合或改提示词，applyFileCollectionChanged / applyPromptChanged）派生，
   * 与文件集合编辑语义完全一致；旧版本行与旧产物由仓储不可变语义原样保留
   * （loadAggregate 的 artifacts 列表跨版本全量读出）。
   */
  startRerun(taskId: string): FillTaskState {
    this.assertSession()
    const current = this.loadTaskState(taskId)
    if (!['completed', 'failed'].includes(current.status)) {
      throw taskError('TASK_NOT_RERUNNABLE', '只有已完成或失败的任务可以重新执行', false)
    }
    const now = nowIso()
    const next: FillTaskState = {
      ...current,
      status: 'draft',
      progress: 0,
      steps: initialStepsForTaskType(current.taskType),
      targetFile: current.targetFile
        ? { ...current.targetFile, status: 'pending', error: undefined }
        : undefined,
      sourceFiles: (current.sourceFiles ?? []).map((file) => ({
        ...file,
        status: 'pending',
        error: undefined
      })),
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
    this.saveTaskState(next)
    return this.loadTaskState(taskId)
  }

  /**
   * 修改任务提示词【阶段 4】：入参走 updateTaskPromptInputSchema 语义（prompt 缺省
   * = 清空，仅填表任务允许）。仅可编辑状态接受（与文件集合编辑同一门槛），提示词
   * 参与输入指纹——实际变化时与文件集合变化走同一编辑语义：版本 +1、回 draft、
   * 清空结果域；指纹一致（未变化）则不推进版本（对齐重复文件不递增版本）。
   */
  updateTaskPrompt(taskId: string, prompt?: string): FillTaskState {
    this.assertSession()
    // 纵深防御：绕过 IPC 边界直接调用（单测）时同样过更新契约（trim 与长度上限）。
    const { taskId: id, prompt: normalized } = updateTaskPromptInputSchema.parse({
      taskId,
      prompt
    })
    const record = getTaskById(this.db, id)
    this.assertFileCollectionEditable(record.status)
    // 生成任务的提示词必填：清空（prompt 缺省）拒绝。
    if (record.taskType === 'generate' && normalized === undefined) {
      throw taskError('TASK_PROMPT_REQUIRED', '生成任务必须保留任务提示词，不能清空', false)
    }
    const current = this.loadTaskState(id)
    if (computePromptHash(current.prompt) === computePromptHash(normalized)) {
      return clone(current)
    }
    const now = nowIso()
    // 先合入新提示词再推进版本：applyPromptChanged 的调用契约（引擎注释）即如此，
    // 新版本行创建时随 state.prompt 落库（analysis_version.prompt 是唯一存储点）。
    const merged: FillTaskState = { ...current }
    if (normalized === undefined) {
      delete merged.prompt
    } else {
      merged.prompt = normalized
    }
    const next = applyPromptChanged(merged, now)
    this.saveTaskState(next)
    return this.loadTaskState(id)
  }

  /**
   * 修改任务名称【用户实测反馈】：草稿建立后名称仍可编辑（先选文件、后补名称是
   * 合法顺序，建草稿时的默认名「未命名任务」需要可修正）。仅可编辑状态接受
   * （与文件集合/提示词编辑同一门槛）；名称不参与输入指纹——改名不派生新
   * Analysis Version、不回退状态、不使容量结论失效。名称相同（未变化）时直接
   * 返回当前快照，不产生任何写库行为（对齐提示词未变化不推进版本）。
   */
  updateTaskName(taskId: string, name: string): FillTaskState {
    this.assertSession()
    // 纵深防御：绕过 IPC 边界直接调用（单测）时同样过更新契约（trim 与长度上限）。
    const { taskId: id, name: normalized } = updateTaskNameInputSchema.parse({ taskId, name })
    const record = getTaskById(this.db, id)
    this.assertFileCollectionEditable(record.status)
    if (record.name === normalized) {
      return clone(this.loadTaskState(id))
    }
    // 只更新名称列（updated_at 由 updateTaskCore 统一打点），聚合域零触碰。
    updateTaskCore(this.db, id, { name: normalized })
    return this.loadTaskState(id)
  }

  /**
   * 生成任务执行路径【阶段 4 建立 / SSE 流式改造批次·步骤 8 重构】：文件就绪后的
   * "开始生成"（confirmTask 按 taskType 分叉进入；容量门禁已移除，2026-09）。
   *
   * 流式编排（real 与 mock 同一出口，UI 代码路径唯一）：
   * 1. 触发（real：POST /generate 202 受理；mock：等价的本地触发）后立即置本地
   *    analyzing 快照并返回——Renderer 马上可导航进度页，15s 默认超时不再作用于
   *    生成本体（改造前同步阻塞的核心隐患顺带修复）；
   * 2. Main 后台持有事件流（real：SSE 订阅；mock：本地泵），delta 累积入内存
   *    StreamSession 并推 tasks:generation-stream；
   * 3. done → 复用既有写盘/指纹对账/产物登记/completed 落库路径；error/cancelled
   *    → 复用既有失败/取消映射。
   * 失败注入（mock）沿用既有机制（generationFailureForScenario），改为在流内以
   * error 事件呈现（与真实服务端失败同形态），不再从 confirmTask 同步抛出。
   */
  private async confirmGenerationTask(current: FillTaskState): Promise<FillTaskState> {
    const taskId = current.taskId
    if (current.status !== 'draft') {
      throw taskError('TASK_STATE_MISMATCH', '生成任务需先完成文件准备', false)
    }
    this.assertFilesReady(current)
    const now = nowIso()
    // real 模式分派【阶段 5 步骤 10 → SSE 批次改为触发 + 流式订阅】。
    if (this.isRealBackend) {
      return this.confirmRemoteGenerationTask(current, now)
    }
    // mock 对等：触发产物与失败判定在入口同步确定（确定性夹具），推送与终态
    // 对账走与 real 完全相同的 StreamSession + 后台泵路径。
    const artifactVersion =
      listTaskArtifacts(this.db, taskId).filter((artifact) => artifact.artifactType === 'markdown')
        .length + 1
    const markdown = buildGenerationMarkdown(
      current.sourceFiles ?? [],
      current.prompt ?? '',
      artifactVersion
    )
    const failure = generationFailureForScenario(
      this.scenario,
      (current.sourceFiles ?? []).map((file) => file.fileName)
    )
    const analyzing = generationAnalyzingState(current, now)
    this.generationStreams.begin(taskId, now)
    this.saveTaskState(analyzing)
    this.generationPumps.run(taskId, (controller) =>
      this.pumpMockGenerationStream(
        taskId,
        markdown,
        failure ? failure.error : null,
        current.analysisVersion ?? 1,
        artifactVersion,
        controller
      )
    )
    return this.loadTaskState(taskId)
  }

  /**
   * real 模式生成触发路径【SSE 流式改造批次·步骤 8】：POST /generate 202 受理
   * （prompt 原文重提交，服务端按创建时指纹比对一致性）→ 立即置本地 analyzing
   * 快照 + 登记 StreamSession → 后台持有 SSE 订阅 → 返回快照。
   * 触发失败（受理前）：与旧同步路径同口径落库并抛出（failed 定位 generate-output
   * 步骤、错误码经 mapRemoteTaskError 归一、元凶文件标记走共用辅助）。
   */
  private async confirmRemoteGenerationTask(
    current: FillTaskState,
    now: string
  ): Promise<FillTaskState> {
    const taskId = current.taskId
    const record = getTaskById(this.db, taskId)
    const remoteTaskId = record.remoteTaskId
    if (!remoteTaskId) {
      throw taskError(
        'TASK_STATE_MISMATCH',
        '任务尚未在真实后端登记，请重新准备文件后再生成',
        false
      )
    }
    // 产物版本在触发时固定：生成期间任务处于 analyzing，文件集不可编辑，版本稳定
    // （与旧同步路径同口径：UNIQUE(task_id, artifact_type, version) 的存量 +1）。
    const artifactVersion =
      listTaskArtifacts(this.db, taskId).filter((artifact) => artifact.artifactType === 'markdown')
        .length + 1
    const analyzing = generationAnalyzingState(current, now)
    try {
      const accepted = await createTaskApi({ client: this.backendClient() }).triggerGeneration({
        taskId: remoteTaskId,
        prompt: current.prompt ?? ''
      })
      // 受理成功：analyzing 快照落库（Renderer 马上可导航进度页）+ 会话登记，
      // SSE 订阅在后台推进（delta 累积推送、done/error/cancelled 终态对账）。
      this.generationStreams.begin(taskId, now)
      this.saveTaskState(analyzing)
      this.generationPumps.run(taskId, (controller) =>
        this.consumeRemoteGenerationStream(taskId, accepted.streamPath, artifactVersion, controller)
      )
      return this.loadTaskState(taskId)
    } catch (error) {
      const mapped = mapRemoteTaskError(error)
      this.saveGenerationFailure(analyzing, mapped)
      throw mapped
    }
  }

  // ===== 生成流式编排（SSE 流式改造批次·步骤 8）=====

  /** tasks:watch-generation 服务侧实现：返回运行中任务的流式快照（未运行为 null）。 */
  watchGeneration(taskId: string): GenerationWatchSnapshot | null {
    this.assertSession()
    return this.generationStreams.snapshot(taskId)
  }

  /**
   * 进程内事件订阅出口：主会话在 register-handlers 桥接到 webContents.send
   * （tasks:generation-stream 单向推送）。service 不直接触碰 Renderer（进程边界），
   * 负载为契约校验产物（generation-stream 契约，snake_case 原样）。返回解绑函数。
   */
  onGenerationStreamEvent(listener: GenerationStreamListener): () => void {
    return this.generationStreams.subscribe(listener)
  }

  // ===== 任务状态变更推送【用户实测反馈 2026-09-06】=====

  /**
   * 进程内订阅出口：register-handlers 桥接到 webContents.send（tasks:state-changed
   * 单向推送）。仅后台执行体（分析泵）在 Renderer 无感知的状态变化点调用 emit——
   * Renderer 主动发起的 IPC 路径（prepare/analyze 返回值即快照）不发射。返回解绑函数。
   */
  onTaskStateChanged(listener: TaskStateListener): () => void {
    this.taskStateListeners.add(listener)
    return () => {
      this.taskStateListeners.delete(listener)
    }
  }

  /** 后台状态变化广播：监听器异常只记日志，不阻断落库主流程。 */
  private emitTaskStateChanged(taskId: string, status: TaskStatus): void {
    for (const listener of this.taskStateListeners) {
      try {
        listener(taskId, status)
      } catch (error) {
        console.error(`[EasyFillService] 任务状态监听器执行异常：${taskId}`, error)
      }
    }
  }

  /** 清理入口（页面离场时主会话调用）：中止仍在进行的订阅并移除会话（快照此后为 null）。 */
  disposeGenerationStream(taskId: string): void {
    this.generationPumps.abort(taskId)
    this.generationStreams.clear(taskId)
  }

  /**
   * real 模式 SSE 消费循环：openEventStream 独立于 request() 的 15s 超时体系
   * （30s 心跳空闲超时 + Last-Event-ID 自动重连由传输层负责）；每个事件先经契约
   * 校验入会（坏事件在登记表内丢弃，不崩流），终态识别后主动 abort 订阅
   * （未到终态的断开由传输层自动重连续传）。
   * - done → 复用既有写盘/指纹对账/产物登记/completed 落库路径；
   * - error → 复用既有失败映射（mapRemoteTaskError + 元凶文件标记）；
   * - cancelled → 复用既有取消落库口径；
   * - 重连预算耗尽（传输层 reject）→ 按失败映射落库，不静默断流。
   */
  private async consumeRemoteGenerationStream(
    taskId: string,
    streamPath: string,
    artifactVersion: number,
    controller: AbortController
  ): Promise<void> {
    // 消费骨架见 stream-pump.ts（审查修复 L2）：apply=会话入表、终态 defer+abort、
    // 致命失败按失败映射落库——行为与抽取前逐事件一致。
    await consumeSseStream(this.openEventStream(), streamPath, controller, {
      apply: (raw) => this.generationStreams.apply(taskId, raw),
      onApplied: (applied, { defer, abort }) => {
        if (applied.event === 'done') {
          const { result } = applied.data
          abort()
          defer(() => this.finalizeGenerationRun(taskId, result, artifactVersion))
        } else if (applied.event === 'error') {
          const payload = applied.data.error
          const mapped = mapRemoteTaskError(
            createEasyFillError(payload.code, payload.message, payload.retryable, payload.details)
          )
          abort()
          defer(() => Promise.resolve(this.failGenerationIfActive(taskId, mapped)))
        } else if (applied.event === 'cancelled') {
          abort()
          defer(() => Promise.resolve(this.cancelGenerationRun(taskId)))
        }
      },
      // 重连预算耗尽等致命传输失败：任务置 failed（可重试），事件流不允许静默断掉。
      onFatal: (error) => this.failGenerationIfActive(taskId, mapRemoteTaskError(error))
    })
  }

  /** openEventStream 的绑定出口（消费骨架的最小调用形状，便于统一替换与测试）。 */
  private openEventStream(): OpenEventStream {
    return (streamPath, options) => this.backendClient().openEventStream(streamPath, options)
  }

  /**
   * mock 模式生成流泵：与 real 共用 StreamSession 登记表、推送出口与终态对账路径。
   * 事件序对齐服务端冻结契约：meta → status×4（四节点）→ delta×N（确定性 Markdown
   * 按行切块，拼接与产物全文逐字符一致）→ done；场景失败在 generate_output 节点转
   * error 事件（不产 delta）。事件间隔默认 30ms（生产演示节奏），间隔等待可被取消
   * （页面离场清理即中止泵）。事件同样先经 generationStreamEventSchema 校验再入会。
   */
  private async pumpMockGenerationStream(
    taskId: string,
    markdown: string,
    failure: EasyFillError | null,
    analysisVersion: number,
    artifactVersion: number,
    controller: AbortController
  ): Promise<void> {
    // seq 即事件 id（单调递增），delta 载荷内的 seq 与事件 id 同值（对齐服务端口径）。
    let seq = 0
    let first = true
    const event = (type: string, data: (seq: number) => unknown): RawGenerationStreamEvent => {
      seq += 1
      return { event: type, id: seq, data: data(seq) }
    }
    const emit = async (raw: RawGenerationStreamEvent): Promise<boolean> => {
      // 间隔只作用于事件之间（首个事件立即推送）；abort 后立即停止泵。
      if (controller.signal.aborted) return false
      if (!first) await sleepCancellable(this.mockStreamIntervalMs, controller.signal)
      first = false
      if (controller.signal.aborted) return false
      this.generationStreams.apply(taskId, raw)
      return true
    }
    const binding = defaultProviderBinding()
    if (
      !(await emit(
        event('meta', () => ({
          request_id: `mock-${taskId}-v${artifactVersion}`,
          task_id: taskId,
          analysis_version: analysisVersion,
          provider: { provider_id: binding.providerId, model_id: binding.modelId },
          replayed: false
        }))
      ))
    ) {
      return
    }
    // 节点状态只在工作流真实到达时发布（进度不撒谎）：失败场景终止于 generate_output；
    // validate 节点在真实工作流位于模型调用之后（backend test_generation_stream 契约
    // 锁定的时序），因此 Mock 对等路径也必须在 delta 全部发完后再发 validate——
    // 成功路径事件序为 meta→status×3→delta×N→status(validate)→done，与真实后端一致。
    const phases = ['verify_files', 'adapt_inputs', 'generate_output'] as const
    for (const phase of phases) {
      if (!(await emit(event('status', () => ({ phase, started_at: nowIso() }))))) {
        return
      }
    }
    if (failure) {
      if (
        await emit(
          event('error', () => ({
            error: { code: failure.code, message: failure.message, retryable: failure.retryable },
            last_seq: seq
          }))
        )
      ) {
        this.failGenerationIfActive(taskId, failure)
      }
      return
    }
    for (const chunk of chunkMarkdownByLine(markdown)) {
      if (!(await emit(event('delta', (current) => ({ seq: current, text: chunk }))))) {
        return
      }
    }
    if (!(await emit(event('status', () => ({ phase: 'validate', started_at: nowIso() }))))) {
      return
    }
    // done 载荷与旧同步响应同构：全文 + 指纹（本地计算的 content_hash 与写盘路径
    // 的 sha256 同源，终态对账必然一致——对账逻辑本身零改动，real/mock 共用）。
    const result: GenerationResultData = {
      task_id: taskId,
      status: 'completed',
      analysis_version: analysisVersion,
      markdown,
      artifact_meta: {
        artifact_type: 'markdown',
        content_hash: createHash('sha256').update(markdown, 'utf8').digest('hex'),
        character_count: markdown.length
      }
    }
    if (await emit(event('done', () => ({ result })))) {
      await this.finalizeGenerationRun(taskId, result, artifactVersion)
    }
  }

  /**
   * 生成成功终态对账【从旧同步路径原样迁移，写盘/指纹对账/产物登记/completed 落库
   * 零改动，仅调用来源改为流式 done】。产物正文按服务端 artifact_meta 指纹对账，
   * 不一致按生成产物无效失败（不登记半可信产物）；登记失败回收物理文件（孤儿补偿）。
   * 任务已被本地取消等并发终态优先：非 analyzing 不复活（DB 是终态单一事实源）。
   */
  private async finalizeGenerationRun(
    taskId: string,
    result: GenerationResultData,
    artifactVersion: number
  ): Promise<void> {
    const current = this.loadTaskState(taskId)
    if (current.status !== 'analyzing') return
    const now = nowIso()
    const write = await this.writeTaskTextFile(taskId, result.markdown, '.md')
    const artifactId = `${taskId}-markdown-${artifactVersion}`
    const artifactDto = {
      artifactId,
      artifactType: 'markdown' as const,
      version: artifactVersion,
      fileName: generationArtifactFileName(artifactVersion),
      createdAt: now
    }
    let next: FillTaskState = {
      ...current,
      status: 'completed',
      progress: 100,
      steps: completedGenerationSteps(),
      artifacts: [...(current.artifacts ?? []), artifactDto],
      updatedAt: now
    }
    delete next.error
    next = appendActivity(
      next,
      'result_generated',
      `已生成结果文件 v${artifactVersion}`,
      undefined,
      now
    )
    try {
      // 服务端产物指纹对账（防御性复核，服务端已自校验）：不一致不登记
      if (write.contentHash !== result.artifact_meta.content_hash) {
        throw taskError('GENERATION_OUTPUT_INVALID', '生成产物与服务端指纹不一致，已放弃登记', true)
      }
      this.saveTaskState(next, new Map(), {
        artifactFacts: [
          {
            artifactId,
            pathRef: write.pathRef,
            artifactType: 'markdown',
            contentHash: write.contentHash
          }
        ]
      })
    } catch (saveOrVerifyError) {
      // 孤儿补偿：产物文件已写盘但登记/对账失败时回收物理文件再抛回原错误
      try {
        await this.store.removeFile(write.pathRef)
      } catch (reclaimError) {
        const message = reclaimError instanceof Error ? reclaimError.message : String(reclaimError)
        appendTaskEvent(this.db, {
          taskId,
          eventType: FILE_CLEANUP_FAILED_EVENT,
          errorCode: 'TASK_FILE_CLEANUP_FAILED',
          detail: { pathRef: write.pathRef, message }
        })
      }
      throw saveOrVerifyError
    }
  }

  /**
   * 生成失败统一落库（触发失败与流式失败共用口径）：failed 定位 generate-output
   * 步骤、元凶文件标记走共用辅助 markFilesByCulprit（confirm 侧 noCulprit='untouched'，
   * 差异原因见该辅助注释）。
   */
  private saveGenerationFailure(base: FillTaskState, error: EasyFillError): void {
    this.saveTaskState({
      ...base,
      status: 'failed',
      error,
      decisions: [],
      sourceFiles: markFilesByCulprit(base.sourceFiles ?? [], error, 'untouched'),
      steps: generationStepsAt('generate-output', 'failed'),
      updatedAt: nowIso()
    })
  }

  /**
   * 流式生成失败落库（error 事件 / 重连耗尽 / 终态对账异常共用）：仅 analyzing 态
   * 写入——任务已被本地取消或重试推进时不覆盖（DB 终态单一事实源）。
   */
  private failGenerationIfActive(taskId: string, error: EasyFillError): void {
    const current = this.loadTaskState(taskId)
    if (current.status !== 'analyzing') return
    this.saveGenerationFailure(current, error)
  }

  /** SSE cancelled 终态：复用既有取消落库口径（cancelled + TASK_CANCELLED，可重试）。 */
  private cancelGenerationRun(taskId: string): void {
    const current = this.loadTaskState(taskId)
    if (current.status !== 'analyzing') return
    this.saveTaskState({
      ...current,
      status: 'cancelled',
      error: taskError('TASK_CANCELLED', '任务已由用户取消', true),
      decisions: [],
      updatedAt: nowIso()
    })
  }

  // ===== 填表分析流编排【阶段 6 步骤 11】=====
  // 形态镜像生成流泵（generationPumps 域 / consumeRemoteGenerationStream），差异：
  // - 事件契约用 analysisStreamEventSchema（填表流无 delta）；
  // - 不做文本累积（无 StreamSession——决策为结构化整体载荷，进度以步骤条/progress 表达）；
  // - done 载荷经 task-api 的 analysis_result 映射器转为客户端 FieldDecision[]，
  //   与本地构建的 Form Schema 一起经聚合保存落五表。

  /**
   * real 模式填表 SSE 消费循环：每个事件先经 analysisStreamEventSchema 校验
   * （坏事件丢弃记日志，不崩流）；status 事件按映射表推进本地 presentation
   * （步骤不回退，重连重放天然吸收）；done → 决策写五表；error → 既有失败映射；
   * cancelled → 既有取消落库；重连预算耗尽 → 先恢复对账再按失败落库。
   */
  private async consumeRemoteAnalysisStream(
    taskId: string,
    streamPath: string,
    formSchema: NonNullable<FillTaskState['formSchema']>,
    controller: AbortController
  ): Promise<void> {
    // 消费骨架见 stream-pump.ts（审查修复 L2）：apply=analysisStreamEventSchema 校验
    // （坏事件丢弃记日志）、status 即时推进 presentation、终态 defer+abort、
    // 致命失败先恢复对账——行为与抽取前逐事件一致。
    await consumeSseStream(this.openEventStream(), streamPath, controller, {
      apply: (raw) => {
        const parsed = analysisStreamEventSchema.safeParse({
          event: raw.event,
          id: normalizeStreamEventId(raw.id),
          data: raw.data
        })
        if (!parsed.success) {
          console.warn(
            `[EasyFillService] 任务 ${taskId} 收到未通过契约校验的 ${raw.event} 事件，已丢弃`
          )
          return null
        }
        return parsed.data
      },
      onApplied: (event, { defer, abort }) => {
        if (event.event === 'status') {
          this.applyAnalysisStatusEvent(taskId, event.data.phase)
        } else if (event.event === 'done') {
          abort()
          defer(() =>
            this.finalizeAnalysisRun(
              taskId,
              formSchema,
              mapAnalysisResult(event.data.result).fields
            )
          )
        } else if (event.event === 'error') {
          const payload = event.data.error
          const mapped = mapRemoteTaskError(
            createEasyFillError(payload.code, payload.message, payload.retryable, payload.details)
          )
          abort()
          defer(() => Promise.resolve(this.failAnalysisIfActive(taskId, mapped)))
        } else if (event.event === 'cancelled') {
          abort()
          defer(() => Promise.resolve(this.cancelAnalysisRun(taskId)))
        }
      },
      // 重连预算耗尽等致命传输失败：先恢复对账（远端可能已完成，done 窗口期丢失防护）
      onFatal: (error) => {
        void this.reconcileAnalysisRun(taskId, formSchema, mapRemoteTaskError(error))
      }
    })
  }

  /**
   * status 事件推进本地 presentation：按 ANALYSIS_PHASE_PRESENTATION 映射落库轻量
   * 更新（progress 单调不减；步骤条只在"不回退"时推进——触发快照已定位
   * direct-analysis running，早到的 verify_files 不把步骤条拉回 submit-batch）。
   * 仅 analyzing 态生效：本地已取消/失败时不覆盖终态（DB 终态单一事实源）。
   */
  private applyAnalysisStatusEvent(taskId: string, phase: GenerationStreamPhase): void {
    const mapping = ANALYSIS_PHASE_PRESENTATION[phase]
    if (!mapping) return
    const current = this.loadTaskState(taskId)
    if (current.status !== 'analyzing') return
    const targetIndex = current.steps.findIndex((step) => step.id === mapping.stepId)
    if (targetIndex < 0) return
    const highestActiveIndex = current.steps.reduce(
      (highest, step, index) => (step.status === 'pending' ? highest : index),
      -1
    )
    if (targetIndex < highestActiveIndex) return
    this.saveTaskState({
      ...current,
      progress: Math.max(current.progress, mapping.progress),
      steps: stepsAt(mapping.stepId, 'running'),
      updatedAt: nowIso()
    })
    // 后台推进广播：Renderer 即时刷新步骤条/进度（推送驱动，取代轮询依赖）
    this.emitTaskStateChanged(taskId, 'analyzing')
  }

  /**
   * 分析成功终态对账：入参为已映射的客户端 FieldDecision[]（done 路径经
   * mapAnalysisResult 转换——映射器内逐条 fieldDecisionSchema.parse 防御；恢复
   * 对账路径直接取 GET analysis_result 的已映射 fields），与本地构建的 Form
   * Schema 一起组装审核态（任一 requiresReview → awaiting_user_input，否则
   * awaiting_confirmation）经聚合保存落五表（form_schema/form_field/
   * field_decision/field_candidate/source_reference）——与 mock 决策产出态
   * （progress 82、stepsForReviewPhase）同构。
   * 终态门禁：落库前重读当前行，非 analyzing 不复活（本地取消/失败优先）。
   */
  private finalizeAnalysisRun(
    taskId: string,
    formSchema: NonNullable<FillTaskState['formSchema']>,
    decisions: readonly FieldDecision[]
  ): void {
    const current = this.loadTaskState(taskId)
    if (current.status !== 'analyzing') return
    const next: FillTaskState = {
      ...current,
      formSchema,
      decisions: [...decisions],
      status: reviewStatusFor(decisions),
      progress: 82,
      steps: stepsForReviewPhase(),
      updatedAt: nowIso()
    }
    delete next.error
    this.saveTaskState(next)
    // 终态广播（done 事件 / 恢复对账共用出口）：进度页据此即时跳转风险处理/审核页
    this.emitTaskStateChanged(taskId, next.status)
  }

  /** 分析失败统一落库（触发失败与流式失败共用）：元凶文件标记走共用辅助（noCulprit='untouched'，文件已在 prepare 验证就绪）。 */
  private saveAnalysisFailure(base: FillTaskState, error: EasyFillError): void {
    this.saveTaskState({
      ...base,
      status: 'failed',
      error,
      decisions: [],
      sourceFiles: markFilesByCulprit(base.sourceFiles ?? [], error, 'untouched'),
      steps: stepsAt('direct-analysis', 'failed'),
      updatedAt: nowIso()
    })
  }

  /**
   * 流式分析失败落库（error 事件 / 触发失败 / 对账后失败共用）：仅 analyzing 态
   * 写入——任务已被本地取消或重试推进时不覆盖（DB 终态单一事实源）。
   */
  private failAnalysisIfActive(taskId: string, error: EasyFillError): void {
    const current = this.loadTaskState(taskId)
    if (current.status !== 'analyzing') return
    this.saveAnalysisFailure(current, error)
    // 后台失败广播：进度页即时转入失败态（SSE error 事件 / 对账失败共用出口）
    this.emitTaskStateChanged(taskId, 'failed')
  }

  /** SSE cancelled 终态：复用既有取消落库口径（cancelled + TASK_CANCELLED，可重试）。 */
  private cancelAnalysisRun(taskId: string): void {
    const current = this.loadTaskState(taskId)
    if (current.status !== 'analyzing') return
    this.saveTaskState({
      ...current,
      status: 'cancelled',
      error: taskError('TASK_CANCELLED', '任务已由用户取消', true),
      decisions: [],
      updatedAt: nowIso()
    })
    // 后台取消广播（cancelled 事件到达出口）
    this.emitTaskStateChanged(taskId, 'cancelled')
  }

  /**
   * 分析泵异常终止后的恢复对账【阶段 6 步骤 11】：重连耗尽等致命失败时，远端
   * 可能已完成分析（done 事件窗口期丢失）——先经 GET analysis_result 对账补写
   * 决策（终态门禁同 finalizeAnalysisRun）；对账通道不可用或远端未完成时按失败
   * 映射落库。本地已终态（如用户取消）优先不复活，直接返回。
   */
  private async reconcileAnalysisRun(
    taskId: string,
    formSchema: NonNullable<FillTaskState['formSchema']>,
    error: EasyFillError
  ): Promise<void> {
    const current = this.loadTaskState(taskId)
    if (current.status !== 'analyzing') return
    const remoteTaskId = getTaskById(this.db, taskId).remoteTaskId
    if (remoteTaskId) {
      try {
        const status = await createTaskApi({ client: this.backendClient() }).getTaskStatus(
          remoteTaskId
        )
        if (status.analysisResult) {
          // 远端已 analyzed：以 GET 恢复通道的已映射决策补写（fields 已是客户端形状）
          this.finalizeAnalysisRun(taskId, formSchema, status.analysisResult.fields)
          return
        }
      } catch {
        // 对账通道失败：按原失败映射落库（不因对账故障掩盖原始错误）
      }
    }
    this.failAnalysisIfActive(taskId, error)
  }

  // ===== 字段草稿流编排【风险字段 AI 草稿批次·步骤 4】=====
  // 形态镜像生成流泵（generationPumps 域 / consumeRemoteGenerationStream），差异：
  // - 事件契约用 fieldDraftStreamEventSchema（会话登记表内校验）；
  // - 草稿是纯辅助动作：done/error/cancelled 只收束会话与订阅，全程不改
  //   FillTaskState、不落库——终值仍需人工 submitReview 才成为决策；
  // - 重连预算耗尽不做恢复对账（草稿无服务端可查状态），按可重试失败收束。

  /**
   * 触发风险字段的 AI 草稿流式生成【风险字段 AI 草稿批次·步骤 4】。
   *
   * 本地守卫（与后端仲裁双保险）：
   * - 仅 awaiting_user_input（风险处理页所在态）可触发，且 fieldId 必须命中
   *   检查点决策（与服务端"字段存在于检查点"守卫同口径）；
   * - 同任务已有在跑草稿会话时本地直接拒绝（TASK_INVALID_STATE +
   *   details.reason=field_draft_in_progress，与服务端 409 仲裁同码同义）。
   *
   * 分支：
   * - real：本地 formSchema 推导声明约束（缺失时约束缺省）→ task_file 副本
   *   （path_ref → store.resolve）重读全部来源字节 → triggerFieldDraft
   *   （multipart，材料过境即弃）→ fire-and-forget 草稿泵；返回触发回执；
   * - mock：本地确定性泵（buildFieldDraft 夹具 + mockStreamIntervalMs 节奏），
   *   回执无远端字段。
   * 触发失败（real 受理前）：错误经 mapRemoteTaskError 归一后原样抛出，不登记
   * 会话、不推送任何事件（草稿无任务级副作用，失败如实直达、可重试）。
   */
  async generateFieldDraft(taskId: string, fieldId: string): Promise<FieldDraftTriggerAck> {
    this.assertSession()
    // 纵深防御：绕过 IPC 边界直接调用（单测）时同样过冻结输入契约。
    const { taskId: id, fieldId: targetFieldId } = generateFieldDraftInputSchema.parse({
      taskId,
      fieldId
    })
    const current = this.loadTaskState(id)
    // 类型分叉防御：生成任务没有字段决策（无风险处理页），语义化拒绝。
    if (current.taskType === 'generate') {
      throw taskError('TASK_TYPE_MISMATCH', '生成任务没有字段决策，不能生成字段草稿', false)
    }
    if (current.status !== 'awaiting_user_input') {
      throw taskError('TASK_STATE_MISMATCH', '只有风险处理中的任务可以生成字段草稿', false)
    }
    if (!current.decisions.some((decision) => decision.fieldId === targetFieldId)) {
      throw taskError('TASK_FIELD_NOT_FOUND', '未找到要生成草稿的字段', false)
    }
    if (this.fieldDraftStreams.isActive(id)) {
      throw taskError('TASK_INVALID_STATE', '该任务已有字段草稿正在生成，请等待完成后再试', false, {
        reason: 'field_draft_in_progress'
      })
    }
    // 声明约束来自本地 Form Schema（客户端才有的字段约束事实；label/required
    // 由服务端从 analyzed 检查点取，不上送防自述漂移）——formSchema 缺失时约束
    // 整体缺省（防御性兜底：awaiting_user_input 任务正常必有 formSchema）。
    const field = current.formSchema?.fields.find((item) => item.id === targetFieldId)
    const declaration = {
      fieldId: targetFieldId,
      ...(field?.maxLength !== undefined ? { maxLength: field.maxLength } : {}),
      ...(field ? { dataType: field.dataType } : {}),
      ...(field ? { generative: field.generative } : {})
    }
    const now = nowIso()

    if (!this.isRealBackend) {
      // mock 对等链路：本地确定性泵（无远端流与回执远端字段），事件序与 real
      // 完全一致（meta→status×2→delta×N→done），共用会话登记表与推送出口。
      const draftText = buildFieldDraft(
        current.sourceFiles ?? [],
        field ? { id: field.id, label: field.label, maxLength: field.maxLength } : undefined
      )
      this.fieldDraftStreams.begin(id, targetFieldId, now)
      this.fieldDraftPumps.run(id, (controller) =>
        this.pumpMockFieldDraftStream(
          id,
          targetFieldId,
          draftText,
          current.analysisVersion ?? 1,
          controller
        )
      )
      return { fieldId: targetFieldId }
    }

    // real 分支：远程登记是 multipart 触发的前置（与 analyze 同口径）。
    const remoteTaskId = getTaskById(this.db, id).remoteTaskId
    if (!remoteTaskId) {
      throw taskError(
        'TASK_STATE_MISMATCH',
        '任务尚未在真实后端登记，请重新准备文件后再生成草稿',
        false
      )
    }
    const sourceFiles = current.sourceFiles ?? []
    if (sourceFiles.length === 0) {
      // 服务端守卫矩阵对空批次整体拒绝，本地前置对齐（正常链路 prepare 门禁
      // 已保证来源 ≥1，此处为防御性兜底）。
      throw taskError('TASK_FILES_NOT_READY', '任务没有来源材料，无法生成字段草稿', false)
    }
    // analyzed 后服务端零材料留存：从 task_file 副本重读全部来源文件字节一次性
    // 过境（请求结束即弃，计划 §2.3）；绝对路径只在 Main 内解析，Renderer 零路径。
    const uploads = sourceFiles.map((file) => {
      const pathRef = getTaskFilePathRef(this.db, id, file.id)
      if (!pathRef) {
        throw taskError('TASK_FILES_NOT_READY', `找不到来源文件副本：${file.fileName}`, false)
      }
      return {
        fileName: file.fileName,
        mimeType: file.mimeType,
        absolutePath: this.store.resolve(pathRef)
      }
    })
    let accepted
    try {
      accepted = await createTaskApi({ client: this.backendClient() }).triggerFieldDraft({
        taskId: remoteTaskId,
        files: uploads,
        request: declaration
      })
    } catch (error) {
      // 受理失败：不登记会话、不推送；错误归一后原样抛出（草稿无任务级副作用）。
      throw mapRemoteTaskError(error)
    }
    // 受理成功：登记会话 + fire-and-forget 草稿泵（202 语义，触发即回执）。
    this.fieldDraftStreams.begin(id, targetFieldId, now)
    this.fieldDraftPumps.run(id, (controller) =>
      this.consumeRemoteFieldDraftStream(
        id,
        targetFieldId,
        accepted.requestId,
        accepted.streamPath,
        controller
      )
    )
    return {
      fieldId: targetFieldId,
      requestId: accepted.requestId,
      streamPath: accepted.streamPath
    }
  }

  /** tasks:watch-field-draft 服务侧实现：返回草稿会话快照（无会话为 null；终态保留可读）。 */
  watchFieldDraft(taskId: string): FieldDraftWatchSnapshot | null {
    this.assertSession()
    return this.fieldDraftStreams.snapshot(taskId)
  }

  /**
   * 草稿事件进程内订阅出口：主会话在 register-handlers 桥接为
   * tasks:field-draft-stream 单向推送（负载 {taskId, fieldId, event}，event 为
   * 契约校验产物，snake_case 原样）。service 不直接触碰 Renderer（进程边界）。
   * 返回解绑函数。
   */
  onFieldDraftStreamEvent(listener: FieldDraftStreamListener): () => void {
    return this.fieldDraftStreams.subscribe(listener)
  }

  /** 清理入口（页面离场时主会话调用）：中止在跑泵并移除会话（快照此后为 null）。 */
  disposeFieldDraftStream(taskId: string): void {
    this.fieldDraftPumps.abort(taskId)
    this.fieldDraftStreams.clear(taskId)
  }

  /**
   * real 模式草稿 SSE 消费循环：每个事件先经会话登记表契约校验（坏事件丢弃
   * 记日志，不崩流）；终态事件（done/error/cancelled）识别后主动 abort 订阅。
   *
   * request_id 防错接防御（计划 §10 风险项）：首条 meta 的 request_id 必须与
   * 202 回执一致——第二次草稿触发会替换服务端任务总线，旧订阅断线重连后可能
   * 接到新总线的事件流；不一致即判错收束（GENERATION_INTERRUPTED 口径，可
   * 重试），防止把别的字段/别的请求的草稿增量写进本会话。
   *
   * 重连预算耗尽（传输层致命失败）：不做恢复对账（草稿无服务端可查状态——与
   * 生成/分析流的恢复通道差异是有意的：草稿是纯辅助动作，如实失败可重试，
   * 不伪造续传），按 error 口径收束会话。
   */
  private async consumeRemoteFieldDraftStream(
    taskId: string,
    fieldId: string,
    requestId: string,
    streamPath: string,
    controller: AbortController
  ): Promise<void> {
    // 消费骨架见 stream-pump.ts（审查修复 L2）：apply=会话入表、首条 meta 做
    // request_id 错接流防御、终态 abort（会话已在 apply 内封口）、致命失败按
    // 可重试失败收束——行为与抽取前逐事件一致。
    let metaSeen = false
    await consumeSseStream(this.openEventStream(), streamPath, controller, {
      apply: (raw) => this.fieldDraftStreams.apply(taskId, raw),
      onApplied: (applied, { abort }) => {
        if (applied.event === 'meta') {
          if (metaSeen) return
          metaSeen = true
          if (applied.data.request_id !== requestId) {
            // 错接流防御位：立即收束订阅并按 error 口径收束会话（合成事件经
            // fail 出口广播，Renderer 与其他 error 同形态呈现）。
            console.warn(
              `[EasyFillService] 草稿流 request_id 与回执不一致（任务 ${taskId} 字段 ${fieldId}），已判错收束`
            )
            abort()
            this.fieldDraftStreams.fail(taskId, {
              code: 'GENERATION_INTERRUPTED',
              message: '草稿流与受理回执不一致，已停止接收（可重试）',
              retryable: true
            })
          }
          return
        }
        if (
          applied.event === 'done' ||
          applied.event === 'error' ||
          applied.event === 'cancelled'
        ) {
          // 终态收束：会话已在 apply 内封口，主动 abort 结束订阅（未到终态的
          // 断开才由传输层自动重连续传）。
          abort()
        }
      },
      // 重连预算耗尽等致命传输失败：会话按可重试失败收束（不做对账，见方法注释）。
      onFatal: (error) => {
        console.error(`[EasyFillService] 草稿流订阅致命失败：${taskId}`, error)
        this.fieldDraftStreams.fail(taskId, {
          code: 'GENERATION_INTERRUPTED',
          message: '草稿流连接中断，已停止接收（可重试）',
          retryable: true
        })
      }
    })
  }

  /**
   * mock 模式草稿泵：与 real 共用会话登记表、推送出口与终态封口路径。事件序
   * 对齐服务端冻结契约（草稿工作流只发布 adapt_inputs/generate_output 两个
   * 节点——进度不撒谎，无 verify_files/validate）：meta → status×2 →
   * delta×N（确定性草稿文本按 12 字符切段，拼接与终值逐字符一致）→ done
   * （result.draft_text 为权威终值）。事件间隔走 mockStreamIntervalMs（生产
   * 默认 30ms 演示节奏，单测注入 0 消除等待），事件先过契约校验再入会。
   */
  private async pumpMockFieldDraftStream(
    taskId: string,
    fieldId: string,
    draftText: string,
    analysisVersion: number,
    controller: AbortController
  ): Promise<void> {
    // seq 即事件 id（单调递增），delta 载荷内的 seq 与事件 id 同值（对齐服务端口径）。
    let seq = 0
    let first = true
    const event = (type: string, data: (seq: number) => unknown): RawFieldDraftStreamEvent => {
      seq += 1
      return { event: type, id: seq, data: data(seq) }
    }
    const emit = async (raw: RawFieldDraftStreamEvent): Promise<boolean> => {
      // 间隔只作用于事件之间（首个事件立即推送）；abort 后立即停止泵。
      if (controller.signal.aborted) return false
      if (!first) await sleepCancellable(this.mockStreamIntervalMs, controller.signal)
      first = false
      if (controller.signal.aborted) return false
      this.fieldDraftStreams.apply(taskId, raw)
      return true
    }
    const binding = defaultProviderBinding()
    if (
      !(await emit(
        event('meta', () => ({
          request_id: `mock-${taskId}-${fieldId}`,
          task_id: taskId,
          analysis_version: analysisVersion,
          provider: { provider_id: binding.providerId, model_id: binding.modelId },
          replayed: false
        }))
      ))
    ) {
      return
    }
    for (const phase of ['adapt_inputs', 'generate_output'] as const) {
      if (!(await emit(event('status', () => ({ phase, started_at: nowIso() }))))) {
        return
      }
    }
    for (const chunk of chunkFieldDraftText(draftText)) {
      if (!(await emit(event('delta', (current) => ({ seq: current, text: chunk }))))) {
        return
      }
    }
    // done 载荷与 backend FieldDraftResultData 同构（终态权威文本）；终态封口
    // 在 apply 内完成，无落库动作（草稿不写 SQLite）。
    await emit(
      event('done', () => ({
        result: { task_id: taskId, field_id: fieldId, draft_text: draftText }
      }))
    )
  }

  async exportTask(taskId: string, artifactId: string): Promise<string> {
    this.assertSession()
    const current = this.loadTaskState(taskId)
    if (current.status !== 'completed' || !current.artifacts?.length) {
      throw taskError('TASK_NOT_EXPORTABLE', '任务尚未完成，暂时无法导出', false)
    }
    // 只允许导出当前任务已登记的产物，防止跨任务或伪造产物 ID。
    const artifact = current.artifacts.find((item) => item.artifactId === artifactId)
    if (!artifact) throw taskError('TASK_ARTIFACT_NOT_FOUND', '产物不存在或不属于当前任务', false)
    // 场景注入必须晚于状态与归属校验（对齐 mock）：非法产物不会被"文件被占用"掩盖。
    if (this.scenario === 'export_failure') {
      throw taskError('EXPORT_FILE_BUSY', '目标文件正在被占用，请关闭 Excel 后重试', true)
    }
    const pathRef = getArtifactPathRef(this.db, taskId, artifactId)
    if (!pathRef) throw taskError('TASK_ARTIFACT_NOT_FOUND', '产物不存在或不属于当前任务', false)

    const picked = await (
      await this.resolveDialogs()
    ).showSaveDialog({
      title: '导出产物',
      defaultPath: artifact.fileName
    })
    if (picked.canceled || !picked.filePath) throw cancelledSelectionError()
    await copyFile(this.store.resolve(pathRef), picked.filePath)

    // 文件已真实写盘：活动登记失败不得否定导出成功（对齐阶段 1 结果页同型修复），
    // 降级为 task_event 记录，避免用户重试导出再次弹保存对话框覆盖同一文件。
    const now = nowIso()
    const next = appendActivity(current, 'exported', `已导出 ${artifact.fileName}`, undefined, now)
    try {
      this.saveTaskState(next)
    } catch (activityError) {
      appendTaskEvent(this.db, {
        taskId,
        eventType: 'export_activity_save_failed',
        errorCode: 'EXPORT_ACTIVITY_SAVE_FAILED',
        detail: {
          artifactId,
          message: activityError instanceof Error ? activityError.message : String(activityError)
        }
      })
    }
    // 返回非本地路径引用：保存位置由系统对话框告知用户，Renderer 不接收路径。
    return `export://${artifactId}`
  }

  /**
   * 读取产物正文文本【阶段 4】：仅允许 markdown 与 report 两类文本产物（xlsx 二进制
   * 占位与 preview 不在可读范围），utf-8 读出，超过 1MB 按字节截断并置
   * truncated=true（契约 taskArtifactContentSchema）。不设任务状态门槛——重执行后
   * 任务回到 draft，旧版本产物仍必须可读（版本历史只读语义）。
   */
  async readArtifactContent(taskId: string, artifactId: string): Promise<TaskArtifactContent> {
    this.assertSession()
    // 任务不存在抛 TASK_NOT_FOUND（沿用仓储行级读取的统一语义）。
    getTaskById(this.db, taskId)
    const artifact = listTaskArtifacts(this.db, taskId).find(
      (item) => item.artifactId === artifactId
    )
    if (!artifact) {
      throw taskError('TASK_ARTIFACT_NOT_FOUND', '产物不存在或不属于当前任务', false)
    }
    if (artifact.artifactType !== 'markdown' && artifact.artifactType !== 'report') {
      throw taskError('TASK_ARTIFACT_NOT_READABLE', '仅支持读取 Markdown 与报告类产物的正文', false)
    }
    const pathRef = getArtifactPathRef(this.db, taskId, artifactId)
    if (!pathRef) {
      throw taskError('TASK_ARTIFACT_NOT_FOUND', '产物不存在或不属于当前任务', false)
    }
    let text: string
    try {
      text = await readFile(this.store.resolve(pathRef), 'utf8')
    } catch {
      // 物理文件缺失/不可读：按可重试错误上报（外部移动或删除所致），
      // 不让原始 Node 错误直达调用方。
      throw taskError('TASK_ARTIFACT_READ_FAILED', '产物正文文件读取失败，可能已被移动或删除', true)
    }
    return truncateUtf8Text(text, ARTIFACT_CONTENT_MAX_BYTES)
  }

  /**
   * 报告上下文（阶段 8 契约核对第 1 条）：confirm 链路组装报告时补充任务级
   * 版本/来源清单/Provider 信息，与仓储 loadAggregate 读回派生共用同一口径。
   * 版本缺省回落 1 与 mock 场景注入的既有防御语义一致（confirm 时版本恒已设置）。
   */
  private reportContextFor(state: FillTaskState): {
    analysisVersion: number
    sourceFiles: { sourceId: string; fileName: string; contentHash: string }[]
    providerBinding: FillTaskState['providerBinding']
  } {
    return {
      analysisVersion: state.analysisVersion ?? 1,
      sourceFiles: (state.sourceFiles ?? []).flatMap((file) =>
        file.sourceId
          ? {
              sourceId: file.sourceId,
              fileName: file.fileName,
              contentHash: file.contentHash
            }
          : []
      ),
      providerBinding: state.providerBinding
    }
  }

  // ===== 阶段 8 新 IPC 的服务方法（通道与契约已在计划步骤 1 冻结并注册 handler）=====
  // 四方法均已接入真实实现：readOutputPreview（步骤 5）、getCleanupSummary
  // （步骤 3）、listVersions/getVersionDetail（步骤 6，仓储只读查询）。

  /**
   * 读取输出 Excel 产物的预览矩阵【阶段 8 步骤 5】：仅 output_excel 产物可预览，
   * 归属校验沿用 readArtifactContent 先例（TASK_ARTIFACT_NOT_FOUND /
   * TASK_ARTIFACT_NOT_READABLE）；经产物 pathRef 读字节后交给纯函数模块
   * readOutputMatrix（200×40 截断如实标注）。物理读取失败抛 FILE_UNREADABLE
   * （不可重试，输出文件可能被移动——产物登记后用户可在导出目录外自行处置），
   * 不设任务状态门槛（旧版本产物只读可查，与 readArtifactContent 同语义）。
   */
  async readOutputPreview(taskId: string, artifactId: string): Promise<OutputPreview> {
    this.assertSession()
    // 任务不存在抛 TASK_NOT_FOUND（沿用仓储行级读取的统一语义）。
    getTaskById(this.db, taskId)
    const artifact = listTaskArtifacts(this.db, taskId).find(
      (item) => item.artifactId === artifactId
    )
    if (!artifact) {
      throw taskError('TASK_ARTIFACT_NOT_FOUND', '产物不存在或不属于当前任务', false)
    }
    if (artifact.artifactType !== 'output_excel') {
      throw taskError('TASK_ARTIFACT_NOT_READABLE', '仅支持预览已填写的 Excel 输出产物', false)
    }
    const pathRef = getArtifactPathRef(this.db, taskId, artifactId)
    if (!pathRef) {
      throw taskError('TASK_ARTIFACT_NOT_FOUND', '产物不存在或不属于当前任务', false)
    }
    let bytes: Buffer
    try {
      bytes = await readFile(this.store.resolve(pathRef))
    } catch {
      // 物理文件缺失/不可读：FILE_UNREADABLE（不可重试，计划步骤 1 契约点 8 登记
      // 的客户端读回场景），文案说明输出文件可能被移动，不让 Node 原始错误外泄。
      throw taskError('FILE_UNREADABLE', '输出文件读取失败，可能已被移动或删除', false)
    }
    const matrix = await readOutputMatrix(bytes)
    // fileName 由调用方从产物行注入（xlsx 字节内无原始文件名可恢复）。
    return { fileName: artifact.fileName, ...matrix }
  }

  /**
   * 删除前清理范围摘要【阶段 8 步骤 3 实现】：
   * - 本地计数恒可得：该任务的 task_file 行数（目标 + 来源副本）与 task_artifact
   *   行数（跨版本全量产物）直接查库聚合；
   * - remoteFiles 仅 real 模式且远端登记存在时经 GET /tasks/{id} 的
   *   temporary_files 摘要映射（camelCase 契约形状）；无登记行时服务端省略该键，
   *   映射为空数组（远端确无临时文件，与"查不到"区分）；
   * - mock 模式 / 任务尚未远程登记 / 远端查询失败 → remoteFiles: null（如实降级，
   *   调用方呈现"无法获取"文案，绝不伪造"已清理"状态）。
   */
  async getCleanupSummary(taskId: string): Promise<CleanupSummary> {
    this.assertSession()
    const record = getTaskById(this.db, taskId)
    const localFileCount = getTaskFiles(this.db, taskId).length
    const localArtifactCount = listTaskArtifacts(this.db, taskId).length
    const localCounts = { localFileCount, localArtifactCount }
    if (!this.isRealBackend || !record.remoteTaskId) {
      return { ...localCounts, remoteFiles: null }
    }
    try {
      const status = await createTaskApi({ client: this.backendClient() }).getTaskStatus(
        record.remoteTaskId
      )
      return { ...localCounts, remoteFiles: status.temporaryFiles ?? [] }
    } catch {
      // 远端不可达/查询失败：本地计数仍返回，远端面如实置 null（计划 §2.3 清理
      // 状态诚实原则——不可达时标注"无法获取"而非伪造状态）。
      return { ...localCounts, remoteFiles: null }
    }
  }

  /**
   * 历史版本列表【阶段 8 步骤 6，波次 3 由主会话接线】：只读查询 analysis_version
   * 摘要（版本号/时间/产物数/提示词片段），仓储函数已断言零写路径；会话语义与其
   * 他任务查询一致（任务不存在抛 TASK_NOT_FOUND）。
   */
  async listVersions(taskId: string): Promise<TaskVersionSummary[]> {
    this.assertSession()
    return listTaskVersionSummaries(this.db, taskId)
  }

  /**
   * 指定版本只读详情【阶段 8 步骤 6，波次 3 由主会话接线】：按版本号取决策/校验
   * 问题/重算报告/产物清单与提示词快照（report 经 deriveFillReport 按该版本数据
   * 重算；历史版本 issues 按数据模型事实如实返回空——validation_issue 任务级
   * 先删后插不随版本留存）。零写路径，供版本对比与历史查看消费。
   */
  async getVersionDetail(taskId: string, analysisVersion: number): Promise<TaskVersionDetail> {
    this.assertSession()
    return loadTaskVersionDetail(this.db, taskId, analysisVersion)
  }

  async deleteTask(taskId: string): Promise<void> {
    this.assertSession()
    const removed = deleteTaskById(this.db, taskId)
    if (!removed) throw taskError('TASK_NOT_FOUND', '未找到要删除的任务', false)
    // 行删成功才清目录；目录清理失败受控处理（不抛错）。
    // 注意：task_event 外键随任务行级联删除，已删除任务无法再追加事件，故改为
    // 在数据根追加 cleanup-failures.log（生产环境无控制台时仍可发现孤儿目录）。
    try {
      await this.store.removeTaskDir(taskId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const line = `${new Date().toISOString()} taskId=${taskId} error=${message}\n`
      await appendFile(join(this.dataRootDir, 'cleanup-failures.log'), line, 'utf8').catch(
        () => undefined
      )
      console.error(`[EasyFillService] 任务目录清理失败：${taskId}`, error)
    }
  }

  // ===== 诊断 / 设置 / Provider（步骤 9 真实化）=====

  /**
   * 系统诊断（真实统计）：
   * - 计数走仓储（owner 隔离：只统计当前登录用户的任务与资料库条目）；
   * - databaseSizeBytes 为库文件字节数；storageBytes 为库文件 + 任务受控副本目录
   *   （<tasksRootDir>/tasks）+ 资料库副本目录（提供 libraryRootDir 时）合计；
   * - schemaVersion 取自迁移链末位版本（MIGRATIONS 唯一入口，不在服务层执行 SQL）。
   */
  getDiagnostics(): SystemDiagnostics {
    const ownerLocalId = this.assertSession().user.id
    const taskCount = listTasksByOwner(this.db, ownerLocalId).length
    const libraryEntryCount = listLibraryEntries(this.db, ownerLocalId).total
    const databaseSizeBytes = this.databaseSizeBytes()
    const storageBytes =
      databaseSizeBytes +
      directorySizeBytes(join(this.tasksRootDir, 'tasks')) +
      (this.libraryRootDir ? directorySizeBytes(this.libraryRootDir) : 0)
    return {
      databaseSizeBytes,
      taskCount,
      libraryEntryCount,
      storageBytes,
      schemaVersion: schemaVersionLabel(),
      checkedAt: nowIso()
    }
  }

  /**
   * 导出诊断信息：经系统保存对话框写盘 JSON 快照，返回保存文件名。
   *
   * 快照只含聚合统计与版本号（getDiagnostics 同源），不含路径、凭据或任务正文；
   * 用户取消保存对话框与其他文件选择同样返回 FILE_SELECTION_CANCELLED。
   */
  async exportDiagnostics(): Promise<string> {
    this.assertSession()
    const snapshot = this.getDiagnostics()
    const picked = await (
      await this.resolveDialogs()
    ).showSaveDialog({
      title: '导出诊断信息',
      defaultPath: `easyfill-diagnostics-${snapshot.checkedAt.slice(0, 10)}.json`
    })
    if (picked.canceled || !picked.filePath) throw cancelledSelectionError()
    await writeFile(picked.filePath, JSON.stringify(snapshot, null, 2))
    return basename(picked.filePath)
  }

  getSettings(): AppSettings {
    this.assertSession()
    // localDataPath 由 Main 从真实数据根（库文件所在目录）派生，只读输出；
    // 内存态仅保留两项可编辑设置，Renderer 无法通过任何途径改写路径。
    return { ...this.settings, localDataPath: this.dataRootDir }
  }

  updateSettings(input: AppSettingsUpdateInput): void {
    this.assertSession()
    // 纵深防御：绕过 IPC 边界直接调用（单测）时同样过更新输入契约，
    // 严格模式拒绝 localDataPath 与任何未知字段。
    this.settings = appSettingsUpdateInputSchema.parse(input)
  }

  /**
   * Provider 状态按连接模式分派【阶段 5 步骤 9】：
   * - real：经 provider-api 拉取真实脱敏 Descriptor（strict 契约校验），任何失败原样
   *   抛出结构化错误——不吞错、不回落 Mock 夹具（数据诚实原则）；
   * - mock：维持既有夹具 + 场景注入口径（阶段 5 期间填表链路仍走 Mock）。
   * 方法改为 async（real 模式 HTTP 拉取是异步 I/O）：IPC Handler 本就 await action。
   */
  async getProviderStatus(): Promise<ProviderDescriptor> {
    this.assertOpen()
    if (this.settings.backendConnection === 'real') {
      return createProviderApi({ client: this.backendClient() }).getStatus()
    }
    const provider = clone(mockProvider)
    if (['ai_timeout', 'provider_rejected'].includes(this.scenario)) provider.health = 'degraded'
    if (this.scenario === 'token_expired') provider.authStatus = 'expired'
    return provider
  }

  /** 当前是否为真实后端连接模式（real）：各域分派点统一消费该谓词。 */
  private get isRealBackend(): boolean {
    return this.settings.backendConnection === 'real'
  }

  /**
   * 构造后端 HTTP 客户端【阶段 5 步骤 9 建立 / 步骤 10 接入鉴权头】：每次 real 模式
   * 调用按当前 settings 现建——设置页修改 flaskBaseUrl 或切换连接模式后立即生效，
   * 无需重启应用。鉴权头来源为 credential-store（register/login 成功后写入的 Token）。
   */
  private backendClient(): BackendClient {
    return new BackendClient({
      baseUrl: this.settings.flaskBaseUrl,
      fetch: this.injectedFetch,
      getToken: () => this.credentialStore.loadToken()
    })
  }

  // 安装标识缓存：app_meta 首读落库后终身不变（库文件随数据目录存亡），
  // 惰性读取一次即可，避免每次 createTask 都查 KV 表。
  private installIdCache: string | null = null

  /**
   * 远程幂等键（client_task_id）【阶段 6 步骤 12 缺陷修复】：由
   * `${install_id}/${taskId}` 确定 UUID。本地任务 ID 形如 task-direct-N、每个
   * 安装从 1 起序——裸上送会让两个独立安装（或卸载重装）登录同一账号时互相
   * 命中对方的远程任务并 restart 重开；任务类型不可变，"生成撞填表 ID"会让
   * analyze 被 409 拒绝。掺入安装标识后：同安装内幂等语义不变（重启后派生值
   * 稳定），跨安装各自登记互不干扰。派生为 UUID 形（sha256 截断加连字符，
   * 36 字符）以满足服务端冻结契约与 remote_task 列宽。
   */
  private remoteClientTaskId(taskId: string): string {
    this.installIdCache ??= getOrCreateInstallId(this.db)
    const digest = createHash('sha256').update(`${this.installIdCache}/${taskId}`).digest('hex')
    return [
      digest.slice(0, 8),
      digest.slice(8, 12),
      digest.slice(12, 16),
      digest.slice(16, 20),
      digest.slice(20, 32)
    ].join('-')
  }

  // ===== 内部：状态装载与保存 =====

  /**
   * 读取任务状态：行不存在抛 TASK_NOT_FOUND；已保存过聚合的任务走 loadAggregate
   * 完整重组；纯草稿（无版本行）由行数据 + 文件行 + 引擎默认值派生 draft 态。
   */
  private loadTaskState(taskId: string): FillTaskState {
    const record = getTaskById(this.db, taskId)
    return this.assembleTaskState(record)
  }

  private assembleTaskState(record: TaskRecord): FillTaskState {
    const state = loadAggregate(this.db, record.id)
    if (state) return this.decorateResilientState(repairStateFidelity(state))
    // 任务类型来自 fill_task 行的真实 task_type 列（002 起常驻），无版本行的
    // 纯草稿（历史数据）同样由行数据 + 文件行 + 引擎默认值派生 draft 态。
    return this.decorateResilientState(
      deriveDraftTaskState(record, getTaskFiles(this.db, record.id))
    )
  }

  /**
   * 韧性装饰【阶段 4 步骤 5】：组装态统一追加两类只读事实，任何分支都不抛异常——
   * 副本缺失只降级为文件级错误态，页面必须能正常打开：
   * 1. 物理存在性：逐文件回查 path_ref 并 resolve + existsSync；缺失置
   *    status='failed' + FILE_MISSING 文件级错误（retryable=false：需要用户移除
   *    重选，自动重试无意义）。若此前装饰已被后续保存持久化且副本恢复，则治愈回
   *    pending（只治愈本装饰写入的 FILE_MISSING，读取失败等其他错误交由重试流程）。
   * 2. libraryOrigin 回链：见 decorateLibraryOrigins。
   */
  private decorateResilientState(state: FillTaskState): FillTaskState {
    for (const file of collectTaskFiles(state)) {
      const pathRef = getTaskFilePathRef(this.db, state.taskId, file.id)
      const copyExists = pathRef !== null && this.physicalCopyExists(pathRef)
      if (copyExists) {
        if (file.status === 'failed' && file.error?.code === FILE_MISSING_ERROR_CODE) {
          file.status = 'pending'
          delete file.error
        }
      } else if (file.status !== 'failed' || !file.error) {
        // 覆盖两分支：正常文件缺失置错误；防御性补齐"failed 却无错误"的契约违例形状。
        file.status = 'failed'
        file.error = taskError(
          FILE_MISSING_ERROR_CODE,
          '任务文件副本缺失，请移除后重新选择文件',
          false
        )
      }
    }
    this.decorateLibraryOrigins(state)
    return state
  }

  /** 物理副本存在性检查：pathRef 非法（穿越/空值等 resolve 异常）同样按缺失处理。 */
  private physicalCopyExists(pathRef: string): boolean {
    try {
      return existsSync(this.store.resolve(pathRef))
    } catch {
      return false
    }
  }

  /**
   * 计算来源文件的资料库回链【阶段 4】：加入资料库来源时落下的 linkage 事件按
   * sourceId 关联条目——条目当前存在 → {deleted:false, entryName 取条目现名}；
   * 已删除 → {deleted:true, entryName 用加入时的条目名快照}；无 linkage 事件
   * （系统文件直接加入）→ 不携带 libraryOrigin。task_file 与 library_entry 零外键
   * 是既定架构（database-design §2.12，副本语义），事件流是回链唯一事实源。
   */
  private decorateLibraryOrigins(state: FillTaskState): void {
    const sources = state.sourceFiles ?? []
    if (sources.length === 0) return
    // 事件按时间序读取，同 sourceId 后写覆盖（正常流程一对一，移除后重新加入会追加新事件）。
    const linkageBySourceId = new Map<string, { entryId: string; entryName: string }>()
    for (const event of listTaskEvents(this.db, state.taskId)) {
      if (event.eventType !== LIBRARY_SOURCE_LINKED_EVENT) continue
      const detail = event.detail
      if (!isLibraryLinkDetail(detail)) continue
      linkageBySourceId.set(detail.sourceId, {
        entryId: detail.entryId,
        entryName: detail.entryName
      })
    }
    if (linkageBySourceId.size === 0) return
    // 性能：按 entryId 去重后一次批量查询（一次 IN 覆盖本任务全部来源，避免逐文件 N+1）。
    const entryIds = [...new Set([...linkageBySourceId.values()].map((link) => link.entryId))]
    const liveEntries = getLibraryEntriesByIds(this.db, state.userId, entryIds)
    for (const file of sources) {
      const linkage = file.sourceId ? linkageBySourceId.get(file.sourceId) : undefined
      if (!linkage) continue
      const live = liveEntries.get(linkage.entryId)
      file.libraryOrigin = live
        ? { entryId: linkage.entryId, entryName: live.name, deleted: false }
        : { entryId: linkage.entryId, entryName: linkage.entryName, deleted: true }
    }
  }

  /**
   * 保存聚合：files 的 pathRef 只有新复制文件携带真实值；已存在行传空串占位
   * （saveAggregate 仅对库中不存在的行读取 pathRef 走插入，已存在行走更新）。
   * fileSetHash 始终携带——文件集合变化产生新版本行时为必需项。
   */
  private saveTaskState(
    state: FillTaskState,
    newFileRefs: ReadonlyMap<string, string> = new Map(),
    options?: SaveAggregateOptions
  ): void {
    const files = collectTaskFiles(state)
    const existingIds = new Set(getTaskFiles(this.db, state.taskId).map((file) => file.id))
    const entries = files.map((file) => {
      const pathRef = newFileRefs.get(file.id)
      if (pathRef) return { file, pathRef }
      if (existingIds.has(file.id)) return { file, pathRef: '' }
      throw taskError('INTERNAL_ERROR', `任务文件缺少存储引用：${file.id}`, false)
    })
    saveAggregate(this.db, state, entries, {
      fileSetHash: computeFileSetHash(files),
      ...options
    })
  }

  // ===== 内部：任务 ID / 文件序号（从已有行推导，重启安全）=====

  private nextTaskId(): string {
    // 任务 ID 沿用 task-direct-N 形态；序号取【全表】最大已用值 + 1。
    // 修复【用户实测反馈 UNIQUE constraint failed: fill_task.id】：主键是表级唯一，
    // 此前按归属扫描——切换账号（演示用户 ↔ 真实后端账号）后新归属下序号从 1 重新
    // 计数，撞上其他账号已占用的 ID，建草稿直接以主键冲突崩溃（INTERNAL_ERROR）。
    let max = 0
    for (const id of listAllTaskIds(this.db)) {
      const match = /^task-direct-(\d+)$/.exec(id)
      if (match) max = Math.max(max, Number(match[1]))
    }
    return `task-direct-${max + 1}`
  }

  private nextFileSequence(state: FillTaskState): number {
    let max = 0
    for (const file of collectTaskFiles(state)) {
      const match = /-file-(\d+)$/.exec(file.id)
      if (match) max = Math.max(max, Number(match[1]))
    }
    return max + 1
  }

  private nextSourceSequence(state: FillTaskState): number {
    let max = 0
    for (const file of state.sourceFiles ?? []) {
      const match = /^source-(\d+)$/.exec(file.sourceId ?? '')
      if (match) max = Math.max(max, Number(match[1]))
    }
    return max + 1
  }

  // ===== 内部：断言辅助 =====

  private assertFileCollectionEditable(status: TaskStatus): void {
    if (!['draft', 'failed', 'cancelled'].includes(status)) {
      throw taskError('TASK_FILES_LOCKED', '分析期间不能修改任务文件集合', false)
    }
  }

  private assertFilesReady(state: FillTaskState): void {
    // 生成任务无目标表：来源 ≥1 且全部就绪即可（缺失副本已在组装态置 failed，此处拦截）。
    if (state.taskType === 'generate') {
      if (
        (state.sourceFiles?.length ?? 0) === 0 ||
        (state.sourceFiles ?? []).some((file) => file.status !== 'ready')
      ) {
        throw taskError('TASK_FILES_NOT_READY', '全部来源文件必须读取成功后才能继续', false)
      }
      return
    }
    const files = collectTaskFiles(state)
    if (
      !state.targetFile ||
      (state.sourceFiles?.length ?? 0) === 0 ||
      files.some((file) => file.status !== 'ready')
    ) {
      throw taskError('TASK_FILES_NOT_READY', '全部任务文件必须读取成功后才能继续', false)
    }
  }

  private databaseSizeBytes(): number {
    // 真实库文件大小（同步读元数据以保持 getDiagnostics 同步签名；文件缺失时回落 0）。
    try {
      return statSync(this.dbPath).size
    } catch {
      return 0
    }
  }

  // ===== 内部：对话框与物理副本 =====

  /**
   * 惰性创建资料库副本存储：首次从资料库加入来源材料时才构造（构造函数不强制
   * libraryRootDir，避免既有装配与单测被迫补配置）。
   * libraryRootDir 缺失属装配错误：生产 main/index.ts 恒注入 userData/library，
   * 缺省只可能来自装配缺陷或测试遗漏，静默降级会掩盖问题，故直接抛 INTERNAL_ERROR。
   */
  private resolveLibraryStore(): LibraryFileStore {
    if (!this.libraryFileStore) {
      if (!this.libraryRootDir) {
        throw taskError('INTERNAL_ERROR', '资料库存储根目录未配置，无法从资料库加入来源材料', false)
      }
      this.libraryFileStore = createLibraryFileStore(this.libraryRootDir)
    }
    return this.libraryFileStore
  }

  private async resolveDialogs(): Promise<EasyFillDialogs> {
    if (this.injectedDialogs) return this.injectedDialogs
    // 生产路径：延迟加载 electron，避免单测环境（node）解析原生模块；
    // electron 返回值的 filePaths/filePath 为可选字段，这里归一为非空数组语义。
    const { dialog } = await import('electron')
    return {
      showOpenDialog: async (options) => {
        const result = await dialog.showOpenDialog(options)
        return { canceled: result.canceled, filePaths: result.filePaths ?? [] }
      },
      showSaveDialog: async (options) => {
        const result = await dialog.showSaveDialog(options)
        return { canceled: result.canceled, filePath: result.filePath }
      }
    }
  }

  /**
   * 尽力清理已从任务文件集合移除的物理副本；失败记录 task_event，不阻断主流程。
   *
   * pathRef 必须在文件行被聚合保存删除**之前**回查（行删除后无从定位），
   * 因此入参是预先捕获的相对引用列表，而非文件 DTO。
   */
  private async removePhysicalCopies(taskId: string, pathRefs: string[]): Promise<void> {
    for (const pathRef of pathRefs) {
      try {
        await this.store.removeFile(pathRef)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        appendTaskEvent(this.db, {
          taskId,
          eventType: FILE_CLEANUP_FAILED_EVENT,
          errorCode: 'TASK_FILE_CLEANUP_FAILED',
          detail: { pathRef, message }
        })
      }
    }
  }

  // ===== 内部：产物物化 =====

  /**
   * prepare 完成时登记原件产物：从目标表受控副本再复制一份专属原件
   * （不与文件行共享引用，文件集合变化后原件仍可独立导出）。
   * 同版本重复 prepare 幂等跳过（产物行只增不改）。
   */
  private async registerOriginalArtifact(
    state: FillTaskState,
    now: string
  ): Promise<{ state: FillTaskState; fact?: ArtifactStorageFact }> {
    const version = state.analysisVersion ?? 1
    const artifactId = `${state.taskId}-original-v${version}`
    const alreadyRegistered = listTaskArtifacts(this.db, state.taskId).some(
      (artifact) => artifact.artifactId === artifactId
    )
    if (alreadyRegistered || !state.targetFile) return { state }

    const targetRef = getTaskFilePathRef(this.db, state.taskId, state.targetFile.id)
    if (!targetRef) {
      throw taskError('TASK_FILES_NOT_READY', '找不到目标工作簿副本，无法登记原件', false)
    }
    const copy = await this.store.copyIntoTask(
      state.taskId,
      this.store.resolve(targetRef),
      'target_workbook'
    )
    return {
      state: {
        ...state,
        artifacts: [
          ...(state.artifacts ?? []),
          {
            artifactId,
            artifactType: 'original_excel' as const,
            version,
            fileName: state.targetFile.fileName,
            createdAt: now
          }
        ]
      },
      fact: {
        artifactId,
        pathRef: copy.pathRef,
        artifactType: 'original_excel',
        contentHash: copy.contentHash
      }
    }
  }

  /** 定位当前活动版本的原件产物引用（输出 xlsx 的字节来源）。 */
  private findOriginalPathRef(taskId: string): string | null {
    const activeVersion = getActiveAnalysisVersion(this.db, taskId)
    if (!activeVersion) return null
    const original = listTaskArtifacts(this.db, taskId).find(
      (artifact) =>
        artifact.artifactType === 'original_excel' &&
        artifact.analysisVersionId === activeVersion.id
    )
    return original ? getArtifactPathRef(this.db, taskId, original.artifactId) : null
  }

  /**
   * 原件字节来源的统一入口（mock 与 real 确认链路共用，修复轮 R1 收敛）：
   * 优先取当前活动版本的 original_excel 产物行；缺行时按目标文件行回查任务目录
   * 副本——兼容阶段 7 波次 3 之前 prepare 的存量 real 任务（当时链路未登记产物
   * 行，修复只对之后的 prepare 生效）。两条路径都只读字节，不影响原件不可变。
   */
  private locateOriginalRef(
    taskId: string,
    targetFile: FillTaskState['targetFile']
  ): string | null {
    return (
      this.findOriginalPathRef(taskId) ??
      (targetFile ? (getTaskFilePathRef(this.db, taskId, targetFile.id) ?? null) : null)
    )
  }

  /**
   * 把文本产物写成任务目录内的文本文件（reports/<uuid><ext>）：
   * 填表报告 JSON（.json）与生成任务 Markdown（.md）共用本写入路径。
   * 说明：task-file-store 本步骤仅允许追加 removeFile，文本产物写入由服务层直接
   * 落盘——路径仍经 store.resolve 的安全校验与目录约定，不越出任务目录；
   * contentHash 按写入内容计算，供产物登记（artifactFacts）复用。
   */
  private async writeTaskTextFile(
    taskId: string,
    content: string,
    extension: string
  ): Promise<{ pathRef: string; contentHash: string }> {
    const pathRef = posix.join('tasks', taskId, 'reports', `${randomUUID()}${extension}`)
    const absolute = this.store.resolve(pathRef)
    await mkdir(dirname(absolute), { recursive: true })
    await writeFile(absolute, content, 'utf8')
    return {
      pathRef,
      contentHash: createHash('sha256').update(content, 'utf8').digest('hex')
    }
  }
}
