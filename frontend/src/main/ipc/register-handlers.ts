import { BrowserWindow, clipboard, ipcMain } from 'electron'
import { z, type ZodType } from 'zod'
import { loginInputSchema, registerInputSchema, sessionSchema } from '@shared/contracts/auth'
import {
  libraryConflictSchema,
  libraryEntryIdInputSchema,
  libraryEntrySchema,
  libraryQuerySchema,
  libraryUpdateInputSchema
} from '@shared/contracts/library'
import { providerDescriptorSchema } from '@shared/contracts/provider'
import { pagedResultSchema } from '@shared/contracts/pagination'
import { appSettingsSchema, appSettingsUpdateInputSchema } from '@shared/contracts/settings'
import { startupCheckResultSchema } from '@shared/contracts/startup'
import { copyTextInputSchema, systemDiagnosticsSchema } from '@shared/contracts/system'
import { generationWatchSnapshotSchema } from '@shared/contracts/generation-stream'
import {
  addSourceFilesFromLibraryInputSchema,
  cleanupSummarySchema,
  createTaskDraftInputSchema,
  fieldDraftStreamPushSchema,
  fieldDraftTriggerAckSchema,
  fieldDraftWatchSnapshotSchema,
  fillTaskStateSchema,
  generateFieldDraftInputSchema,
  outputPreviewSchema,
  submitReviewInputSchema,
  taskArtifactContentSchema,
  taskArtifactIdInputSchema,
  taskFileIdInputSchema,
  taskFileSchema,
  taskIdInputSchema,
  taskListQuerySchema,
  taskVersionDetailSchema,
  taskVersionInputSchema,
  taskVersionSummarySchema,
  updateTaskPromptInputSchema,
  updateTaskNameInputSchema
} from '@shared/contracts/task'
import { normalizeEasyFillError } from '@shared/errors'
import { IPC_CHANNELS, type IpcChannel } from '@shared/ipc-channels'
import { createIpcFailure, createIpcSuccess, type IpcResult } from '@shared/ipc-result'
import type { EasyFillService } from '../services/easyfill-service'
import type { LibraryService } from '../services/library-service'

type IpcAction<TInput, TOutput> = (input: TInput) => TOutput | Promise<TOutput>

// 所有 Handler 共用同一套输入、输出和错误校验流程，避免不同领域出现边界行为差异。
function registerValidatedHandler<TInput, TOutput>(
  channel: IpcChannel,
  inputSchema: ZodType<TInput>,
  outputSchema: ZodType<TOutput>,
  action: IpcAction<TInput, TOutput>
): void {
  ipcMain.removeHandler(channel)
  ipcMain.handle(channel, async (_event, rawInput?: unknown): Promise<IpcResult<TOutput>> => {
    try {
      const input = inputSchema.parse(rawInput)
      const output = await action(input)
      return createIpcSuccess(outputSchema.parse(output))
    } catch (error) {
      return createIpcFailure(normalizeEasyFillError(error))
    }
  })
}

// IPC 注入的服务束：核心域（system/auth/tasks/settings/provider）与资料库域分离注入。
// Channel 清单与输入输出 Schema 不随注入实现变化（步骤 7 只替换 library 实现）。
export interface IpcServiceBundle {
  core: EasyFillService
  library: LibraryService
}

