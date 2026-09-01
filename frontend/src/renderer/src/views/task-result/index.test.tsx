// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FieldDecision, FillTaskState } from '@shared/contracts/task'
import { StyleProvider } from '../../app/providers/StyleProvider'

const apiMocks = vi.hoisted(() => ({
  handleApiError: vi.fn((error: unknown) => error),
  tasks: {
    get: vi.fn(),
    export: vi.fn(),
    reopenReview: vi.fn()
  }
}))

// 页面测试只替换类型化 Renderer Service，不接触文件系统或任意 IPC Channel。
vi.mock('../../services/easyfill-api', () => ({ easyfillApi: apiMocks }))
vi.mock('../../app/providers/session-context', () => ({
  useSession: () => ({ handleApiError: apiMocks.handleApiError })
}))

import { TaskResultView } from './index'

const profileSource = {
  sourceId: 'source-profile',
  fileName: '个人信息.xlsx',
  location: { sheet: '个人信息', range: 'B4:B8' },
  excerpt: '姓名：张明远'
}

const decisions: FieldDecision[] = [
  {
    fieldId: 'field-name',
    label: '申请人姓名',
    required: true,
    status: 'Confirmed',
    candidates: [{ value: '张明远', sources: [profileSource] }],
    proposedValue: '张明远',
    sources: [profileSource],
    finalValue: '张明远',
    selectedCandidateIndex: 0,
    userModified: false,
    requiresReview: false
  },
  {
    fieldId: 'field-note',
    label: '备注',
    required: false,
    status: 'Missing',
    candidates: [],
    userModified: true,
    requiresReview: false
  }
]

const completedTask: FillTaskState = {
  taskId: 'task-completed',
  userId: 'user-1',
  name: '奖学金申请',
  status: 'completed',
  providerBinding: {
    providerId: 'mock',
    modelId: 'direct-mock-v1',
    adapterVersion: '1.0.0',
    capabilityVersion: 'direct-context-v1'
  },
  originalFileName: '奖学金申请.xlsx',
  progress: 100,
  steps: [{ id: 'human-review', label: '等待人工处理', status: 'completed' }],
  decisions,
  validationIssues: [],
  outputFileName: '奖学金申请_已填写_v2.xlsx',
  artifacts: [
    {
      artifactId: 'task-completed-artifact-1',
      version: 1,
      fileName: '奖学金申请_已填写.xlsx',
      createdAt: '2026-09-01T01:00:00.000Z'
    },
    {
      artifactId: 'task-completed-artifact-2',
      version: 2,
      fileName: '奖学金申请_已填写_v2.xlsx',
      createdAt: '2026-09-01T02:00:00.000Z'
    }
  ],
  activities: [
    {
      activityId: 'task-completed-activity-1',
      action: 'result_generated',
      summary: '已生成结果文件 v1',
      createdAt: '2026-09-01T01:00:00.000Z'
    },
    {
      activityId: 'task-completed-activity-2',
      action: 'result_generated',
      summary: '已生成结果文件 v2',
      createdAt: '2026-09-01T02:00:00.000Z'
    }
  ],
  report: {
    taskId: 'task-completed',
    recognized: 2,
    confirmed: 1,
    userConfirmed: 1,
    inferred: 0,
    missing: 1,
    risks: 1,
    completionRate: 50,
    sourceCoverageRate: 50,
    fields: decisions,
    issues: []
  },
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T02:00:00.000Z'
}

function renderResultView(): void {
  render(
    <StyleProvider>
      <MemoryRouter initialEntries={['/tasks/task-completed/result']}>
        <Routes>
          <Route path="/tasks/:taskId/result" element={<TaskResultView />} />
          <Route path="/tasks/:taskId/review" element={<p>审核页</p>} />
          <Route path="/tasks" element={<p>任务列表</p>} />
        </Routes>
      </MemoryRouter>
    </StyleProvider>
  )
}

