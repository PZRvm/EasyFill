import type {
  LibraryConflict,
  LibraryEntry,
  LibraryQuery,
  LibraryUpdateInput
} from '@shared/contracts/library'
import type { PagedResult } from '@shared/contracts/pagination'
import { IPC_CHANNELS } from '@shared/ipc-channels'
import { invokeEasyFill } from './invoke'

// 资料库 API 只把结构化参数转发到固定 Channel；上传的文件选择始终由 Main 掌控，
// Renderer 不传入任何路径，条目数据仅包含元数据。
export const libraryApi = Object.freeze({
  addFiles: (): Promise<LibraryConflict> => invokeEasyFill(IPC_CHANNELS.library.addFiles),
  // 列表查询对象原样转发（筛选 + 分页由 Main 执行），无参调用转发 undefined。
  list: (query?: LibraryQuery): Promise<PagedResult<LibraryEntry>> =>
    invokeEasyFill(IPC_CHANNELS.library.list, query),
  get: (entryId: string): Promise<LibraryEntry> =>
    invokeEasyFill(IPC_CHANNELS.library.get, { entryId }),
  update: (input: LibraryUpdateInput): Promise<LibraryEntry> =>
    invokeEasyFill(IPC_CHANNELS.library.update, input),
  remove: (entryId: string): Promise<void> =>
    invokeEasyFill(IPC_CHANNELS.library.remove, { entryId })
})
