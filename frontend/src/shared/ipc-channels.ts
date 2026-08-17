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
  library: {
    importFiles: 'library:import-files',
    listFiles: 'library:list-files',
    getFileDetail: 'library:get-file-detail',
    deleteFile: 'library:delete-file',
    reparseFile: 'library:reparse-file'
  },
  tasks: {
    create: 'tasks:create',
    list: 'tasks:list',
    get: 'tasks:get',
    retry: 'tasks:retry',
    submitReview: 'tasks:submit-review',
    confirm: 'tasks:confirm',
    reopenReview: 'tasks:reopen-review',
    writeback: 'tasks:writeback',
    export: 'tasks:export'
  },
  settings: {
    get: 'settings:get',
    update: 'settings:update'
  },
  provider: {
    getStatus: 'provider:get-status'
  }
} as const

type NestedValues<T> = T extends string ? T : { [K in keyof T]: NestedValues<T[K]> }[keyof T]

export type IpcChannel = NestedValues<typeof IPC_CHANNELS>
