import type {
  FileDetail,
  ImportFileResult,
  ImportFilesInput,
  LibraryListInput,
  LocalFile
} from '@shared/contracts/library'
import { IPC_CHANNELS } from '@shared/ipc-channels'
import { invokeEasyFill } from './invoke'

// 资料库 API 只传递可序列化 DTO，真实文件句柄和绝对路径不会进入 Renderer。
export const libraryApi = Object.freeze({
  importFiles: (input: ImportFilesInput = {}): Promise<ImportFileResult[]> =>
    invokeEasyFill(IPC_CHANNELS.library.importFiles, input),
  listFiles: (input: LibraryListInput = {}): Promise<LocalFile[]> =>
    invokeEasyFill(IPC_CHANNELS.library.listFiles, input),
  getFileDetail: (id: string): Promise<FileDetail> =>
    invokeEasyFill(IPC_CHANNELS.library.getFileDetail, { id }),
  deleteFile: (id: string): Promise<void> =>
    invokeEasyFill(IPC_CHANNELS.library.deleteFile, { id }),
  reparseFile: (id: string): Promise<void> =>
    invokeEasyFill(IPC_CHANNELS.library.reparseFile, { id })
})
