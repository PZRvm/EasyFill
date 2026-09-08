// IPC Channel 是只读白名单，Preload 不接受 Renderer 传入任意 Channel 字符串。
export const IPC_CHANNELS = {
  system: {
    checkStartup: 'system:check-startup',
    getDiagnostics: 'system:get-diagnostics',
    exportDiagnostics: 'system:export-diagnostics',
    copyText: 'system:copy-text'
  },
  auth: {
    register: 'auth:register',
    login: 'auth:login',
    logout: 'auth:logout',
    getSession: 'auth:get-session',
    clearSession: 'auth:clear-session'
  },
  tasks: {
    createDraft: 'tasks:create-draft',
    list: 'tasks:list',
    get: 'tasks:get',
    setTargetFile: 'tasks:set-target-file',
    addSourceFiles: 'tasks:add-source-files',
    addSourceFilesFromLibrary: 'tasks:add-source-files-from-library',
    removeTaskFile: 'tasks:remove-task-file',
    prepareFiles: 'tasks:prepare-files',
    analyze: 'tasks:analyze',
    cancel: 'tasks:cancel',
    retry: 'tasks:retry',
    submitReview: 'tasks:submit-review',
    confirm: 'tasks:confirm',
    reopenReview: 'tasks:reopen-review',
    export: 'tasks:export',
    // 阶段 4 追加：任务提示词修改、重新执行入口与产物正文读取（Markdown 预览/复制）。
    updatePrompt: 'tasks:update-prompt',
    // 任务名称修改【用户实测反馈】：默认名「未命名任务」需要可修正，名称可编辑。
    updateName: 'tasks:update-name',
    startRerun: 'tasks:start-rerun',
    readArtifactContent: 'tasks:read-artifact-content',
    delete: 'tasks:delete',
    // SSE 流式改造批次（2026-09-05）：生成流订阅。watchGeneration 为 Renderer
    // invoke（返回运行中任务快照并注册监听）；generationStream 为 Main→Renderer
    // 单向推送通道（Renderer 不可 invoke，负载过 generationStreamEventSchema 校验）。
    watchGeneration: 'tasks:watch-generation',
    generationStream: 'tasks:generation-stream',
    // 风险字段 AI 草稿批次（2026-09-06）：字段草稿流式生成。generateFieldDraft 为
    // Renderer invoke（触发 202 受理并返回回执）；watchFieldDraft 为订阅 invoke（返回
    // 运行中草稿会话快照并注册监听，镜像 watchGeneration）；fieldDraftStream 为
    // Main→Renderer 单向推送（负载过 fieldDraftStreamPushSchema 校验）。
    generateFieldDraft: 'tasks:generate-field-draft',
    watchFieldDraft: 'tasks:watch-field-draft',
    fieldDraftStream: 'tasks:field-draft-stream',
    // 【用户实测反馈 2026-09-06】任务状态变更推送：Main 侧分析泵等后台执行体改变
    // 任务状态后广播 { taskId, status }，Renderer 据此即时刷新快照（取代轮询依赖）。
    // 单向推送通道（Renderer 不可 invoke），负载只含任务 ID 与状态字面量。
    stateChanged: 'tasks:state-changed',
    // 阶段 8（校验、报告、历史与清理）追加四个 invoke 通道：真实输出 Excel 预览、
    // 删除前清理范围摘要（本地计数 + 服务端临时文件状态）、历史版本列表与版本
    // 详情（只读复现快照，供多版本对比）。契约 DTO 见 contracts/task.ts 阶段 8 段。
    readOutputPreview: 'tasks:read-output-preview',
    getCleanupSummary: 'tasks:get-cleanup-summary',
    listVersions: 'tasks:list-versions',
    getVersionDetail: 'tasks:get-version-detail'
  },
  settings: {
    get: 'settings:get',
    update: 'settings:update'
  },
  library: {
    addFiles: 'library:add-files',
    list: 'library:list',
    get: 'library:get',
    update: 'library:update',
    remove: 'library:remove'
  },
  provider: {
    getStatus: 'provider:get-status'
  }
} as const

type NestedValues<T> = T extends string ? T : { [K in keyof T]: NestedValues<T[K]> }[keyof T]

export type IpcChannel = NestedValues<typeof IPC_CHANNELS>
