import type { Session, LoginInput, RegisterInput } from './contracts/auth'
import type {
  FieldDraftStreamEvent,
  GenerationStreamEvent,
  GenerationWatchSnapshot
} from './contracts/generation-stream'
import type {
  LibraryConflict,
  LibraryEntry,
  LibraryQuery,
  LibraryUpdateInput
} from './contracts/library'
import type { PagedResult } from './contracts/pagination'
import type { AppSettings, AppSettingsUpdateInput } from './contracts/settings'
import type { ProviderDescriptor } from './contracts/provider'
import type { StartupCheckResult } from './contracts/startup'
import type { SystemDiagnostics } from './contracts/system'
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
} from './contracts/task'

// Renderer 可调用的能力必须在此显式声明，Preload 不暴露 ipcRenderer 或任意 Channel。
export interface EasyFillAPI {
  system: {
    checkStartup(): Promise<StartupCheckResult>
    getDiagnostics(): Promise<SystemDiagnostics>
    exportDiagnostics(): Promise<string>
    copyText(text: string): Promise<void>
  }
  auth: {
    register(input: RegisterInput): Promise<Session>
    login(input: LoginInput): Promise<Session>
    logout(): Promise<void>
    getSession(): Promise<Session | null>
    clearSession(): Promise<void>
  }
  tasks: {
    createDraft(input: CreateTaskDraftInput): Promise<FillTaskState>
    // 列表为服务端筛选与分页（步骤 8）：入参省略时等价于“全部”第 1 页、每页 20 条。
    list(query?: TaskListQuery): Promise<PagedResult<FillTaskState>>
    get(taskId: string): Promise<FillTaskState>
    setTargetFile(taskId: string): Promise<TaskFile>
    addSourceFiles(taskId: string): Promise<TaskFile[]>
    // 从资料库加入来源材料【3.2 追加】：Renderer 只传 entryId 列表，复制与去重由 Main
    // 完成，返回该任务全部来源文件（fileName 为条目入库文件名，不含任何路径）。
    addSourceFilesFromLibrary(taskId: string, entryIds: string[]): Promise<TaskFile[]>
    removeTaskFile(taskId: string, taskFileId: string): Promise<void>
    prepareFiles(taskId: string): Promise<FillTaskState>
    analyze(taskId: string): Promise<FillTaskState>
    cancel(taskId: string): Promise<FillTaskState>
    retry(taskId: string): Promise<FillTaskState>
    submitReview(taskId: string, review: ReviewInput): Promise<FillTaskState>
    confirm(taskId: string): Promise<FillTaskState>
    reopenReview(taskId: string): Promise<FillTaskState>
    // 导出必须携带当前任务已登记的产物 ID，由 Main 校验归属后登记导出记录。
    // 阶段 4：修改任务提示词（prompt 缺省表示清空，能否清空由 Main 按任务类型裁决）。
    updatePrompt(taskId: string, prompt?: string): Promise<FillTaskState>
    // 修改任务名称【用户实测反馈】：草稿建立后名称仍可编辑，仅可编辑状态接受；
    // 名称不参与输入指纹，改名不派生新 Analysis Version。
    updateName(taskId: string, name: string): Promise<FillTaskState>
    // 阶段 4：重新执行入口——完成/失败任务进入编辑态，保存后完整重跑产生新版本。
    startRerun(taskId: string): Promise<FillTaskState>
    // 阶段 4：读取 markdown/report 产物正文（超 1MB 截断并标记 truncated）。
    readArtifactContent(taskId: string, artifactId: string): Promise<TaskArtifactContent>
    export(taskId: string, artifactId: string): Promise<string>
    delete(taskId: string): Promise<void>
    // SSE 流式改造批次（2026-09-05）：订阅生成流。watchGeneration 返回运行中任务
    // 的流式快照 {task_id, phase, text, started_at}（snake_case 原样），未运行为
    // null——页面 reload 后凭快照恢复显示；onGenerationStream 为 Main→Renderer
    // 单向推送（首个推送模式通道），负载 {taskId, event} 已在 Preload 边界过
    // generationStreamEventSchema 校验，返回解绑函数，页面 unmount 必须调用防泄漏。
    watchGeneration(taskId: string): Promise<GenerationWatchSnapshot | null>
    onGenerationStream(
      listener: (payload: { taskId: string; event: GenerationStreamEvent }) => void
    ): () => void
    // 任务状态变更推送【用户实测反馈 2026-09-06】：Main 侧后台执行体（分析泵）改变
    // 任务状态后即时通知，负载 {taskId, status} 刻意最小化——Renderer 收到后重取
    // tasks:get 快照（状态口径单一），返回解绑函数，页面 unmount 必须调用防泄漏。
    onTaskStateChanged(listener: (payload: { taskId: string; status: string }) => void): () => void
    // 风险字段 AI 草稿批次（2026-09-06）：风险处理页"信息缺失"字段的 AI 草稿流式
    // 生成。generateFieldDraft 触发 202 受理并返回回执 {fieldId, requestId?,
    // streamPath?}（mock 链路无远端字段）；watchFieldDraft 返回运行中草稿会话
    // 快照 {taskId, fieldId, status, draftText, startedAt}（无会话为 null，终态
    // 保留可读）；onFieldDraftStream 为 Main→Renderer 单向推送（负载 {taskId,
    // fieldId, event} 已过冻结契约校验），返回解绑函数，页面 unmount 必须调用
    // 防泄漏。草稿是建议不是答案：终值仍需人工 submitReview 才成为决策。
    generateFieldDraft(taskId: string, fieldId: string): Promise<FieldDraftTriggerAck>
    watchFieldDraft(taskId: string): Promise<FieldDraftWatchSnapshot | null>
    onFieldDraftStream(
      listener: (payload: { taskId: string; fieldId: string; event: FieldDraftStreamEvent }) => void
    ): () => void
    // 阶段 8（校验、报告、历史与清理）：读取输出 Excel 产物的真实预览矩阵——
    // Main 用 exceljs 读回产物文件，行列上限截断时 truncated=true 如实标注；
    // Renderer 只消费字符串矩阵，不接触文件字节。
    readOutputPreview(taskId: string, artifactId: string): Promise<OutputPreview>
    // 阶段 8：删除任务前的清理范围摘要——本地副本/产物计数 + 服务端临时文件状态
    // （real 查询成功时）；mock 或远端不可达返回 remoteFiles=null，由页面如实降级。
    getCleanupSummary(taskId: string): Promise<CleanupSummary>
    // 阶段 8：历史版本列表（版本号/时间/产物数/提示词摘要），只读查询。
    listVersions(taskId: string): Promise<TaskVersionSummary[]>
    // 阶段 8：指定版本详情（决策/校验问题/重算报告/产物/提示词快照），供版本对比；
    // 只读复现路径，不产生新版本行。
    getVersionDetail(taskId: string, analysisVersion: number): Promise<TaskVersionDetail>
  }
  library: {
    // 上传无 Renderer 入参：文件选择由 Main 掌控（阶段 1.5 为确定性 Mock）。
    addFiles(): Promise<LibraryConflict>
    // 列表为服务端筛选与分页（步骤 8）：入参省略时等价于第 1 页、每页 20 条。
    list(query?: LibraryQuery): Promise<PagedResult<LibraryEntry>>
    get(entryId: string): Promise<LibraryEntry>
    update(input: LibraryUpdateInput): Promise<LibraryEntry>
    remove(entryId: string): Promise<void>
  }
  settings: {
    get(): Promise<AppSettings>
    // 更新输入只含两项可编辑设置；localDataPath 由 Main 派生只读输出（步骤 9 拆分）。
    update(input: AppSettingsUpdateInput): Promise<void>
  }
  provider: {
    getStatus(): Promise<ProviderDescriptor>
  }
}
