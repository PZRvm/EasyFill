import type { Session, LoginInput, RegisterInput } from './contracts/auth'
import type { AppSettings } from './contracts/settings'
import type {
  FileDetail,
  ImportFileResult,
  ImportFilesInput,
  LibraryListInput,
  LocalFile
} from './contracts/library'
import type { ProviderDescriptor } from './contracts/provider'
import type { StartupCheckResult } from './contracts/startup'
import type { SystemDiagnostics } from './contracts/system'
import type { CreateTaskInput, FillTaskState, ReviewInput } from './contracts/task'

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
  library: {
    importFiles(input?: ImportFilesInput): Promise<ImportFileResult[]>
    listFiles(input?: LibraryListInput): Promise<LocalFile[]>
    getFileDetail(id: string): Promise<FileDetail>
    deleteFile(id: string): Promise<void>
    reparseFile(id: string): Promise<void>
  }
  tasks: {
    create(input: CreateTaskInput): Promise<FillTaskState>
    list(): Promise<FillTaskState[]>
    get(taskId: string): Promise<FillTaskState>
    retry(taskId: string): Promise<FillTaskState>
    submitReview(taskId: string, review: ReviewInput): Promise<FillTaskState>
    confirm(taskId: string): Promise<FillTaskState>
    reopenReview(taskId: string): Promise<FillTaskState>
    writeback(taskId: string, fieldIds: string[]): Promise<FillTaskState>
    export(taskId: string): Promise<string>
  }
  settings: {
    get(): Promise<AppSettings>
    update(input: AppSettings): Promise<void>
  }
  provider: {
    getStatus(): Promise<ProviderDescriptor>
  }
}
