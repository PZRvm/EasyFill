import type { TaskStatus } from './contracts/task'

// 任务状态到页面的映射集中维护，列表恢复任务时不在组件内重复判断。
export function getTaskRoute(taskId: string, status: TaskStatus): string {
  const routeBase = `/tasks/${encodeURIComponent(taskId)}`

  switch (status) {
    case 'draft':
      return `/tasks/new?taskId=${encodeURIComponent(taskId)}`
    case 'awaiting_user_input':
      return `${routeBase}/resolve`
    case 'awaiting_confirmation':
      return `${routeBase}/review`
    case 'completed':
      return `${routeBase}/result`
    case 'preparing_files':
    case 'checking_context':
    case 'analyzing':
    case 'filling':
    case 'validating':
    case 'failed':
    case 'cancelled':
      return `${routeBase}/progress`
  }
}
