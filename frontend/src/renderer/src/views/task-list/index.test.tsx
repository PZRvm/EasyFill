// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FillTaskState, TaskStatus } from '@shared/contracts/task'
import { StyleProvider } from '../../app/providers/StyleProvider'

const apiMocks = vi.hoisted(() => ({
  list: vi.fn(),
  cancel: vi.fn(),
  retry: vi.fn()
}))

vi.mock('../../services/easyfill-api', () => ({
  easyfillApi: {
    tasks: apiMocks
  }
}))

vi.mock('../../app/providers/session-context', () => ({
  useSession: () => ({
    handleApiError: (error: unknown) => error
  })
}))

vi.mock('../../app/app-shell-context', () => ({
  useAppShellContext: () => ({ aiTaskAvailable: true })
}))

import { TaskListView } from './index'

const statusLabels: ReadonlyArray<[TaskStatus, string]> = [
  ['draft', '草稿'],
  ['preparing_files', '正在准备文件'],
  ['checking_context', '正在复核容量'],
  ['analyzing', '正在直接分析'],
  ['awaiting_user_input', '等待处理风险'],
  ['awaiting_confirmation', '等待审核确认'],
  ['filling', '正在生成新表'],
  ['validating', '正在校验结果'],
  ['completed', '已完成'],
  ['failed', '处理失败'],
  ['cancelled', '已取消']
]

function createTask(status: TaskStatus, id = `task-${status}`): FillTaskState {
  return {
    taskId: id,
    userId: 'user-1',
    name: `${status} 任务`,
    status,
    providerBinding: {
      providerId: 'mock',
      modelId: 'direct-mock-v1',
      adapterVersion: '1.0.0',
      capabilityVersion: 'direct-context-v1'
    },
    originalFileName: '申请表.xlsx',
    progress: 42,
    steps: [],
    decisions: [],
    validationIssues: [],
    error:
      status === 'failed' || status === 'cancelled'
        ? { code: 'TASK_RECOVERABLE', message: '任务可恢复', retryable: true }
        : undefined,
    createdAt: '2026-08-17T00:00:00.000Z',
    updatedAt: '2026-08-17T01:00:00.000Z'
  }
}

function LocationProbe(): React.JSX.Element {
  const location = useLocation()
  return <p data-testid="location">{`${location.pathname}${location.search}`}</p>
}

function renderTaskList(): void {
  render(
    <StyleProvider>
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<TaskListView />} />
          <Route path="*" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>
    </StyleProvider>
  )
}

describe('阶段 1 任务队列', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
  })

  it('用图标、中文和语义色覆盖现行任务状态', async () => {
    apiMocks.list.mockResolvedValue(statusLabels.map(([status]) => createTask(status)))
    renderTaskList()

    await screen.findByRole('article', { name: 'draft 任务任务' })
    for (const [status, label] of statusLabels) {
      const row = screen.getByRole('article', { name: `${status} 任务任务` })
      const badge = within(row).getByText(label)
      expect(badge.querySelector('svg')).toBeInTheDocument()
    }
  })

  it('以网格卡片列表呈现任务，卡内微标签替代共享表头', async () => {
    apiMocks.list.mockResolvedValue([createTask('completed'), createTask('draft')])
    renderTaskList()

    const rows = await screen.findAllByRole('article')
    expect(rows).toHaveLength(2)
    // 无共享列头：旧表格列头文案不再出现。
    expect(screen.queryByText('任务与文件')).not.toBeInTheDocument()
    expect(screen.queryByText('当前状态')).not.toBeInTheDocument()
    expect(screen.queryByText('最近更新')).not.toBeInTheDocument()
    expect(screen.queryByText('可用操作')).not.toBeInTheDocument()
    // 状态 / 材料 / 更新微标签随每张卡片携带。
    expect(screen.getAllByText('状态')).toHaveLength(2)
    expect(screen.getAllByText('材料')).toHaveLength(2)
    expect(screen.getAllByText('更新')).toHaveLength(2)
  })

  it('主动作按任务状态恢复路由，取消与重试只传固定 taskId', async () => {
    const user = userEvent.setup()
    const activeTask = createTask('analyzing', 'task-active')
    const failedTask = createTask('failed', 'task-failed')
    apiMocks.list.mockResolvedValue([activeTask, failedTask])
    apiMocks.cancel.mockResolvedValue({ ...activeTask, status: 'cancelled' })
    apiMocks.retry.mockResolvedValue({
      ...failedTask,
      status: 'checking_context',
      error: undefined
    })
    renderTaskList()

    const activeRow = await screen.findByRole('article', { name: 'analyzing 任务任务' })
    await user.click(within(activeRow).getByRole('button', { name: '取消' }))
    expect(apiMocks.cancel).toHaveBeenCalledWith('task-active')

    const failedRow = screen.getByRole('article', { name: 'failed 任务任务' })
    await user.click(within(failedRow).getByRole('button', { name: '重试' }))
    expect(apiMocks.retry).toHaveBeenCalledWith('task-failed')
    expect(await screen.findByTestId('location')).toHaveTextContent('/tasks/task-failed/progress')
  })

  it('草稿主动作统一使用状态路由并保留任务 ID', async () => {
    const user = userEvent.setup()
    apiMocks.list.mockResolvedValue([createTask('draft', 'task draft')])
    renderTaskList()

    await user.click(await screen.findByRole('button', { name: '继续配置' }))
    await waitFor(() => {
      expect(screen.getByTestId('location')).toHaveTextContent('/tasks/new?taskId=task%20draft')
    })
  })
})

