// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LibraryEntry, LibraryQuery } from '@shared/contracts/library'
import { DEFAULT_PAGE_SIZE } from '@shared/contracts/pagination'
import type { ContextBudget, FillTaskState, TaskFile } from '@shared/contracts/task'
import { StyleProvider } from '../../app/providers/StyleProvider'

const apiMocks = vi.hoisted(() => ({
  tasks: {
    createDraft: vi.fn(),
    get: vi.fn(),
    setTargetFile: vi.fn(),
    addSourceFiles: vi.fn(),
    addSourceFilesFromLibrary: vi.fn(),
    removeTaskFile: vi.fn(),
    prepareFiles: vi.fn(),
    checkCapacity: vi.fn(),
    analyze: vi.fn()
  },
  library: {
    list: vi.fn()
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

// 资料库条目为虚构演示数据（对齐 Mock 服务夹具形态），不指向任何真实材料。
const libraryEntries: LibraryEntry[] = [
  {
    entryId: 'library-entry-1',
    name: '本科成绩单',
    description: undefined,
    tags: ['成绩'],
    fileName: '本科成绩单.pdf',
    extension: '.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 348_160,
    contentHash: 'sha256-demo-transcript',
    createdAt: '2026-08-17T00:00:00.000Z',
    updatedAt: '2026-08-17T00:00:00.000Z'
  },
  {
    entryId: 'library-entry-2',
    name: '个人简历',
    description: undefined,
    tags: ['个人信息'],
    fileName: '个人简历.docx',
    extension: '.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    sizeBytes: 84_120,
    contentHash: 'sha256-demo-resume',
    createdAt: '2026-08-17T00:00:00.000Z',
    updatedAt: '2026-08-17T00:00:00.000Z'
  }
]

// 从资料库加入后的任务来源文件：fileName 为条目入库文件名快照（复制语义），
// 与资料库条目 contentHash 相同（同一内容按 Hash 去重的用例依赖）。
function createLibrarySourceFile(entry: LibraryEntry, index: number): TaskFile {
  return {
    id: `task-draft-source-library-${index}`,
    taskId: 'task-draft',
    role: 'source',
    sourceId: `source-library-${index}`,
    fileName: entry.fileName,
    extension: entry.extension,
    mimeType: entry.mimeType,
    sizeBytes: entry.sizeBytes,
    contentHash: entry.contentHash,
    status: 'pending',
    estimatedInputUnits: 3_200
  }
}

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
          {/* 声明式断言目标：资料库选择器的空库引导应把用户带到资料库列表页。 */}
          <Route path="/library" element={<p>资料库页</p>} />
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
    apiMocks.tasks.addSourceFilesFromLibrary.mockResolvedValue([])
    // 既有用例不打开选择器：资料库列表给一个安全默认值即可。
    apiMocks.library.list.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: DEFAULT_PAGE_SIZE
    })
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

// 资料库选择器与任务创建页集成【3.2 追加】：entryId 上送、复制后来源列表展示、
// 去重提示两分支、空库引导与失败重试。
describe('从资料库选择来源材料', () => {
  beforeAll(() => {
    // jsdom 未实现原生 dialog API，与既有对话框用例一致地补齐最小桩。
    HTMLDialogElement.prototype.showModal = function showModal(): void {
      this.setAttribute('open', '')
    }
    HTMLDialogElement.prototype.close = function close(): void {
      this.removeAttribute('open')
    }
  })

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
    // 复制 API 返回与所选 entryId 对应的任务来源文件（Main 语义：返回全部来源，
    // 本测试只有从资料库加入的文件，故与所选条目一一对应）。
    apiMocks.tasks.addSourceFilesFromLibrary.mockImplementation(
      async (_taskId: string, entryIds: string[]) =>
        libraryEntries
          .filter((entry) => entryIds.includes(entry.entryId))
          .map((entry, index) => createLibrarySourceFile(entry, index + 1))
    )
    // 选择器内的资料库列表：返回两条虚构条目（服务端分页契约形态）。
    apiMocks.library.list.mockImplementation(async (query?: LibraryQuery) => {
      const page = query?.page ?? 1
      const pageSize = query?.pageSize ?? DEFAULT_PAGE_SIZE
      return {
        items: libraryEntries.slice((page - 1) * pageSize, page * pageSize),
        total: libraryEntries.length,
        page,
        pageSize
      }
    })
  })

  afterEach(() => cleanup())

  it('多选确认后按 entryId 调用复制 API，来源列表展示条目文件名快照', async () => {
    const user = userEvent.setup()
    renderView()

    await user.type(screen.getByRole('textbox', { name: /任务名称/ }), '测试填表任务')
    await user.click(screen.getByRole('button', { name: '从资料库选择' }))

    const dialog = await screen.findByRole('dialog', { name: '从资料库选择来源材料' })
    await user.click(within(dialog).getByRole('checkbox', { name: '选择 本科成绩单' }))
    await user.click(within(dialog).getByRole('checkbox', { name: '选择 个人简历' }))
    await user.click(within(dialog).getByRole('button', { name: '确认添加 2 份' }))

    // 只携带任务 ID 与 entryId 列表：页面全程不接触路径或 File 对象。
    expect(apiMocks.tasks.addSourceFilesFromLibrary).toHaveBeenCalledTimes(1)
    expect(apiMocks.tasks.addSourceFilesFromLibrary).toHaveBeenCalledWith('task-draft', [
      'library-entry-1',
      'library-entry-2'
    ])
    expect(apiMocks.tasks.addSourceFiles).not.toHaveBeenCalled()

    // 来源列表展示的是条目入库文件名快照（TaskFile 契约无路径字段）。
    expect(await screen.findByText('本科成绩单.pdf')).toBeInTheDocument()
    expect(screen.getByText('个人简历.docx')).toBeInTheDocument()
    expect(await screen.findByText(/已加入 2 份来源材料/)).toBeInTheDocument()
  })

  it('所选内容已存在时按内容 Hash 复用，不重复累计容量', async () => {
    const user = userEvent.setup()
    // mock 实现按所选 entryId 返回来源文件：第二次加入同一内容条目时，
    // 返回列表的内容 Hash 与现有来源完全一致，页面应走复用分支。
    renderView()

    await user.type(screen.getByRole('textbox', { name: /任务名称/ }), '测试填表任务')
    await user.click(screen.getByRole('button', { name: '从资料库选择' }))
    let dialog = await screen.findByRole('dialog', { name: '从资料库选择来源材料' })
    await user.click(within(dialog).getByRole('checkbox', { name: '选择 本科成绩单' }))
    await user.click(within(dialog).getByRole('button', { name: '确认添加 1 份' }))
    expect(await screen.findByText(/已加入 1 份来源材料/)).toBeInTheDocument()

    // 再次加入同一内容条目：内容 Hash 与现有来源一致，走复用分支。
    await user.click(screen.getByRole('button', { name: '从资料库选择' }))
    dialog = await screen.findByRole('dialog', { name: '从资料库选择来源材料' })
    await user.click(within(dialog).getByRole('checkbox', { name: '选择 本科成绩单' }))
    await user.click(within(dialog).getByRole('button', { name: '确认添加 1 份' }))

    expect(
      await screen.findByText('所选内容已存在，已按内容 Hash 复用，未重复加入或累计容量。')
    ).toBeInTheDocument()
    expect(apiMocks.tasks.addSourceFilesFromLibrary).toHaveBeenCalledTimes(2)
  })

  it('复制失败进入 source 错误面板，重试按原 entryId 列表重发', async () => {
    const user = userEvent.setup()
    const copyError = {
      code: 'LIBRARY_ENTRY_NOT_FOUND',
      message: '资料条目不存在或已删除',
      retryable: true
    }
    apiMocks.tasks.addSourceFilesFromLibrary
      .mockRejectedValueOnce(copyError)
      .mockResolvedValueOnce([createLibrarySourceFile(libraryEntries[0], 1)])
    renderView()

    await user.type(screen.getByRole('textbox', { name: /任务名称/ }), '测试填表任务')
    await user.click(screen.getByRole('button', { name: '从资料库选择' }))
    const dialog = await screen.findByRole('dialog', { name: '从资料库选择来源材料' })
    await user.click(within(dialog).getByRole('checkbox', { name: '选择 本科成绩单' }))
    await user.click(within(dialog).getByRole('button', { name: '确认添加 1 份' }))

    expect(await screen.findByText('资料条目不存在或已删除')).toBeInTheDocument()
    // 确认后选择器已关闭；重试动作是重发资料库复制而非重开系统文件对话框。
    await user.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => {
      expect(apiMocks.tasks.addSourceFilesFromLibrary).toHaveBeenCalledTimes(2)
    })
    expect(apiMocks.tasks.addSourceFilesFromLibrary).toHaveBeenLastCalledWith('task-draft', [
      'library-entry-1'
    ])
    expect(await screen.findByText('本科成绩单.pdf')).toBeInTheDocument()
  })

  it('空库引导经应用内导航跳转资料库页', async () => {
    const user = userEvent.setup()
    apiMocks.library.list.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: DEFAULT_PAGE_SIZE
    })
    renderView()

    await user.type(screen.getByRole('textbox', { name: /任务名称/ }), '测试填表任务')
    await user.click(screen.getByRole('button', { name: '从资料库选择' }))

    const dialog = await screen.findByRole('dialog', { name: '从资料库选择来源材料' })
    expect(within(dialog).getByText('资料库还是空的')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: '去资料库上传' }))

    expect(await screen.findByText('资料库页')).toBeInTheDocument()
    expect(apiMocks.tasks.addSourceFilesFromLibrary).not.toHaveBeenCalled()
  })
})
