import { ipcRenderer } from 'electron'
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
  TaskVersionDetail,
  TaskVersionSummary
} from '@shared/contracts/task'
import type { PagedResult } from '@shared/contracts/pagination'
import type {
  FieldDraftStreamEvent,
  GenerationStreamEvent,
  GenerationWatchSnapshot
} from '@shared/contracts/generation-stream'
import { IPC_CHANNELS } from '@shared/ipc-channels'
import { invokeEasyFill } from './invoke'

/**
 * tasks:generation-stream 推送负载（SSE 流式改造批次）：taskId 为本地任务 ID，
 * event 为 SSE 事件 DTO 的契约校验产物（snake_case 原样，Renderer 消费方按此取值）。
 */
export interface GenerationStreamPayload {
  taskId: string
  event: GenerationStreamEvent
}

// 推送不走 {ok,data} IPC 信封（单向 webContents.send），Preload 必须在边界做
// 最后一道结构守卫：跨进程序据不可信，形状不符的推送记日志丢弃，绝不回调页面。
// 校验分两层：完整 Zod 契约校验在 Main 侧（事件进入 StreamSession 前统一过
// generationStreamEventSchema）；此处是 sandbox Preload 的轻量手写守卫——
// sandbox 环境禁止第三方依赖（见 scripts/verify-preload-bundle.mjs），与
// invokeEasyFill 的 isIpcResult 同一模式，只校验结构不展开字段级规则。
// 事件类型集合为六事件冻结语法，生成流与字段草稿流共用（同一 SSE 端点复用）。
const GENERATION_STREAM_EVENT_TYPES: ReadonlySet<string> = new Set([
  'meta',
  'status',
  'delta',
  'done',
  'error',
  'cancelled'
])

function isGenerationStreamPayload(value: unknown): value is GenerationStreamPayload {
  if (typeof value !== 'object' || value === null) return false
  const payload = value as { taskId?: unknown; event?: unknown }
  if (typeof payload.taskId !== 'string' || payload.taskId.length === 0) return false
  const event = payload.event
  if (typeof event !== 'object' || event === null) return false
  const record = event as { event?: unknown; id?: unknown; data?: unknown }
  return (
    typeof record.event === 'string' &&
    GENERATION_STREAM_EVENT_TYPES.has(record.event) &&
    typeof record.id === 'number' &&
    typeof record.data === 'object' &&
    record.data !== null
  )
}

/**
 * tasks:field-draft-stream 推送负载【风险字段 AI 草稿批次】：taskId/fieldId 为
 * 本地口径（camelCase 包装），event 为 SSE 事件 DTO 的契约校验产物（内部
 * snake_case 原样，Renderer 消费方按此取值）。
 */
export interface FieldDraftStreamPayload {
  taskId: string
  fieldId: string
  event: FieldDraftStreamEvent
}

/**
 * 草稿推送的结构守卫（与 isGenerationStreamPayload 同款轻量手写校验）：sandbox
 * Preload 禁止第三方依赖，完整 zod 校验在 Main 侧（事件进入会话登记表前统一过
 * fieldDraftStreamEventSchema + 桥接处过 fieldDraftStreamPushSchema）。
 */
function isFieldDraftStreamPayload(value: unknown): value is FieldDraftStreamPayload {
  if (typeof value !== 'object' || value === null) return false
  const payload = value as { taskId?: unknown; fieldId?: unknown; event?: unknown }
  if (typeof payload.taskId !== 'string' || payload.taskId.length === 0) return false
  if (typeof payload.fieldId !== 'string' || payload.fieldId.length === 0) return false
  const event = payload.event
  if (typeof event !== 'object' || event === null) return false
  const record = event as { event?: unknown; id?: unknown; data?: unknown }
  return (
    typeof record.event === 'string' &&
    GENERATION_STREAM_EVENT_TYPES.has(record.event) &&
    typeof record.id === 'number' &&
    typeof record.data === 'object' &&
    record.data !== null
  )
}

