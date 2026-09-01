// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContextBudget, FillTaskState, TaskFile } from '@shared/contracts/task'
import { StyleProvider } from '../../app/providers/StyleProvider'

const apiMocks = vi.hoisted(() => ({
  tasks: {
    createDraft: vi.fn(),
    get: vi.fn(),
    setTargetFile: vi.fn(),
    addSourceFiles: vi.fn(),
    removeTaskFile: vi.fn(),
    prepareFiles: vi.fn(),
    checkCapacity: vi.fn(),
    analyze: vi.fn()
  }
}))

vi.mock('../../services/easyfill-api', () => ({ easyfillApi: apiMocks }))
vi.mock('../../app/providers/session-context', () => ({
  useSession: () => ({
    handleApiError: (error: unknown) => error
  })
}))
vi.mock('../../app/app-shell-context', () => ({
  useAppShellContext: () => ({ provider: null, startup: null, aiTaskAvailable: true })
}))

import { TaskCreateView } from './index'

const targetFile: TaskFile = {
  id: 'task-draft-target',
  taskId: 'task-draft',
  role: 'target_workbook',
  fileName: '奖学金申请.xlsx',
  extension: '.xlsx',
  mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  sizeBytes: 12_800,
  contentHash: 'target-hash',
  status: 'pending',
  estimatedInputUnits: 2_400
}

const sourceFiles: TaskFile[] = [
  {
    id: 'task-draft-source-profile',
    taskId: 'task-draft',
    role: 'source',
    sourceId: 'source-profile',
    fileName: '个人信息.xlsx',
    extension: '.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    sizeBytes: 8_640,
    contentHash: 'profile-hash',
    status: 'pending',
    estimatedInputUnits: 3_600
  },
  {
    id: 'task-draft-source-resume',
    taskId: 'task-draft',
    role: 'source',
    sourceId: 'source-resume',
    fileName: '个人简历.docx',
    extension: '.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    sizeBytes: 84_120,
    contentHash: 'resume-hash',
    status: 'pending',
    estimatedInputUnits: 5_000
  }
]

const fitsBudget: ContextBudget = {
  providerId: 'mock',
  modelId: 'easyfill-direct-mock-v1',
  capabilityVersion: 'direct-context-v1',
  providerLimit: 32_000,
  estimatedInput: 11_000,
  reservedOutput: 4_000,
  safetyMargin: 3_000,
  estimatedTotal: 18_000,
  status: 'fits',
  checkedAt: '2026-09-01T00:00:00.000Z',
  blockingReasons: []
}

function createTask(overrides: Partial<FillTaskState> = {}): FillTaskState {
  return {
    taskId: 'task-draft',
    userId: 'user-1',
    name: '测试填表任务',
    status: 'draft',
    analysisVersion: 1,
    providerBinding: {
      providerId: 'mock',
      modelId: 'easyfill-direct-mock-v1',
      adapterVersion: '1.0.0',
      capabilityVersion: 'direct-context-v1'
    },
    originalFileName: '尚未选择目标工作簿',
    progress: 0,
    steps: [],
    decisions: [],
    validationIssues: [],
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    ...overrides
  }
}

function renderView(initialEntry = '/tasks/new'): void {
  render(
    <StyleProvider>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/tasks/new" element={<TaskCreateView />} />
          <Route path="/tasks/:taskId/resolve" element={<p>风险处理页</p>} />
          <Route path="/tasks" element={<p>任务列表页</p>} />
        </Routes>
      </MemoryRouter>
    </StyleProvider>
  )
}

async function selectCompleteFileSet(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.type(screen.getByRole('textbox', { name: /任务名称/ }), '测试填表任务')
  await user.click(screen.getByRole('button', { name: '选择目标工作簿' }))
  await user.click(screen.getByRole('button', { name: '添加来源材料' }))
}

