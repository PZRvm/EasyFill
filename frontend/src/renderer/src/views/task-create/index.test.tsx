// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LibraryEntry, LibraryQuery } from '@shared/contracts/library'
import { DEFAULT_PAGE_SIZE } from '@shared/contracts/pagination'
import type { ProviderDescriptor } from '@shared/contracts/provider'
import type { FillTaskState, TaskFile } from '@shared/contracts/task'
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
    analyze: vi.fn(),
    confirm: vi.fn(),
    updatePrompt: vi.fn(),
    updateName: vi.fn()
  },
  library: {
    list: vi.fn()
  }
}))

vi.mock('../../services/easyfill-api', () => ({ easyfillApi: apiMocks }))
// handleApiError 必须是稳定引用：use-task-draft 的 resume effect 以它为依赖，
// 每次渲染返回新函数会让 effect 反复重跑，把编辑中的输入回灌成快照旧值。
const sessionStub = vi.hoisted(() => ({
  handleApiError: (error: unknown) => error
}))
vi.mock('../../app/providers/session-context', () => ({
  useSession: () => sessionStub
}))
// AppShell 上下文桩（对齐 sessionStub 的 hoisted 手法）：默认无 Provider，
// 保持既有用例口径；来源上限说明用例按需覆写 appShellStub.provider，
// 覆盖 maxFilesPerRequest 有无两个分支（用后必须复位，防止跨用例泄漏）。
const appShellStub = vi.hoisted(() => ({
  provider: null as ProviderDescriptor | null
}))
vi.mock('../../app/app-shell-context', () => ({
  useAppShellContext: () => ({
    provider: appShellStub.provider,
    startup: null,
    aiTaskAvailable: true
  })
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

function createTask(overrides: Partial<FillTaskState> = {}): FillTaskState {
  return {
    taskId: 'task-draft',
    userId: 'user-1',
    name: '测试填表任务',
    taskType: 'form_fill',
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
          {/* 生成任务"开始生成"（confirm）返回 completed，按共享状态路由进结果页。 */}
          <Route path="/tasks/:taskId/result" element={<p>结果页</p>} />
          <Route path="/tasks" element={<p>任务列表页</p>} />
          {/* 声明式断言目标：资料库选择器的空库引导应把用户带到资料库列表页。 */}
          <Route path="/library" element={<p>资料库页</p>} />
          {/* 声明式断言目标：来源行回链徽标应把用户带到资料条目详情页。 */}
          <Route path="/library/:entryId" element={<p>资料条目详情页</p>} />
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
        status: 'draft',
        targetFile: { ...targetFile, status: 'ready' },
        sourceFiles: sourceFiles.map((file) => ({ ...file, status: 'ready' }))
      })
    )
    apiMocks.tasks.analyze.mockResolvedValue(
      createTask({ status: 'awaiting_user_input', targetFile, sourceFiles })
    )
  })

  it('首次文件动作惰性建立草稿，目标与来源调用只携带任务 ID', async () => {
    const user = userEvent.setup()
    renderView()

    await selectCompleteFileSet(user)

    expect(apiMocks.tasks.createDraft).toHaveBeenCalledTimes(1)
    expect(apiMocks.tasks.createDraft).toHaveBeenCalledWith({
      taskType: 'form_fill',
      name: '测试填表任务'
    })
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

  it('确认完整发送后一键开始分析：准备在动作内串行完成并按共享状态路由', async () => {
    const user = userEvent.setup()
    renderView()
    await selectCompleteFileSet(user)

    // 容量门禁已移除：文件选好即可勾选确认（无需先"准备文件并检查容量"）。
    const analyzeButton = screen.getByRole('button', { name: '开始分析' })
    expect(analyzeButton).toBeDisabled()
    const privacyConfirmation = screen.getByRole('checkbox', { name: /全部 2 份来源材料完整发送/ })
    expect(privacyConfirmation).toBeEnabled()
    await user.click(privacyConfirmation)
    expect(analyzeButton).toBeEnabled()
    await user.click(analyzeButton)

    // 一次动作串行完成：prepareFiles（读文件）→ analyze（分析）。
    expect(await screen.findByText('风险处理页')).toBeInTheDocument()
    expect(apiMocks.tasks.prepareFiles).toHaveBeenCalledWith('task-draft')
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

  it('准备阶段读取失败就地在开始动作内呈现，重试走同一动作可恢复', async () => {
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
          status: 'draft',
          targetFile: { ...targetFile, status: 'ready' },
          sourceFiles: sourceFiles.map((file) => ({ ...file, status: 'ready' }))
        })
      )
    renderView()
    await selectCompleteFileSet(user)
    await user.click(screen.getByRole('checkbox', { name: /全部 2 份来源材料完整发送/ }))
    await user.click(screen.getByRole('button', { name: '开始分析' }))

    // 准备（读文件）失败：错误面板与文件行红字就地呈现，分析未发起；
    // 轻提示点名到具体文件与原因【2026-09】，不必逐行扫红字。
    expect(await screen.findByText('至少一个来源文件读取失败')).toBeInTheDocument()
    expect(screen.getByText('无法读取来源文件，请移除后重试')).toBeInTheDocument()
    expect(
      screen.getByText(/以下文件未通过检查：「个人简历.docx」无法读取来源文件/)
    ).toBeInTheDocument()
    expect(apiMocks.tasks.analyze).not.toHaveBeenCalled()

    // 重试 = 同一开始动作：重新准备成功后继续分析。
    await user.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(apiMocks.tasks.prepareFiles).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('风险处理页')).toBeInTheDocument()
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
        status: 'draft',
        targetFile: { ...targetFile, status: 'ready' },
        sourceFiles: sourceFiles.map((file) => ({ ...file, status: 'ready' }))
      })
    )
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
    // 新文件停留在"等待读取"，就绪由开始动作一体完成。
    expect(
      await screen.findByText(/已加入 2 份来源材料；确认发送范围后即可开始/)
    ).toBeInTheDocument()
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

  it('未填名称也可直接从资料库选文件：默认名建草稿，准备门禁等待提示词补齐', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.createDraft.mockResolvedValue(createTask({ taskType: 'generate' }))
    renderView()

    // 生成任务：名称与提示词均为空，来源入口照常可点【用户实测反馈：文件随时可选】。
    await user.click(screen.getByRole('radio', { name: /生成任务/ }))
    await user.click(screen.getByRole('button', { name: '从资料库选择' }))

    const dialog = await screen.findByRole('dialog', { name: '从资料库选择来源材料' })
    await user.click(within(dialog).getByRole('checkbox', { name: '选择 本科成绩单' }))
    await user.click(within(dialog).getByRole('button', { name: '确认添加 1 份' }))

    // 草稿以默认名「未命名任务」建立：createDraft 收到的是合法非空名称；
    // 建草稿提示随后被"已加入材料"提示覆盖（notice 单槽），不再单独断言。
    await waitFor(() =>
      expect(apiMocks.tasks.createDraft).toHaveBeenCalledWith({
        taskType: 'generate',
        name: '未命名任务'
      })
    )
    expect(await screen.findByText(/已加入 1 份来源材料/)).toBeInTheDocument()

    // 完整性门禁收口在开始侧：提示词未补齐时确认框与开始按钮禁用、门禁句点名提示词。
    expect(screen.getByRole('checkbox', { name: /完整发送/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: '开始生成' })).toBeDisabled()
    expect(screen.getByText('先填写任务提示词，告诉 AI 要生成什么')).toBeInTheDocument()

    // 补填名称与提示词后门禁恢复；名称输入框在草稿建立后仍可编辑。
    const nameField = screen.getByRole('textbox', { name: /任务名称/ })
    expect(nameField).toBeEnabled()
    await user.type(nameField, '简历文档')
    await user.type(screen.getByRole('textbox', { name: /任务提示词/ }), '整理成简历')
    expect(screen.getByRole('checkbox', { name: /完整发送/ })).toBeEnabled()
    expect(screen.getByRole('button', { name: '开始生成' })).toBeDisabled()
    await user.click(screen.getByRole('checkbox', { name: /完整发送/ }))
    expect(screen.getByRole('button', { name: '开始生成' })).toBeEnabled()
  })

  it('确认添加连点两次只建一个草稿：并发 ensureDraft 共享同一在途请求', async () => {
    // 建草稿 Promise 手动控制：把两次确认都压进"草稿尚未回填"的窗口，
    // 复现双击确认时两次 ensureDraft 并发的真实时序。
    let resolveDraft!: (task: FillTaskState) => void
    apiMocks.tasks.createDraft.mockImplementation(
      () =>
        new Promise<FillTaskState>((resolve) => {
          resolveDraft = resolve
        })
    )
    const user = userEvent.setup()
    renderView()

    await user.type(screen.getByRole('textbox', { name: /任务名称/ }), '测试填表任务')
    await user.click(screen.getByRole('button', { name: '从资料库选择' }))
    const dialog = await screen.findByRole('dialog', { name: '从资料库选择来源材料' })
    await user.click(within(dialog).getByRole('checkbox', { name: '选择 本科成绩单' }))
    const confirmButton = within(dialog).getByRole('button', { name: '确认添加 1 份' })

    // 原生同步双击：两次 onConfirm 都落在对话框仍挂载、建草稿在途的窗口内
    // （fireEvent 每次会触发重渲染导致第二次点击落在卸载后的节点上，不复现）。
    await act(async () => {
      confirmButton.click()
      confirmButton.click()
    })

    resolveDraft(createTask())
    await waitFor(() => expect(apiMocks.tasks.createDraft).toHaveBeenCalledTimes(1))
    // 两个动作都会继续加入材料：指向同一草稿，第二次按内容 Hash 复用（不重复累计）。
    expect(apiMocks.tasks.addSourceFilesFromLibrary).toHaveBeenCalledTimes(2)
    expect(apiMocks.tasks.addSourceFilesFromLibrary).toHaveBeenCalledWith('task-draft', [
      'library-entry-1'
    ])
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

// 任务类型二选一与任务提示词【阶段 4，PRD §5.14 / §13】：生成任务无目标表区块、
// 提示词必填；填表任务提示词选填且不参与门控；类型切换保留已填输入，
// 草稿建立后类型锁定（taskType 随 createDraft 落库，创建后不可更改）。
describe('任务类型切换与任务提示词', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.tasks.createDraft.mockResolvedValue(createTask())
    apiMocks.tasks.get.mockResolvedValue(createTask())
    apiMocks.tasks.setTargetFile.mockResolvedValue(targetFile)
    apiMocks.tasks.addSourceFiles.mockResolvedValue(sourceFiles)
    apiMocks.tasks.addSourceFilesFromLibrary.mockResolvedValue([])
    apiMocks.tasks.removeTaskFile.mockResolvedValue(undefined)
    apiMocks.tasks.prepareFiles.mockResolvedValue(
      createTask({
        status: 'draft',
        targetFile: { ...targetFile, status: 'ready' },
        sourceFiles: sourceFiles.map((file) => ({ ...file, status: 'ready' }))
      })
    )
    apiMocks.tasks.analyze.mockResolvedValue(
      createTask({ status: 'awaiting_user_input', targetFile, sourceFiles })
    )
    // 生成任务主操作：confirm 返回 completed，按共享状态路由进结果页。
    apiMocks.tasks.confirm.mockResolvedValue(
      createTask({ taskType: 'generate', status: 'completed' })
    )
    // 提示词落库默认返回 draft 态快照（对齐服务层 applyPromptChanged 的回退语义）。
    apiMocks.tasks.updatePrompt.mockResolvedValue(createTask())
    apiMocks.library.list.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: DEFAULT_PAGE_SIZE
    })
  })

  afterEach(() => cleanup())

  it('生成任务隐藏目标表区块，隐私提示改为仅来源文档口径', async () => {
    const user = userEvent.setup()
    renderView()

    // 默认填表任务：目标表区块与含目标表表述的隐私文案存在。
    expect(screen.getByRole('heading', { name: '目标工作簿' })).toBeInTheDocument()
    expect(screen.getByText(/来源材料完整发送/).textContent).toContain('目标表')

    await user.click(screen.getByRole('radio', { name: /生成任务/ }))
    // 上传入口与区块标题整体隐藏；主按钮与门禁文案切换为生成口径（名称未填时
    // 首道门是名称；填好名称后暴露生成专属的提示词门禁）。
    expect(screen.queryByRole('heading', { name: '目标工作簿' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '选择目标工作簿' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '开始生成' })).toBeDisabled()
    expect(screen.getByText('请填写任务名称')).toBeInTheDocument()
    await user.type(screen.getByRole('textbox', { name: /任务名称/ }), '测试生成任务')
    expect(screen.getByText('先填写任务提示词，告诉 AI 要生成什么')).toBeInTheDocument()
    // 隐私提示只保留来源文档表述，不再包含"目标表"。
    expect(screen.getByText(/来源材料完整发送/).textContent).not.toContain('目标表')
  })

  it('生成任务未填提示词仍可选文件建草稿：准备与开始生成两道门禁等待提示词', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.createDraft.mockResolvedValue(createTask({ taskType: 'generate' }))
    renderView()

    await user.click(screen.getByRole('radio', { name: /生成任务/ }))
    // 名称已填、提示词留空：文件入口照常可用（先选文件后补提示词是合法顺序）。
    await user.type(screen.getByRole('textbox', { name: /任务名称/ }), '测试生成任务')
    await user.click(screen.getByRole('button', { name: '添加来源材料' }))

    await waitFor(() => expect(apiMocks.tasks.createDraft).toHaveBeenCalledTimes(1))
    expect(apiMocks.tasks.addSourceFiles).toHaveBeenCalledWith('task-draft')
    // 提示词缺失：确认框与主按钮同口径禁用，门禁句点名提示词。
    expect(screen.getByRole('checkbox', { name: /完整发送/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: '开始生成' })).toBeDisabled()
    expect(screen.getByText('先填写任务提示词，告诉 AI 要生成什么')).toBeInTheDocument()
  })

  it('草稿建立后修改名称：开始动作前经 updateName 落库且不阻塞流程', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.updateName.mockResolvedValue(createTask({ name: '改名后的任务' }))
    renderView()
    await selectCompleteFileSet(user)

    // 草稿建立后名称输入框仍可编辑：清空重填新名称，随开始动作落库。
    const nameField = screen.getByRole('textbox', { name: /任务名称/ })
    await user.clear(nameField)
    await user.type(nameField, '改名后的任务')
    await user.click(screen.getByRole('checkbox', { name: /全部 2 份来源材料完整发送/ }))
    await user.click(screen.getByRole('button', { name: '开始分析' }))

    await waitFor(() =>
      expect(apiMocks.tasks.updateName).toHaveBeenCalledWith('task-draft', '改名后的任务')
    )
    expect(await screen.findByText('风险处理页')).toBeInTheDocument()
    expect(apiMocks.tasks.prepareFiles).toHaveBeenCalledWith('task-draft')
  })

  it('生成任务门禁通过后经 confirm 开始生成并路由到结果页', async () => {
    const user = userEvent.setup()
    const prompt = '请根据材料生成奖学金评定说明'
    apiMocks.tasks.createDraft.mockResolvedValue(createTask({ taskType: 'generate', prompt }))
    apiMocks.tasks.prepareFiles.mockResolvedValue(
      createTask({
        taskType: 'generate',
        status: 'draft',
        targetFile: undefined,
        sourceFiles: sourceFiles.map((file) => ({ ...file, status: 'ready' })),
        prompt
      })
    )
    apiMocks.tasks.confirm.mockResolvedValue(
      createTask({ taskType: 'generate', status: 'completed', prompt })
    )
    renderView()

    await user.click(screen.getByRole('radio', { name: /生成任务/ }))
    await user.type(screen.getByRole('textbox', { name: /任务名称/ }), '测试生成任务')
    await user.type(screen.getByRole('textbox', { name: /任务提示词/ }), prompt)
    await user.click(screen.getByRole('button', { name: '添加来源材料' }))

    // 草稿携带任务类型与提示词建立；生成任务全程不触碰目标表入口。
    expect(apiMocks.tasks.createDraft).toHaveBeenCalledWith({
      taskType: 'generate',
      name: '测试生成任务',
      prompt
    })
    expect(apiMocks.tasks.setTargetFile).not.toHaveBeenCalled()

    // 一键开始：确认 → 准备（动作内）→ confirm 生成 → 路由结果页。
    const generateButton = screen.getByRole('button', { name: '开始生成' })
    expect(generateButton).toBeDisabled()
    await user.click(screen.getByRole('checkbox', { name: /全部 2 份来源材料完整发送/ }))
    expect(generateButton).toBeEnabled()
    await user.click(generateButton)

    expect(await screen.findByText('结果页')).toBeInTheDocument()
    expect(apiMocks.tasks.prepareFiles).toHaveBeenCalledWith('task-draft')
    expect(apiMocks.tasks.confirm).toHaveBeenCalledWith('task-draft')
    expect(apiMocks.tasks.analyze).not.toHaveBeenCalled()
  })

  it('切换类型保留提示词与来源列表，草稿建立后类型锁定不可更改', async () => {
    const user = userEvent.setup()
    renderView()

    await user.type(screen.getByRole('textbox', { name: /任务提示词/ }), '按 2025 年评定标准填写')
    // 填表 → 生成 → 填表：目标表区块随类型显隐，提示词内容不重置。
    await user.click(screen.getByRole('radio', { name: /生成任务/ }))
    expect(screen.getByRole('textbox', { name: /任务提示词/ })).toHaveValue(
      '按 2025 年评定标准填写'
    )
    expect(screen.queryByRole('heading', { name: '目标工作簿' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('radio', { name: /填表任务/ }))
    expect(screen.getByRole('textbox', { name: /任务提示词/ })).toHaveValue(
      '按 2025 年评定标准填写'
    )
    expect(screen.getByRole('heading', { name: '目标工作簿' })).toBeInTheDocument()

    // 建立草稿（选择来源）后类型锁定；来源列表与提示词均保留。
    await user.type(screen.getByRole('textbox', { name: /任务名称/ }), '测试填表任务')
    await user.click(screen.getByRole('button', { name: '添加来源材料' }))
    expect(await screen.findByText('个人简历.docx')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /生成任务/ })).toBeDisabled()
    expect(screen.getByRole('radio', { name: /填表任务/ })).toBeDisabled()
    expect(screen.getByRole('textbox', { name: /任务提示词/ })).toHaveValue(
      '按 2025 年评定标准填写'
    )
  })

  it('草稿建立后修改提示词，在准备文件前随 updatePrompt 落库', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.updatePrompt.mockResolvedValue(
      createTask({
        status: 'draft',
        targetFile: { ...targetFile, status: 'ready' },
        sourceFiles: sourceFiles.map((file) => ({ ...file, status: 'ready' })),
        prompt: '按 2025 年评定标准填写'
      })
    )
    renderView()

    // 建草稿时提示词为空（填表任务选填），随后补填并一键开始。
    await selectCompleteFileSet(user)
    await user.type(screen.getByRole('textbox', { name: /任务提示词/ }), '按 2025 年评定标准填写')
    await user.click(screen.getByRole('checkbox', { name: /全部 2 份来源材料完整发送/ }))
    await user.click(screen.getByRole('button', { name: '开始分析' }))

    await waitFor(() => expect(apiMocks.tasks.updatePrompt).toHaveBeenCalledTimes(1))
    expect(apiMocks.tasks.updatePrompt).toHaveBeenCalledWith('task-draft', '按 2025 年评定标准填写')
    // 提示词先于准备动作落库（同一开始动作内的串行次序）。
    expect(apiMocks.tasks.updatePrompt.mock.invocationCallOrder[0]).toBeLessThan(
      apiMocks.tasks.prepareFiles.mock.invocationCallOrder[0]
    )
    expect(await screen.findByText('风险处理页')).toBeInTheDocument()
  })

  it('修改提示词后直接开始：落库派生新版本，同一动作内重新准备并继续分析', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.updatePrompt.mockResolvedValue(
      createTask({
        status: 'draft',
        targetFile: { ...targetFile, status: 'ready' },
        sourceFiles: sourceFiles.map((file) => ({ ...file, status: 'ready' })),
        prompt: '按最新口径填写'
      })
    )
    renderView()

    await selectCompleteFileSet(user)
    await user.click(screen.getByRole('checkbox', { name: /全部 2 份来源材料完整发送/ }))
    const analyzeButton = screen.getByRole('button', { name: '开始分析' })
    expect(analyzeButton).toBeEnabled()

    // 修改提示词后直接开始：先落库（新版本回 draft），随后动作内重新准备并提交
    // ——不再有"容量失效需手动重新准备"的中止分支。
    await user.type(screen.getByRole('textbox', { name: /任务提示词/ }), '按最新口径填写')
    await user.click(analyzeButton)

    expect(apiMocks.tasks.updatePrompt).toHaveBeenCalledWith('task-draft', '按最新口径填写')
    await waitFor(() => expect(apiMocks.tasks.analyze).toHaveBeenCalledWith('task-draft'))
    expect(await screen.findByText('风险处理页')).toBeInTheDocument()
  })
})