// 任务 API 只把结构化 ID 转发到固定 Channel；文件选择器及路径始终由 Main 掌控。
export const tasksApi = Object.freeze({
  createDraft: (input: CreateTaskDraftInput): Promise<FillTaskState> =>
    invokeEasyFill(IPC_CHANNELS.tasks.createDraft, input),
  // 列表查询对象原样转发（筛选 + 分页由 Main 执行），无参调用转发 undefined。
  list: (query?: TaskListQuery): Promise<PagedResult<FillTaskState>> =>
    invokeEasyFill(IPC_CHANNELS.tasks.list, query),
  get: (taskId: string): Promise<FillTaskState> =>
    invokeEasyFill(IPC_CHANNELS.tasks.get, { taskId }),
  setTargetFile: (taskId: string): Promise<TaskFile> =>
    invokeEasyFill(IPC_CHANNELS.tasks.setTargetFile, { taskId }),
  addSourceFiles: (taskId: string): Promise<TaskFile[]> =>
    invokeEasyFill(IPC_CHANNELS.tasks.addSourceFiles, { taskId }),
  // 从资料库加入来源材料【3.2 追加】：只转发 entryId 列表，副本路径由 Main 解析。
  addSourceFilesFromLibrary: (taskId: string, entryIds: string[]): Promise<TaskFile[]> =>
    invokeEasyFill(IPC_CHANNELS.tasks.addSourceFilesFromLibrary, { taskId, entryIds }),
  removeTaskFile: (taskId: string, taskFileId: string): Promise<void> =>
    invokeEasyFill(IPC_CHANNELS.tasks.removeTaskFile, { taskId, taskFileId }),
  prepareFiles: (taskId: string): Promise<FillTaskState> =>
    invokeEasyFill(IPC_CHANNELS.tasks.prepareFiles, { taskId }),
  analyze: (taskId: string): Promise<FillTaskState> =>
    invokeEasyFill(IPC_CHANNELS.tasks.analyze, { taskId }),
  cancel: (taskId: string): Promise<FillTaskState> =>
    invokeEasyFill(IPC_CHANNELS.tasks.cancel, { taskId }),
  retry: (taskId: string): Promise<FillTaskState> =>
    invokeEasyFill(IPC_CHANNELS.tasks.retry, { taskId }),
  submitReview: (taskId: string, review: ReviewInput): Promise<FillTaskState> =>
    invokeEasyFill(IPC_CHANNELS.tasks.submitReview, { taskId, review }),
  confirm: (taskId: string): Promise<FillTaskState> =>
    invokeEasyFill(IPC_CHANNELS.tasks.confirm, { taskId }),
  reopenReview: (taskId: string): Promise<FillTaskState> =>
    invokeEasyFill(IPC_CHANNELS.tasks.reopenReview, { taskId }),
  // 导出必须携带已登记产物 ID；缺省导出已随旧结果页一并退役。
  export: (taskId: string, artifactId: string): Promise<string> =>
    invokeEasyFill(IPC_CHANNELS.tasks.export, { taskId, artifactId }),
  // 阶段 4：修改任务提示词（prompt 缺省表示清空，是否允许由 Main 按任务类型裁决）。
  updatePrompt: (taskId: string, prompt?: string): Promise<FillTaskState> =>
    invokeEasyFill(
      IPC_CHANNELS.tasks.updatePrompt,
      prompt === undefined ? { taskId } : { taskId, prompt }
    ),
  // 修改任务名称【用户实测反馈】：草稿建立后名称仍可编辑（默认名可修正），
  // 名称不参与输入指纹，改名不派生新 Analysis Version。
  updateName: (taskId: string, name: string): Promise<FillTaskState> =>
    invokeEasyFill(IPC_CHANNELS.tasks.updateName, { taskId, name }),
  // 阶段 4：重新执行入口（仅完成/失败任务可进入，编辑后完整重跑产生新版本）。
  startRerun: (taskId: string): Promise<FillTaskState> =>
    invokeEasyFill(IPC_CHANNELS.tasks.startRerun, { taskId }),
  // 阶段 4：读取 markdown/report 产物正文（超 1MB 截断并标记 truncated）。
  readArtifactContent: (taskId: string, artifactId: string): Promise<TaskArtifactContent> =>
    invokeEasyFill(IPC_CHANNELS.tasks.readArtifactContent, { taskId, artifactId }),
  delete: (taskId: string): Promise<void> => invokeEasyFill(IPC_CHANNELS.tasks.delete, { taskId }),
  // SSE 流式改造批次：订阅生成流快照（Renderer invoke）。Main 返回运行中任务的
  // 已累积文本（未运行为 null），页面 reload 后凭快照恢复显示；快照出参已在
  // Main 过 generationWatchSnapshotSchema 校验，此处沿用 invoke 信封即可。
  watchGeneration: (taskId: string): Promise<GenerationWatchSnapshot | null> =>
    invokeEasyFill(IPC_CHANNELS.tasks.watchGeneration, { taskId }),
  // SSE 流式改造批次：Main→Renderer 单向推送订阅（本仓库首个推送模式通道）。
  // 返回解绑函数，页面 unmount 必须调用防止监听泄漏；同一 handler 引用经
  // removeListener 移除，不暴露 ipcRenderer 或 Channel 字符串给 Renderer。
  onGenerationStream: (listener: (payload: GenerationStreamPayload) => void): (() => void) => {
    const handlePush = (_event: unknown, payload: unknown): void => {
      if (!isGenerationStreamPayload(payload)) {
        // 坏推送不崩页面：只记日志丢弃，回调仅在结构守卫通过时发生。
        console.warn('[EasyFill Preload] 收到未通过结构校验的生成流推送，已丢弃')
        return
      }
      listener(payload)
    }
    ipcRenderer.on(IPC_CHANNELS.tasks.generationStream, handlePush)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.tasks.generationStream, handlePush)
    }
  },
  // 风险字段 AI 草稿批次（2026-09-06）：触发字段草稿（Renderer invoke）——Main
  // 完成守卫、multipart 重传与 202 受理后返回触发回执 {fieldId, requestId?,
  // streamPath?}（mock 链路无远端字段）；流式正文经 onFieldDraftStream 推送。
  generateFieldDraft: (taskId: string, fieldId: string): Promise<FieldDraftTriggerAck> =>
    invokeEasyFill(IPC_CHANNELS.tasks.generateFieldDraft, { taskId, fieldId }),
  // 字段草稿订阅 invoke（镜像 watchGeneration）：返回运行中草稿会话快照（含已
  // 累积 draftText；无会话为 null，终态保留可读），页面 reload 凭快照恢复显示。
  watchFieldDraft: (taskId: string): Promise<FieldDraftWatchSnapshot | null> =>
    invokeEasyFill(IPC_CHANNELS.tasks.watchFieldDraft, { taskId }),
  // Main→Renderer 单向推送订阅（镜像 onGenerationStream）：负载 {taskId, fieldId,
  // event} 已在 Main 侧过 fieldDraftStreamPushSchema 校验，此处再做 sandbox 边界
  // 的轻量结构守卫；返回解绑函数，页面 unmount 必须调用防止监听泄漏。
  onFieldDraftStream: (listener: (payload: FieldDraftStreamPayload) => void): (() => void) => {
    const handlePush = (_event: unknown, payload: unknown): void => {
      if (!isFieldDraftStreamPayload(payload)) {
        console.warn('[EasyFill Preload] 收到未通过结构校验的草稿流推送，已丢弃')
        return
      }
      listener(payload)
    }
    ipcRenderer.on(IPC_CHANNELS.tasks.fieldDraftStream, handlePush)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.tasks.fieldDraftStream, handlePush)
    }
  },
  // 任务状态变更推送【用户实测反馈 2026-09-06】：Main 侧后台执行体（分析泵）改变
  // 任务状态后即时通知 Renderer 刷新快照（取代轮询依赖）。负载最小化（taskId +
  // 状态字面量），同款结构守卫与解绑语义。
  onTaskStateChanged: (listener: (payload: TaskStateChangedPayload) => void): (() => void) => {
    const handlePush = (_event: unknown, payload: unknown): void => {
      if (!isTaskStateChangedPayload(payload)) {
        console.warn('[EasyFill Preload] 收到未通过结构校验的任务状态推送，已丢弃')
        return
      }
      listener(payload)
    }
    ipcRenderer.on(IPC_CHANNELS.tasks.stateChanged, handlePush)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.tasks.stateChanged, handlePush)
    }
  },
  // 阶段 8（校验、报告、历史与清理）追加四方法：只转发结构化 ID/版本号到固定
  // Channel，出参经 Main 侧冻结契约校验（contracts/task.ts 阶段 8 段）。
  readOutputPreview: (taskId: string, artifactId: string): Promise<OutputPreview> =>
    invokeEasyFill(IPC_CHANNELS.tasks.readOutputPreview, { taskId, artifactId }),
  getCleanupSummary: (taskId: string): Promise<CleanupSummary> =>
    invokeEasyFill(IPC_CHANNELS.tasks.getCleanupSummary, { taskId }),
  listVersions: (taskId: string): Promise<TaskVersionSummary[]> =>
    invokeEasyFill(IPC_CHANNELS.tasks.listVersions, { taskId }),
  getVersionDetail: (taskId: string, analysisVersion: number): Promise<TaskVersionDetail> =>
    invokeEasyFill(IPC_CHANNELS.tasks.getVersionDetail, { taskId, analysisVersion })
})

/** tasks:state-changed 推送负载：状态口径单一来自 tasks:get，推送本身不携带业务数据。 */
export interface TaskStateChangedPayload {
  taskId: string
  status: string
}

function isTaskStateChangedPayload(value: unknown): value is TaskStateChangedPayload {
  if (typeof value !== 'object' || value === null) return false
  const payload = value as { taskId?: unknown; status?: unknown }
  return (
    typeof payload.taskId === 'string' &&
    payload.taskId.length > 0 &&
    typeof payload.status === 'string' &&
    payload.status.length > 0
  )
}