describe('任务结果与产物导出', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.tasks.get.mockResolvedValue(completedTask)
  })

  afterEach(() => cleanup())

  it('展示来源覆盖率、版本清单和 Mock 说明，不提供知识回写', async () => {
    renderResultView()

    expect(await screen.findByText('来源覆盖率')).toBeInTheDocument()
    // 完成率与来源覆盖率同为 50%，两份指标并列呈现。
    expect(screen.getAllByText('50%')).toHaveLength(2)
    // 预览区块继续呈现字段明细与最终值，迁移不回归报告展示。
    expect(screen.getByText('结果预览')).toBeInTheDocument()
    expect(screen.getByText('申请人姓名')).toBeInTheDocument()
    expect(screen.getByText(/当前结果版本 v2/)).toBeInTheDocument()
    expect(screen.getByRole('radiogroup', { name: '选择导出的结果版本' })).toBeInTheDocument()
    expect(screen.getByLabelText('导出版本 v2 奖学金申请_已填写_v2.xlsx')).toBeChecked()
    expect(screen.getByText(/不会在本地写入真实 Excel 文件/)).toBeInTheDocument()
    // 旧知识回写面板已删除，页面不再出现任何回写入口。
    expect(screen.queryByText(/回写/)).not.toBeInTheDocument()
    expect(apiMocks.tasks.export).not.toHaveBeenCalled()
  })

  it('默认导出最新版本，切换版本后按所选 artifactId 导出', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.export.mockResolvedValue('mock-export://task-completed-artifact-2')
    renderResultView()

    await user.click(await screen.findByRole('button', { name: 'Mock 导出结果 v2' }))
    await waitFor(() => {
      expect(apiMocks.tasks.export).toHaveBeenCalledWith(
        'task-completed',
        'task-completed-artifact-2'
      )
    })
    expect(await screen.findByText(/Mock 导出已准备/)).toBeInTheDocument()
    expect(screen.getByText(/未写入真实文件/)).toBeInTheDocument()

    await user.click(screen.getByLabelText('导出版本 v1 奖学金申请_已填写.xlsx'))
    await user.click(screen.getByRole('button', { name: 'Mock 导出结果 v1' }))
    await waitFor(() => {
      expect(apiMocks.tasks.export).toHaveBeenCalledWith(
        'task-completed',
        'task-completed-artifact-1'
      )
    })
  })

  it('非法产物 ID 返回统一错误面板，重试后可恢复', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.export
      .mockRejectedValueOnce({
        code: 'TASK_ARTIFACT_NOT_FOUND',
        message: '产物不存在或不属于当前任务',
        retryable: false
      })
      .mockResolvedValueOnce('mock-export://task-completed-artifact-2')
    renderResultView()

    await user.click(await screen.findByRole('button', { name: 'Mock 导出结果 v2' }))
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('产物不存在或不属于当前任务')).toBeInTheDocument()
    expect(apiMocks.tasks.export).toHaveBeenCalledTimes(1)
  })

  it('返回审核调用固定 API 并进入当前任务审核路由', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.reopenReview.mockResolvedValue({
      ...completedTask,
      status: 'awaiting_confirmation'
    })
    renderResultView()

    await user.click(await screen.findByRole('button', { name: '返回审核并生成新版本' }))
    expect(apiMocks.tasks.reopenReview).toHaveBeenCalledWith('task-completed')
    expect(await screen.findByText('审核页')).toBeInTheDocument()
  })

  it('返回审核失败时错误面板的重试再次调用返回审核而不是导出', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.reopenReview
      .mockRejectedValueOnce({
        code: 'TASK_STATE_CONFLICT',
        message: '任务状态不匹配，无法返回审核',
        retryable: true
      })
      .mockResolvedValueOnce({
        ...completedTask,
        status: 'awaiting_confirmation'
      })
    renderResultView()

    await user.click(await screen.findByRole('button', { name: '返回审核并生成新版本' }))
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('任务状态不匹配，无法返回审核')).toBeInTheDocument()

    // 错误来自返回审核，重试必须回到返回审核操作本身，不得误触发导出。
    await user.click(within(alert).getByRole('button', { name: '重试' }))
    expect(apiMocks.tasks.reopenReview).toHaveBeenCalledTimes(2)
    expect(apiMocks.tasks.export).not.toHaveBeenCalled()
    expect(await screen.findByText('审核页')).toBeInTheDocument()
  })

  it('导出成功但快照刷新失败时保留成功提示且不出现导出错误面板', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.export.mockResolvedValue('mock-export://task-completed-artifact-2')
    // 首次读取用于页面加载，导出后的快照刷新改为失败，验证错误不被计入导出结果。
    apiMocks.tasks.get.mockResolvedValueOnce(completedTask).mockRejectedValueOnce({
      code: 'TASK_READ_FAILED',
      message: '读取任务快照失败',
      retryable: true
    })
    renderResultView()

    await user.click(await screen.findByRole('button', { name: 'Mock 导出结果 v2' }))
    expect(await screen.findByText(/Mock 导出已准备/)).toBeInTheDocument()
    // 等到快照刷新已执行并失败后，页面仍不应出现错误面板，旧快照继续支撑展示。
    await waitFor(() => {
      expect(apiMocks.tasks.get).toHaveBeenCalledTimes(2)
    })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('结果预览')).toBeInTheDocument()
  })
})