// ===== 重新执行编辑态【阶段 4 步骤 9，PRD §5.15】=====
// 结果页 startRerun 后按共享状态路由进入本页（/tasks/new?taskId=，draft 态）：
// 复用创建页既有编辑能力——来源增删、PromptField 改提示词、重新推进流程；
// 类型锁定（落库后不可更改）；"放弃编辑"返回旧结果（旧版本产物不受影响）。
describe('重新执行编辑态（复用创建页）', () => {
  // startRerun 后的来源文件：文件全部回 pending（startRerun 语义）。
  const rerunSourceFiles: TaskFile[] = sourceFiles.map((file) => ({
    ...file,
    taskId: 'task-rerun',
    status: 'pending'
  }))
  // startRerun 后的任务快照：v1 已完成过一轮（markdown 产物保留），startRerun 回
  // draft、文件全部 pending、提示词保留；analysisVersion 仍为 1（新版本由输入
  // 变化派生——修改提示词时经 updatePrompt 落库为 v2）。
  const rerunEditingTask = createTask({
    taskId: 'task-rerun',
    taskType: 'generate',
    status: 'draft',
    analysisVersion: 1,
    prompt: '请汇总材料生成个人小结',
    targetFile: undefined,
    originalFileName: undefined,
    sourceFiles: rerunSourceFiles,
    artifacts: [
      {
        artifactId: 'task-rerun-markdown-1',
        artifactType: 'markdown',
        version: 1,
        fileName: '生成结果-v1.md',
        createdAt: '2026-09-02T01:00:00.000Z'
      }
    ]
  })

  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.tasks.get.mockResolvedValue(rerunEditingTask)
    apiMocks.tasks.addSourceFiles.mockResolvedValue(
      rerunSourceFiles.map((file) => ({ ...file, status: 'ready' as const }))
    )
    apiMocks.tasks.removeTaskFile.mockResolvedValue(undefined)
    // 修改提示词 → updatePrompt 派生 v2（回 draft、容量失效），旧产物保留在快照中。
    apiMocks.tasks.updatePrompt.mockResolvedValue(
      createTask({
        taskId: 'task-rerun',
        taskType: 'generate',
        status: 'draft',
        analysisVersion: 2,
        prompt: '请改写为面向教师的正式小结',
        targetFile: undefined,
        originalFileName: undefined,
        sourceFiles: rerunSourceFiles,
        artifacts: rerunEditingTask.artifacts
      })
    )
    // 准备文件后回到 draft（文件就绪，v2 快照，旧产物仍随快照读回）。
    apiMocks.tasks.prepareFiles.mockResolvedValue(
      createTask({
        taskId: 'task-rerun',
        taskType: 'generate',
        status: 'draft',
        analysisVersion: 2,
        prompt: '请改写为面向教师的正式小结',
        targetFile: undefined,
        originalFileName: undefined,
        sourceFiles: rerunSourceFiles.map((file) => ({ ...file, status: 'ready' as const })),
        artifacts: rerunEditingTask.artifacts
      })
    )
    apiMocks.tasks.confirm.mockResolvedValue(
      createTask({
        taskId: 'task-rerun',
        taskType: 'generate',
        status: 'completed',
        analysisVersion: 2,
        prompt: '请改写为面向教师的正式小结',
        artifacts: rerunEditingTask.artifacts
      })
    )
    apiMocks.library.list.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: DEFAULT_PAGE_SIZE
    })
  })

  afterEach(() => cleanup())

  it('进入编辑态：文件与提示词回显，类型锁定，放弃编辑返回旧结果', async () => {
    const user = userEvent.setup()
    renderView('/tasks/new?taskId=task-rerun')

    // 编辑态标题与来源文件、提示词均随快照恢复。
    expect(await screen.findByText('重新执行任务')).toBeInTheDocument()
    expect(screen.getByText('个人简历.docx')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: /任务提示词/ })).toHaveValue(
      '请汇总材料生成个人小结'
    )
    // 类型锁定：startRerun 不改变 taskType，落库后 radio 整组禁用（契约约束）。
    expect(screen.getByRole('radio', { name: /填表任务/ })).toBeDisabled()
    expect(screen.getByRole('radio', { name: /生成任务/ })).toBeDisabled()
    expect(screen.getByRole('radio', { name: /生成任务/ })).toBeChecked()

    // 放弃编辑：返回旧结果页（旧版本产物不受影响），不触发任何任务状态变更。
    await user.click(screen.getByRole('button', { name: '放弃编辑' }))
    expect(await screen.findByText('结果页')).toBeInTheDocument()
    expect(apiMocks.tasks.updatePrompt).not.toHaveBeenCalled()
    expect(apiMocks.tasks.confirm).not.toHaveBeenCalled()
  })

  it('修改提示词后保存并重新执行：updatePrompt 派生新版本并完整重跑', async () => {
    const user = userEvent.setup()
    renderView('/tasks/new?taskId=task-rerun')

    // 等快照恢复完成（提示词回显是 resume 落定信号，期间按钮因 task 为空而禁用），
    // 再清空重输提示词模拟编辑过程。
    const promptField = await screen.findByDisplayValue('请汇总材料生成个人小结')
    await user.clear(promptField)
    await user.type(promptField, '请改写为面向教师的正式小结')

    // 一键"保存并重新执行"：新提示词先经 updatePrompt 落库（服务层语义 = 实际
    // 变化即 analysisVersion +1 并回 draft），同一动作内重新准备并 confirm。
    await user.click(screen.getByRole('checkbox', { name: /全部 2 份来源材料完整发送/ }))
    const rerunButton = screen.getByRole('button', { name: '保存并重新执行' })
    expect(rerunButton).toBeEnabled()
    await user.click(rerunButton)

    await waitFor(() => expect(apiMocks.tasks.updatePrompt).toHaveBeenCalledTimes(1))
    expect(apiMocks.tasks.updatePrompt).toHaveBeenCalledWith(
      'task-rerun',
      '请改写为面向教师的正式小结'
    )
    // 落库必须先于准备动作：保证新版本先派生，再进入推进流程。
    expect(apiMocks.tasks.updatePrompt.mock.invocationCallOrder[0]).toBeLessThan(
      apiMocks.tasks.prepareFiles.mock.invocationCallOrder[0]
    )
    // 生成任务完整重跑走 confirm；完成后按共享状态路由回到结果页。
    expect(apiMocks.tasks.confirm).toHaveBeenCalledWith('task-rerun')
    expect(apiMocks.tasks.analyze).not.toHaveBeenCalled()
    expect(await screen.findByText('结果页')).toBeInTheDocument()
  })

  it('普通草稿恢复（无历史产物）不进入重执行编辑态：返回动作仍是任务列表', async () => {
    apiMocks.tasks.get.mockResolvedValue(createTask())
    renderView('/tasks/new?taskId=task-draft')

    // 等 resume 请求落定后再断言，避免用默认渲染形态冒充恢复后的终态。
    await waitFor(() => expect(apiMocks.tasks.get).toHaveBeenCalledWith('task-draft'))
    expect(await screen.findByText('新建填表任务')).toBeInTheDocument()
    expect(screen.queryByText('重新执行任务')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '返回任务列表' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '放弃编辑' })).not.toBeInTheDocument()
  })
})