// 分页夹具：8 条任务（6 个不同状态 + 2 条已完成），pageSize=5 时天然分成 2 页，
// “已完成”筛选可独立验证“筛选变化回第 1 页”语义。
const paginationStatuses: ReadonlyArray<TaskStatus> = [
  'draft',
  'preparing_files',
  'analyzing',
  'awaiting_confirmation',
  'filling',
  'validating',
  'completed',
  'completed'
]

describe('任务列表分页', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
  })

  function mockPaginationTasks(): void {
    apiMocks.list.mockResolvedValue(
      paginationStatuses.map((status, index) => createTask(status, `task-page-${index}`))
    )
  }

  it('pageSize 切到 5 时 8 条任务分 2 页，首页 5 行且首屏按钮禁用正确', async () => {
    const user = userEvent.setup()
    mockPaginationTasks()
    renderTaskList()

    // 默认每页 20 条：8 条同页呈现，单页下四个翻页按钮全部禁用。
    expect(await screen.findAllByRole('article')).toHaveLength(8)
    expect(screen.getByText('第 1 / 1 页 · 共 8 条')).toBeInTheDocument()

    await user.selectOptions(screen.getByRole('combobox', { name: '每页显示条数' }), '5')

    expect(screen.getAllByRole('article')).toHaveLength(5)
    expect(screen.getByText('第 1 / 2 页 · 共 8 条')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '第一页' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '上一页' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '下一页' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '最后一页' })).toBeEnabled()
  })

  it('翻到第 2 页后仅 3 行且末页按钮禁用，pageSize 切回 10 重置第 1 页', async () => {
    const user = userEvent.setup()
    mockPaginationTasks()
    renderTaskList()
    await screen.findAllByRole('article')

    await user.selectOptions(screen.getByRole('combobox', { name: '每页显示条数' }), '5')
    await user.click(screen.getByRole('button', { name: '下一页' }))

    expect(screen.getAllByRole('article')).toHaveLength(3)
    expect(screen.getByText('第 2 / 2 页 · 共 8 条')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '第一页' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '上一页' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '下一页' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '最后一页' })).toBeDisabled()

    // 每页条数变化重置回第 1 页：8 条并入同一页。
    await user.selectOptions(screen.getByRole('combobox', { name: '每页显示条数' }), '10')
    expect(screen.getAllByRole('article')).toHaveLength(8)
    expect(screen.getByText('第 1 / 1 页 · 共 8 条')).toBeInTheDocument()
  })

  it('状态筛选变化后回到第 1 页并只显示筛选结果', async () => {
    const user = userEvent.setup()
    mockPaginationTasks()
    renderTaskList()
    await screen.findAllByRole('article')

    // 先翻到第 2 页，再切换状态筛选：页码重置第 1 页，列表只剩 2 条已完成任务。
    await user.selectOptions(screen.getByRole('combobox', { name: '每页显示条数' }), '5')
    await user.click(screen.getByRole('button', { name: '下一页' }))
    expect(screen.getByText('第 2 / 2 页 · 共 8 条')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '已完成' }))
    expect(screen.getAllByRole('article')).toHaveLength(2)
    expect(screen.getByText('第 1 / 1 页 · 共 2 条')).toBeInTheDocument()
    // 工具栏“当前 N 个”计数基于筛选后总数而非当前页切片。
    expect(screen.getByText('当前 2 个')).toBeInTheDocument()
  })
})