describe('阶段 1 任务创建与完整上下文门禁', () => {
  afterEach(() => cleanup())

  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.tasks.createDraft.mockResolvedValue(createTask())
    apiMocks.tasks.get.mockResolvedValue(createTask())
    apiMocks.tasks.setTargetFile.mockResolvedValue(targetFile)
    apiMocks.tasks.addSourceFiles.mockResolvedValue(sourceFiles)
    apiMocks.tasks.removeTaskFile.mockResolvedValue(undefined)
    apiMocks.tasks.prepareFiles.mockResolvedValue(
      createTask({
        status: 'checking_context',
        targetFile: { ...targetFile, status: 'ready' },
        sourceFiles: sourceFiles.map((file) => ({ ...file, status: 'ready' }))
      })
    )
    apiMocks.tasks.checkCapacity.mockResolvedValue(fitsBudget)
    apiMocks.tasks.analyze.mockResolvedValue(
      createTask({ status: 'awaiting_user_input', targetFile, sourceFiles })
    )
  })

  it('首次文件动作惰性建立草稿，目标与来源调用只携带任务 ID', async () => {
    const user = userEvent.setup()
    renderView()

    await selectCompleteFileSet(user)

    expect(apiMocks.tasks.createDraft).toHaveBeenCalledTimes(1)
    expect(apiMocks.tasks.createDraft).toHaveBeenCalledWith({ name: '测试填表任务' })
    expect(apiMocks.tasks.setTargetFile).toHaveBeenCalledWith('task-draft')
    expect(apiMocks.tasks.addSourceFiles).toHaveBeenCalledWith('task-draft')
    expect(apiMocks.tasks.setTargetFile.mock.calls[0]).toHaveLength(1)
    expect(apiMocks.tasks.addSourceFiles.mock.calls[0]).toHaveLength(1)
    expect(screen.getByText('奖学金申请.xlsx')).toBeInTheDocument()
    expect(screen.getByText('个人简历.docx')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '添加来源材料' }))
    expect(await screen.findByText(/已按内容 Hash 复用/)).toBeInTheDocument()
    expect(apiMocks.tasks.createDraft).toHaveBeenCalledTimes(1)
  })

  it('仅在文件 ready、容量 fits 且确认完整发送后分析，并按共享状态路由', async () => {
    const user = userEvent.setup()
    renderView()
    await selectCompleteFileSet(user)

    const analyzeButton = screen.getByRole('button', { name: '开始完整分析' })
    expect(analyzeButton).toBeDisabled()
    await user.click(screen.getByRole('button', { name: '准备文件并检查容量' }))

    expect(await screen.findByText('容量可用')).toBeInTheDocument()
    expect(apiMocks.tasks.prepareFiles).toHaveBeenCalledWith('task-draft')
    expect(apiMocks.tasks.checkCapacity).toHaveBeenCalledWith('task-draft')
    expect(analyzeButton).toBeDisabled()

    const privacyConfirmation = screen.getByRole('checkbox', { name: /全部 2 份来源材料完整发送/ })
    expect(privacyConfirmation).toBeEnabled()
    await user.click(privacyConfirmation)
    expect(analyzeButton).toBeEnabled()
    await user.click(analyzeButton)

    expect(await screen.findByText('风险处理页')).toBeInTheDocument()
    expect(apiMocks.tasks.analyze).toHaveBeenCalledWith('task-draft')
  })

  it('用户取消文件选择时静默处理：不触发错误面板，只提示未做任何更改', async () => {
    const user = userEvent.setup()
    const cancelledError = {
      code: 'FILE_SELECTION_CANCELLED',
      message: '已取消文件选择',
      retryable: false
    }
    apiMocks.tasks.setTargetFile.mockRejectedValueOnce(cancelledError)
    renderView()
    await user.type(screen.getByRole('textbox', { name: /任务名称/ }), '测试填表任务')
    await user.click(screen.getByRole('button', { name: '选择目标工作簿' }))

    // 轻提示替代错误面板：页面没有 alert 级错误，草稿与门禁保持原状。
    expect(await screen.findByText('已取消选择目标工作簿，任务文件未改变。')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(apiMocks.tasks.createDraft).toHaveBeenCalledTimes(1)

    // 取消后可以立即重新选择（busyAction 已复位）。
    apiMocks.tasks.setTargetFile.mockResolvedValue(targetFile)
    await user.click(screen.getByRole('button', { name: '选择目标工作簿' }))
    expect(await screen.findByText('奖学金申请.xlsx')).toBeInTheDocument()
  })

  it('容量 exceeded 时展示阻断原因并保持完整分析不可用', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.checkCapacity.mockResolvedValue({
      ...fitsBudget,
      estimatedInput: 36_000,
      estimatedTotal: 43_000,
      status: 'exceeded',
      blockingReasons: ['完整文件集合预计超过 Mock Provider 上下文上限']
    })
    renderView()
    await selectCompleteFileSet(user)
    await user.click(screen.getByRole('button', { name: '准备文件并检查容量' }))

    expect(await screen.findByText('容量已超限')).toBeInTheDocument()
    expect(screen.getByText('完整文件集合预计超过 Mock Provider 上下文上限')).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: /完整发送/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: '开始完整分析' })).toBeDisabled()
    expect(apiMocks.tasks.analyze).not.toHaveBeenCalled()
  })

  it('任一来源读取失败时不检查容量，并允许就地重新准备后恢复', async () => {
    const user = userEvent.setup()
    const fileError = {
      code: 'TASK_FILE_READ_FAILED',
      message: '无法读取来源文件，请移除后重试',
      retryable: true
    }
    const failedSources = sourceFiles.map((file, index) =>
      index === 1 ? { ...file, status: 'failed' as const, error: fileError } : file
    )
    apiMocks.tasks.prepareFiles
      .mockResolvedValueOnce(
        createTask({
          status: 'failed',
          targetFile: { ...targetFile, status: 'ready' },
          sourceFiles: failedSources,
          error: {
            code: 'TASK_FILE_READ_FAILED',
            message: '至少一个来源文件读取失败',
            retryable: true
          }
        })
      )
      .mockResolvedValueOnce(
        createTask({
          status: 'checking_context',
          targetFile: { ...targetFile, status: 'ready' },
          sourceFiles: sourceFiles.map((file) => ({ ...file, status: 'ready' }))
        })
      )
    renderView()
    await selectCompleteFileSet(user)
    await user.click(screen.getByRole('button', { name: '准备文件并检查容量' }))

    expect(await screen.findByText('至少一个来源文件读取失败')).toBeInTheDocument()
    expect(screen.getByText('无法读取来源文件，请移除后重试')).toBeInTheDocument()
    expect(apiMocks.tasks.checkCapacity).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '开始完整分析' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(apiMocks.tasks.prepareFiles).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('容量可用')).toBeInTheDocument()
  })
})