// ===== 资料库回链与删除韧性【阶段 4 步骤 10，PRD §5.15 / §13】=====
// 来源行三态经 resume 快照注入（libraryOrigin 与 FILE_MISSING 均由 Main 组装态
// tasks.get 计算）：正常回链 / 已删提示条 / 副本缺失错误行；创建页与重执行编辑态
// 共用同一列表（resume 形态），此处覆盖即同时覆盖两处入口。
describe('资料库回链与删除韧性（来源行三态）', () => {
  // 三态来源文件：正常回链（条目存在）、已删提示（条目删除、副本不受影响）、
  // 副本缺失（failed + FILE_MISSING 文件级错误）。
  const resilientSourceFiles: TaskFile[] = [
    {
      id: 'task-resume-source-linked',
      taskId: 'task-resume',
      role: 'source',
      sourceId: 'source-linked',
      libraryOrigin: { entryId: 'library-entry-live', entryName: '本科成绩单', deleted: false },
      fileName: '本科成绩单.pdf',
      extension: '.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 348_160,
      contentHash: 'sha256-demo-linked',
      status: 'ready',
      estimatedInputUnits: 3_200
    },
    {
      id: 'task-resume-source-deleted',
      taskId: 'task-resume',
      role: 'source',
      sourceId: 'source-deleted',
      libraryOrigin: { entryId: 'library-entry-gone', entryName: '获奖证书', deleted: true },
      fileName: '获奖证书.jpg',
      extension: '.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 1_204_736,
      contentHash: 'sha256-demo-deleted',
      status: 'ready',
      estimatedInputUnits: 1_800
    },
    {
      id: 'task-resume-source-missing',
      taskId: 'task-resume',
      role: 'source',
      sourceId: 'source-missing',
      libraryOrigin: { entryId: 'library-entry-missing', entryName: '实习证明', deleted: false },
      fileName: '实习证明.docx',
      extension: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 24_576,
      contentHash: 'sha256-demo-missing',
      status: 'failed',
      error: {
        code: 'FILE_MISSING',
        message: '任务文件副本缺失，请移除后重新选择文件',
        retryable: false
      }
    }
  ]

  const resilientTask = createTask({
    taskId: 'task-resume',
    status: 'draft',
    sourceFiles: resilientSourceFiles
  })

  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.tasks.get.mockResolvedValue(resilientTask)
    apiMocks.tasks.removeTaskFile.mockResolvedValue(undefined)
    apiMocks.library.list.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: DEFAULT_PAGE_SIZE
    })
  })

  afterEach(() => cleanup())

  it('正常回链：徽标展示条目名，点击经应用内导航进入条目详情页', async () => {
    const user = userEvent.setup()
    renderView('/tasks/new?taskId=task-resume')

    // resume 快照回填后三行齐备；回链徽标以条目名为可访问名的一部分。
    const badge = await screen.findByRole('button', {
      name: '来自资料库 本科成绩单，查看条目详情'
    })
    expect(badge).toBeInTheDocument()

    await user.click(badge)
    // 应用内导航落地 /library/:entryId（不新开系统窗口）。
    expect(await screen.findByText('资料条目详情页')).toBeInTheDocument()
  })

  it('条目已删：行内提示条逐字对齐 §13 文案，不出现跳转元素且不阻塞移除', async () => {
    const user = userEvent.setup()
    renderView('/tasks/new?taskId=task-resume')

    await screen.findByText('本科成绩单.pdf')
    expect(
      screen.getByText('该文件的原资料库条目已删除，任务中的副本不受影响。')
    ).toBeInTheDocument()
    // 已删态无跳转：该行不渲染回链徽标（其余行的徽标仍在，用条目名区分）。
    expect(screen.queryByRole('button', { name: /来自资料库 获奖证书/ })).not.toBeInTheDocument()
    // 副本语义：已删行的移除能力照常可用（不阻塞任何操作）。
    await user.click(screen.getByRole('button', { name: '移除来源材料 获奖证书.jpg' }))
    await waitFor(() =>
      expect(apiMocks.tasks.removeTaskFile).toHaveBeenCalledWith(
        'task-resume',
        'task-resume-source-deleted'
      )
    )
  })

  it('副本缺失：错误行渲染错误信息与引导文案，页面不崩溃且可移除重选', async () => {
    const user = userEvent.setup()
    renderView('/tasks/new?taskId=task-resume')

    await screen.findByText('本科成绩单.pdf')
    // FILE_MISSING 错误态：错误信息 + "请移除后重新选择文件"引导，行内就地呈现。
    expect(screen.getByRole('alert')).toHaveTextContent('任务文件副本缺失，请移除后重新选择文件')
    expect(screen.getByText('请移除后重新选择文件。')).toBeInTheDocument()
    // 页面正常可用：右栏 Provider 面板与移除按钮照常渲染，无白屏路径。
    expect(screen.getByRole('heading', { name: 'Provider' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '移除来源材料 实习证明.docx' }))
    await waitFor(() =>
      expect(apiMocks.tasks.removeTaskFile).toHaveBeenCalledWith(
        'task-resume',
        'task-resume-source-missing'
      )
    )
  })
})

