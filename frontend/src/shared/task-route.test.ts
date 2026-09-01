import { describe, expect, it } from 'vitest'
import { getTaskRoute } from './task-route'

// 路由映射测试确保任务恢复入口不会因页面层条件分散而产生不一致。
describe('任务状态路由映射', () => {
  it('将草稿映射到可恢复的任务创建页', () => {
    expect(getTaskRoute('task 1', 'draft')).toBe('/tasks/new?taskId=task%201')
  })

  it('将人工处理状态映射到风险处理页', () => {
    expect(getTaskRoute('task 1', 'awaiting_user_input')).toBe('/tasks/task%201/resolve')
  })

  it('将确认和完成状态映射到对应页面', () => {
    expect(getTaskRoute('task-1', 'awaiting_confirmation')).toBe('/tasks/task-1/review')
    expect(getTaskRoute('task-1', 'completed')).toBe('/tasks/task-1/result')
  })

  it('将处理中和失败状态映射到可恢复的进度页', () => {
    expect(getTaskRoute('task-1', 'preparing_files')).toBe('/tasks/task-1/progress')
    expect(getTaskRoute('task-1', 'checking_context')).toBe('/tasks/task-1/progress')
    expect(getTaskRoute('task-1', 'analyzing')).toBe('/tasks/task-1/progress')
    expect(getTaskRoute('task-1', 'failed')).toBe('/tasks/task-1/progress')
    expect(getTaskRoute('task-1', 'cancelled')).toBe('/tasks/task-1/progress')
  })
})
