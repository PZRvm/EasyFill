import type { CreateTaskInput, FillTaskState, ReviewInput } from '@shared/contracts/task'
import { IPC_CHANNELS } from '@shared/ipc-channels'
import { invokeEasyFill } from './invoke'

// 任务 API 使用 taskId 对象封装边界参数，便于 Main 统一执行运行时校验。
export const tasksApi = Object.freeze({
  create: (input: CreateTaskInput): Promise<FillTaskState> =>
    invokeEasyFill(IPC_CHANNELS.tasks.create, input),
  list: (): Promise<FillTaskState[]> => invokeEasyFill(IPC_CHANNELS.tasks.list),
  get: (taskId: string): Promise<FillTaskState> =>
    invokeEasyFill(IPC_CHANNELS.tasks.get, { taskId }),
  retry: (taskId: string): Promise<FillTaskState> =>
    invokeEasyFill(IPC_CHANNELS.tasks.retry, { taskId }),
  submitReview: (taskId: string, review: ReviewInput): Promise<FillTaskState> =>
    invokeEasyFill(IPC_CHANNELS.tasks.submitReview, { taskId, review }),
  confirm: (taskId: string): Promise<FillTaskState> =>
    invokeEasyFill(IPC_CHANNELS.tasks.confirm, { taskId }),
  reopenReview: (taskId: string): Promise<FillTaskState> =>
    invokeEasyFill(IPC_CHANNELS.tasks.reopenReview, { taskId }),
  writeback: (taskId: string, fieldIds: string[]): Promise<FillTaskState> =>
    invokeEasyFill(IPC_CHANNELS.tasks.writeback, { taskId, fieldIds }),
  export: (taskId: string): Promise<string> => invokeEasyFill(IPC_CHANNELS.tasks.export, { taskId })
})