// ===== 来源材料文件数上限说明与页头容量文案退役【步骤 6，2026-09】=====
// 上限说明动态取 provider.capabilities.maxFilesPerRequest：能力存在渲染确切
// 数字，缺失兜底中性口径；页头"容量不通过"的失实门禁承诺已退役，不再出现。
describe('来源材料文件数上限说明与容量文案退役', () => {
  // Mock Provider 描述符（脱敏形态，对齐 providerDescriptorSchema 契约）：
  // 能力声明 maxFilesPerRequest = 8，视图只消费这一个能力位，其余给合法值。
  const providerWithFileLimit: ProviderDescriptor = {
    providerId: 'mock',
    displayName: 'Mock Provider',
    adapterVersion: '1.0.0',
    modelId: 'easyfill-direct-mock-v1',
    capabilities: {
      structuredOutput: true,
      textInput: true,
      imageInput: true,
      maxFilesPerRequest: 8,
      authModes: ['api_key']
    },
    health: 'healthy',
    authStatus: 'valid'
  }

  beforeEach(() => {
    vi.clearAllMocks()
    // 共享桩复位：本组默认无 Provider（兜底分支），单用例内再覆写为带能力描述符。
    appShellStub.provider = null
    apiMocks.tasks.createDraft.mockResolvedValue(createTask())
    apiMocks.tasks.get.mockResolvedValue(createTask())
    apiMocks.library.list.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: DEFAULT_PAGE_SIZE
    })
  })

  afterEach(() => {
    appShellStub.provider = null
    cleanup()
  })

  it('能力存在时说明渲染确切数字：maxFilesPerRequest=8 → 最多 8 个文件', () => {
    appShellStub.provider = providerWithFileLimit
    renderView()

    // 数字来自当前 Provider 能力值，且与既有格式说明合为一条自然文案。
    expect(
      screen.getByText(
        /整批上传（目标表 \+ 来源材料合计）最多 8 个文件，超出将被当前 Provider 拒绝/
      )
    ).toBeInTheDocument()
    expect(
      screen.getByText(/支持 PDF、Word、Excel、TXT、Markdown 与图片，可一次选择多份/)
    ).toBeInTheDocument()
  })

  it('能力缺失时兜底中性口径，不渲染任何具体数字', () => {
    renderView()

    expect(screen.getByText(/文件数量上限以当前 Provider 为准/)).toBeInTheDocument()
    expect(screen.queryByText(/最多 \d+ 个文件/)).not.toBeInTheDocument()
  })

  it('页头退役"容量不通过"失实口径：填表与生成分支均为整批发送事实口径', async () => {
    const user = userEvent.setup()
    renderView()

    // 填表分支：失实门禁承诺不再出现，页头改为如实说明点击开始后的发送行为。
    expect(screen.queryByText(/容量不通过/)).not.toBeInTheDocument()
    expect(
      screen.getByText(/点击开始后目标表与全部来源材料将整批发送给当前 Provider/)
    ).toBeInTheDocument()

    // 生成分支同理对齐其语义（无目标表），旧容量文案同样不再出现。
    await user.click(screen.getByRole('radio', { name: /生成任务/ }))
    expect(screen.queryByText(/容量不通过/)).not.toBeInTheDocument()
    expect(screen.getByText(/点击开始后全部来源材料将整批发送给当前 Provider/)).toBeInTheDocument()
  })
})