// 集中注册所有白名单 Channel，并返回清理函数供热重载和应用退出时使用。
export function registerIpcHandlers(services: IpcServiceBundle): () => void {
  const service = services.core
  const libraryService = services.library
  const voidSchema = z.undefined()
  const optionalSessionSchema = sessionSchema.nullable()

  registerValidatedHandler(
    IPC_CHANNELS.system.checkStartup,
    voidSchema,
    startupCheckResultSchema,
    () => service.checkStartup()
  )
  registerValidatedHandler(
    IPC_CHANNELS.system.getDiagnostics,
    voidSchema,
    systemDiagnosticsSchema,
    () => service.getDiagnostics()
  )
  registerValidatedHandler(
    IPC_CHANNELS.system.exportDiagnostics,
    voidSchema,
    z.string().min(1),
    () => service.exportDiagnostics()
  )
  registerValidatedHandler(
    IPC_CHANNELS.system.copyText,
    copyTextInputSchema,
    voidSchema,
    ({ text }) => {
      // Electron 剪贴板不依赖网页权限，仍只允许复制 Renderer 明确传入的短文本。
      clipboard.writeText(text)
    }
  )

  registerValidatedHandler(
    IPC_CHANNELS.auth.register,
    registerInputSchema,
    sessionSchema,
    (input) => service.register(input)
  )
  registerValidatedHandler(IPC_CHANNELS.auth.login, loginInputSchema, sessionSchema, (input) =>
    service.login(input)
  )
  registerValidatedHandler(IPC_CHANNELS.auth.logout, voidSchema, voidSchema, () => service.logout())
  registerValidatedHandler(IPC_CHANNELS.auth.getSession, voidSchema, optionalSessionSchema, () =>
    service.getSession()
  )
  registerValidatedHandler(IPC_CHANNELS.auth.clearSession, voidSchema, voidSchema, () =>
    service.clearSession()
  )

  registerValidatedHandler(
    IPC_CHANNELS.tasks.createDraft,
    createTaskDraftInputSchema,
    fillTaskStateSchema,
    (input) => service.createTaskDraft(input)
  )
  // 任务列表（步骤 8 服务端分页）：入参可选（省略即“全部”第 1 页、每页 20 条），
  // 出参为分页信封；筛选映射与 LIMIT/OFFSET 全部在 Main 侧执行。
  registerValidatedHandler(
    IPC_CHANNELS.tasks.list,
    z.optional(taskListQuerySchema),
    pagedResultSchema(fillTaskStateSchema),
    (query) => service.listTasks(query)
  )
  registerValidatedHandler(
    IPC_CHANNELS.tasks.get,
    taskIdInputSchema,
    fillTaskStateSchema,
    ({ taskId }) => service.getTask(taskId)
  )
  registerValidatedHandler(
    IPC_CHANNELS.tasks.setTargetFile,
    taskIdInputSchema,
    taskFileSchema,
    ({ taskId }) => service.setTargetFile(taskId)
  )
  registerValidatedHandler(
    IPC_CHANNELS.tasks.addSourceFiles,
    taskIdInputSchema,
    z.array(taskFileSchema),
    ({ taskId }) => service.addSourceFiles(taskId)
  )
  // 从资料库加入来源材料【3.2 追加】：Renderer 只传 taskId + entryId 列表，
  // 副本定位与复制全部在 Main（输出与 addSourceFiles 同为全部来源列表）。
  registerValidatedHandler(
    IPC_CHANNELS.tasks.addSourceFilesFromLibrary,
    addSourceFilesFromLibraryInputSchema,
    z.array(taskFileSchema),
    ({ taskId, entryIds }) => service.addSourceFilesFromLibrary(taskId, entryIds)
  )
  registerValidatedHandler(
    IPC_CHANNELS.tasks.removeTaskFile,
    taskFileIdInputSchema,
    voidSchema,
    ({ taskId, taskFileId }) => service.removeTaskFile(taskId, taskFileId)
  )
  registerValidatedHandler(
    IPC_CHANNELS.tasks.prepareFiles,
    taskIdInputSchema,
    fillTaskStateSchema,
    ({ taskId }) => service.prepareTaskFiles(taskId)
  )
  // 容量复核 IPC（tasks:check-capacity）已随容量门禁移除（2026-09）：
  // 客户端不再有独立的容量检查动作，准备与生成由开始动作一体完成。
  registerValidatedHandler(
    IPC_CHANNELS.tasks.analyze,
    taskIdInputSchema,
    fillTaskStateSchema,
    ({ taskId }) => service.analyzeTask(taskId)
  )
  registerValidatedHandler(
    IPC_CHANNELS.tasks.cancel,
    taskIdInputSchema,
    fillTaskStateSchema,
    ({ taskId }) => service.cancelTask(taskId)
  )
  registerValidatedHandler(
    IPC_CHANNELS.tasks.retry,
    taskIdInputSchema,
    fillTaskStateSchema,
    ({ taskId }) => service.retryTask(taskId)
  )
  registerValidatedHandler(
    IPC_CHANNELS.tasks.submitReview,
    submitReviewInputSchema,
    fillTaskStateSchema,
    ({ taskId, review }) => service.submitReview(taskId, review)
  )
  registerValidatedHandler(
    IPC_CHANNELS.tasks.confirm,
    taskIdInputSchema,
    fillTaskStateSchema,
    ({ taskId }) => service.confirmTask(taskId)
  )
  registerValidatedHandler(
    IPC_CHANNELS.tasks.reopenReview,
    taskIdInputSchema,
    fillTaskStateSchema,
    ({ taskId }) => service.reopenTaskReview(taskId)
  )
  // 导出输入必须同时携带 taskId 与 artifactId，产物归属由 Service 二次校验。
  // 阶段 4：任务提示词修改——Renderer 只传文本，长度与空值校验在边界与服务层双重执行。
  registerValidatedHandler(
    IPC_CHANNELS.tasks.updatePrompt,
    updateTaskPromptInputSchema,
    fillTaskStateSchema,
    ({ taskId, prompt }) => service.updateTaskPrompt(taskId, prompt)
  )
  // 任务名称修改【用户实测反馈】：默认名「未命名任务」需要可修正；名称可编辑，
  // trim 与长度上限在边界执行，可编辑状态门槛由服务层裁决。
  registerValidatedHandler(
    IPC_CHANNELS.tasks.updateName,
    updateTaskNameInputSchema,
    fillTaskStateSchema,
    ({ taskId, name }) => service.updateTaskName(taskId, name)
  )
  // 阶段 4：重新执行入口——进入编辑态；是否可重执行由服务层状态门槛裁决。
  registerValidatedHandler(
    IPC_CHANNELS.tasks.startRerun,
    taskIdInputSchema,
    fillTaskStateSchema,
    ({ taskId }) => service.startRerun(taskId)
  )
  // 阶段 4：产物正文读取——仅 markdown/report 可读，输出带截断标记。
  registerValidatedHandler(
    IPC_CHANNELS.tasks.readArtifactContent,
    taskArtifactIdInputSchema,
    taskArtifactContentSchema,
    ({ taskId, artifactId }) => service.readArtifactContent(taskId, artifactId)
  )
  registerValidatedHandler(
    IPC_CHANNELS.tasks.export,
    taskArtifactIdInputSchema,
    z.string().min(1),
    ({ taskId, artifactId }) => service.exportTask(taskId, artifactId)
  )
  registerValidatedHandler(IPC_CHANNELS.tasks.delete, taskIdInputSchema, voidSchema, ({ taskId }) =>
    service.deleteTask(taskId)
  )
  // SSE 流式改造批次：生成流订阅（Renderer invoke）——返回运行中任务的流式
  // 快照（未运行为 null），快照已在 service 侧过 generationWatchSnapshotSchema
  // 校验（snake_case 原样，计划 §3.7 冻结口径）。
  registerValidatedHandler(
    IPC_CHANNELS.tasks.watchGeneration,
    taskIdInputSchema,
    generationWatchSnapshotSchema.nullable(),
    ({ taskId }) => service.watchGeneration(taskId)
  )
  // 风险字段 AI 草稿批次（2026-09-06）：字段草稿触发（Renderer invoke）——返回
  // 202 受理回执 {fieldId, requestId?, streamPath?}（mock 链路无远端字段）；
  // 输入/输出过冻结 zod，草稿流事件经 tasks:field-draft-stream 单向推送。
  registerValidatedHandler(
    IPC_CHANNELS.tasks.generateFieldDraft,
    generateFieldDraftInputSchema,
    fieldDraftTriggerAckSchema,
    ({ taskId, fieldId }) => service.generateFieldDraft(taskId, fieldId)
  )
  // 字段草稿订阅 invoke（镜像 watchGeneration）：返回运行中草稿会话快照
  // （无会话为 null；终态保留可读，页面 reload 凭快照恢复显示）。
  registerValidatedHandler(
    IPC_CHANNELS.tasks.watchFieldDraft,
    taskIdInputSchema,
    fieldDraftWatchSnapshotSchema.nullable(),
    ({ taskId }) => service.watchFieldDraft(taskId)
  )
  // 阶段 8（校验、报告、历史与清理）追加四 handler：契约在计划步骤 1 冻结
  // （contracts/task.ts 阶段 8 段），service 实现已全部随波次 2/3/5 落地
  // （readOutputPreview=步骤 5、getCleanupSummary=步骤 3、版本查询=步骤 6）。
  // 输入/输出均过冻结 zod 边界。
  registerValidatedHandler(
    IPC_CHANNELS.tasks.readOutputPreview,
    taskArtifactIdInputSchema,
    outputPreviewSchema,
    ({ taskId, artifactId }) => service.readOutputPreview(taskId, artifactId)
  )
  registerValidatedHandler(
    IPC_CHANNELS.tasks.getCleanupSummary,
    taskIdInputSchema,
    cleanupSummarySchema,
    ({ taskId }) => service.getCleanupSummary(taskId)
  )
  registerValidatedHandler(
    IPC_CHANNELS.tasks.listVersions,
    taskIdInputSchema,
    z.array(taskVersionSummarySchema),
    ({ taskId }) => service.listVersions(taskId)
  )
  registerValidatedHandler(
    IPC_CHANNELS.tasks.getVersionDetail,
    taskVersionInputSchema,
    taskVersionDetailSchema,
    ({ taskId, analysisVersion }) => service.getVersionDetail(taskId, analysisVersion)
  )
  // 生成流推送桥（Main→Renderer 单向）：service 的进程内事件出口 → 所有窗口。
  // 负载 { taskId, event }，event 为 SSE 事件 DTO 的契约校验产物；该 Channel
  // 不注册 invoke handler，Renderer 只能经 preload 的 onGenerationStream 消费
  // （多窗口各自由 preload 过滤，无订阅的窗口忽略即可）。
  const unsubscribeGenerationStream = service.onGenerationStreamEvent((taskId, event) => {
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send(IPC_CHANNELS.tasks.generationStream, { taskId, event })
    }
  })

  // 字段草稿流推送桥（Main→Renderer 单向）【风险字段 AI 草稿批次】：service 的
  // 进程内事件出口 → 所有窗口。负载 {taskId, fieldId, event} 过
  // fieldDraftStreamPushSchema 校验后转发（event 本体已在 service 会话登记表内
  // 过 fieldDraftStreamEventSchema，此处对包装整体再校验一道是契约出口的统一
  // 口径）；该 Channel 不注册 invoke handler，Renderer 只能经 preload 的
  // onFieldDraftStream 消费（多窗口各自由 preload 过滤）。
  const unsubscribeFieldDraftStream = service.onFieldDraftStreamEvent((taskId, fieldId, event) => {
    const payload = fieldDraftStreamPushSchema.parse({ taskId, fieldId, event })
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send(IPC_CHANNELS.tasks.fieldDraftStream, payload)
    }
  })

  // 任务状态变更推送桥【用户实测反馈 2026-09-06】：分析泵等后台执行体改变任务状态
  // 后广播 { taskId, status }（负载刻意最小化，状态口径单一来自 tasks:get 快照）。
  // 该 Channel 不注册 invoke handler，Renderer 经 preload 的 onTaskStateChanged 消费。
  const unsubscribeTaskStateChanged = service.onTaskStateChanged((taskId, status) => {
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send(IPC_CHANNELS.tasks.stateChanged, { taskId, status })
    }
  })

  registerValidatedHandler(IPC_CHANNELS.settings.get, voidSchema, appSettingsSchema, () =>
    service.getSettings()
  )
  // settings.update 只接受两项可编辑设置（步骤 9 契约拆分）：localDataPath 等路径
  // 字段在严格模式边界被拒，路径真相始终由 Main 派生。
  registerValidatedHandler(
    IPC_CHANNELS.settings.update,
    appSettingsUpdateInputSchema,
    voidSchema,
    (input) => service.updateSettings(input)
  )

  // 资料库域：上传无 Renderer 入参（文件选择由 Main 掌控），list 允许可选筛选与分页
  // （步骤 8 服务端分页，出参为分页信封）；get/remove 只接受 entryId，
  // update 输入/输出都走严格条目 Schema，错误统一信封。
  registerValidatedHandler(IPC_CHANNELS.library.addFiles, voidSchema, libraryConflictSchema, () =>
    libraryService.addLibraryFiles()
  )
  registerValidatedHandler(
    IPC_CHANNELS.library.list,
    z.optional(libraryQuerySchema),
    pagedResultSchema(libraryEntrySchema),
    (query) => libraryService.listLibraryEntries(query)
  )
  registerValidatedHandler(
    IPC_CHANNELS.library.get,
    libraryEntryIdInputSchema,
    libraryEntrySchema,
    ({ entryId }) => libraryService.getLibraryEntry(entryId)
  )
  registerValidatedHandler(
    IPC_CHANNELS.library.update,
    libraryUpdateInputSchema,
    libraryEntrySchema,
    (input) => libraryService.updateLibraryEntry(input)
  )
  registerValidatedHandler(
    IPC_CHANNELS.library.remove,
    libraryEntryIdInputSchema,
    voidSchema,
    ({ entryId }) => libraryService.removeLibraryEntry(entryId)
  )

  registerValidatedHandler(
    IPC_CHANNELS.provider.getStatus,
    voidSchema,
    providerDescriptorSchema,
    () => service.getProviderStatus()
  )

  return () => {
    // 推送桥与 invoke handler 同生命周期：热重载/退出时一并解绑。
    unsubscribeGenerationStream()
    unsubscribeFieldDraftStream()
    unsubscribeTaskStateChanged()
    for (const domain of Object.values(IPC_CHANNELS)) {
      for (const channel of Object.values(domain)) ipcMain.removeHandler(channel)
    }
  }
}
