import type {
  CreateTaskDraftInput,
  FillTaskState,
  ReviewInput,
  TaskArtifactContent,
  TaskFile,
  TaskListQuery
} from '@shared/contracts/task'
import type { PagedResult } from '@shared/contracts/pagination'
import { IPC_CHANNELS } from '@shared/ipc-channels'
import { invokeEasyFill } from './invoke'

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
  delete: (taskId: string): Promise<void> => invokeEasyFill(IPC_CHANNELS.tasks.delete, { taskId })
})
