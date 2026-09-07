// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PAGE_SIZE } from '@shared/contracts/pagination'
import {
  taskStatusesForFilter,
  type FillTaskState,
  type TaskFilter,
  type TaskStatus
} from '@shared/contracts/task'
import { StyleProvider } from '../../app/providers/StyleProvider'

const apiMocks = vi.hoisted(() => ({
  list: vi.fn(),
  cancel: vi.fn(),
  retry: vi.fn(),
  getCleanupSummary: vi.fn(),
  delete: vi.fn(),
  settingsGet: vi.fn()
}))

vi.mock('../../services/easyfill-api', () => ({
  easyfillApi: {
    tasks: apiMocks,
    settings: { get: apiMocks.settingsGet }
  }
}))

// 稳定引用的错误处理桩：每次渲染生成新函数会让列表 effect 因依赖变化陷入重复拉取。
vi.mock('../../app/providers/session-context', () => {
  const handleApiError = (error: unknown): unknown => error
  return {
    useSession: () => ({ handleApiError })
  }
})

vi.mock('../../app/app-shell-context', () => ({
  useAppShellContext: () => ({ aiTaskAvailable: true })
}))

import { TaskListView } from './index'

const statusLabels: ReadonlyArray<[TaskStatus, string]> = [
  ['draft', '草稿'],
  ['preparing_files', '正在准备文件'],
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
    taskType: 'form_fill',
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

/**
 * 模拟 Main 的服务端列表：按共享的 taskStatusesForFilter 计算筛选子集，
 * 再按 page/pageSize 取当前页。页面测试只验证“请求参数 → 渲染结果”，
 * 筛选映射本身的正确性由 Main 仓储与服务测试覆盖（此处直接复用共享常量）。
 */
function mockTaskServer(getTasks: () => FillTaskState[]): void {
  apiMocks.list.mockImplementation(
    async (query?: { filter?: TaskFilter; page?: number; pageSize?: number }) => {
      const filter = query?.filter ?? 'all'
      const statuses = taskStatusesForFilter(filter)
      const filtered = statuses
        ? getTasks().filter((task) => statuses.includes(task.status))
        : [...getTasks()]
      const page = query?.page ?? 1
      const pageSize = query?.pageSize ?? DEFAULT_PAGE_SIZE
      const items: FillTaskState[] = []
      for (
        let index = (page - 1) * pageSize;
        index < page * pageSize && index < filtered.length;
        index += 1
      ) {
        items.push(filtered[index])
      }
      return { items, total: filtered.length, page, pageSize }
    }
  )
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
    mockTaskServer(() => statusLabels.map(([status]) => createTask(status)))
    renderTaskList()

    await screen.findByRole('article', { name: 'draft 任务任务' })
    for (const [status, label] of statusLabels) {
      const row = screen.getByRole('article', { name: `${status} 任务任务` })
      const badge = within(row).getByText(label)
      expect(badge.querySelector('svg')).toBeInTheDocument()
    }
  })

  it('以网格卡片列表呈现任务，卡内微标签替代共享表头', async () => {
    mockTaskServer(() => [createTask('completed'), createTask('draft')])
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
    mockTaskServer(() => [activeTask, failedTask])
    apiMocks.cancel.mockResolvedValue({ ...activeTask, status: 'cancelled' })
    apiMocks.retry.mockResolvedValue({
      ...failedTask,
      status: 'preparing_files',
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
    mockTaskServer(() => [createTask('draft', 'task draft')])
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

const paginationTasks: FillTaskState[] = paginationStatuses.map((status, index) =>
  createTask(status, `task-page-${index}`)
)

describe('任务列表服务端分页', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
  })

  it('初始请求携带默认筛选与分页参数（filter=all、第 1 页、每页 20 条）', async () => {
    mockTaskServer(() => paginationTasks)
    renderTaskList()

    expect(await screen.findAllByRole('article')).toHaveLength(8)
    // 列表页请求与统计区计数请求都应携带分页契约的显式参数。
    expect(apiMocks.list).toHaveBeenCalledWith({ filter: 'all', page: 1, pageSize: 20 })
    expect(apiMocks.list).toHaveBeenCalledWith({ filter: 'completed', page: 1, pageSize: 5 })
  })

  it('pageSize 切到 5 时 8 条任务分 2 页，首页 5 行且首屏按钮禁用正确', async () => {
    const user = userEvent.setup()
    mockTaskServer(() => paginationTasks)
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
    // 每页条数变化后按新参数重新请求第 1 页。
    expect(apiMocks.list).toHaveBeenCalledWith({ filter: 'all', page: 1, pageSize: 5 })
  })

  it('翻到第 2 页后仅 3 行且末页按钮禁用，pageSize 切回 10 重置第 1 页', async () => {
    const user = userEvent.setup()
    mockTaskServer(() => paginationTasks)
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
    // 翻页请求携带目标页码。
    expect(apiMocks.list).toHaveBeenCalledWith({ filter: 'all', page: 2, pageSize: 5 })

    // 每页条数变化重置回第 1 页：8 条并入同一页。
    await user.selectOptions(screen.getByRole('combobox', { name: '每页显示条数' }), '10')
    expect(screen.getAllByRole('article')).toHaveLength(8)
    expect(screen.getByText('第 1 / 1 页 · 共 8 条')).toBeInTheDocument()
  })

  it('状态筛选变化后回到第 1 页并只显示筛选结果', async () => {
    const user = userEvent.setup()
    mockTaskServer(() => paginationTasks)
    renderTaskList()
    await screen.findAllByRole('article')

    // 先翻到第 2 页，再切换状态筛选：页码重置第 1 页，列表只剩 2 条已完成任务。
    await user.selectOptions(screen.getByRole('combobox', { name: '每页显示条数' }), '5')
    await user.click(screen.getByRole('button', { name: '下一页' }))
    expect(screen.getByText('第 2 / 2 页 · 共 8 条')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '已完成' }))
    expect(screen.getAllByRole('article')).toHaveLength(2)
    expect(screen.getByText('第 1 / 1 页 · 共 2 条')).toBeInTheDocument()
    // 工具栏“当前 N 个”计数基于服务端筛选总数而非当前页切片。
    expect(screen.getByText('当前 2 个')).toBeInTheDocument()
    // 筛选变化后的请求：筛选值 + 重置后的第 1 页。
    expect(apiMocks.list).toHaveBeenCalledWith({ filter: 'completed', page: 1, pageSize: 5 })
  })

  it('末页越界时按服务端 total 钳制回退到最后一个合法页', async () => {
    const user = userEvent.setup()
    // 夹具：8 条任务，第 2 页含一条可取消的 analyzing 任务（触发数据变更重拉）。
    const shrinkTasks: FillTaskState[] = [
      createTask('draft', 'shrink-0'),
      createTask('preparing_files', 'shrink-1'),
      createTask('analyzing', 'shrink-2'),
      createTask('awaiting_confirmation', 'shrink-3'),
      createTask('filling', 'shrink-4'),
      createTask('validating', 'shrink-5'),
      createTask('analyzing', 'shrink-6'),
      createTask('completed', 'shrink-7')
    ]
    // 可变服务端数据：先返回 8 条（2 页），取消动作后模拟他处删除收缩为 5 条。
    let serverTasks = [...shrinkTasks]
    mockTaskServer(() => serverTasks)
    apiMocks.cancel.mockResolvedValue(createTask('cancelled', 'shrink-6'))
    renderTaskList()

    await screen.findAllByRole('article')
    await user.selectOptions(screen.getByRole('combobox', { name: '每页显示条数' }), '5')
    await user.click(screen.getByRole('button', { name: '下一页' }))
    expect(screen.getByText('第 2 / 2 页 · 共 8 条')).toBeInTheDocument()

    // 服务端数据收缩为 5 条：取消触发的重拉在第 2 页得到空页 + total=5，
    // 页面应按服务端 total 钳制回第 1 页并重新请求合法页码。
    serverTasks = shrinkTasks.filter((_task, index) => index < 5)
    await user.click(
      within(screen.getByRole('article', { name: 'analyzing 任务任务' })).getByRole('button', {
        name: '取消'
      })
    )

    expect(await screen.findByText('第 1 / 1 页 · 共 5 条')).toBeInTheDocument()
    expect(screen.getAllByRole('article')).toHaveLength(5)
    // 钳制后的回退请求：第 1 页 + 当前每页条数。
    expect(apiMocks.list).toHaveBeenCalledWith({ filter: 'all', page: 1, pageSize: 5 })
  })
})

// ===== 删除确认清理范围【阶段 8 步骤 7】 =====
// 三态（real 有行 / real 降级 null / mock 说明）经页面全链路验证：
// 卡片删除入口 → getCleanupSummary + settings 并发拉取 → 对话框呈现 → 取消/确认。
describe('删除确认清理范围', () => {
  beforeAll(() => {
    // jsdom 未实现原生 dialog 的模态 API，测试用 open 属性模拟打开与关闭
    //（与 library-entry 等既有 Dialog 用例同一桩口径）。
    HTMLDialogElement.prototype.showModal = function showModal(): void {
      this.setAttribute('open', '')
    }
    HTMLDialogElement.prototype.close = function close(): void {
      this.removeAttribute('open')
    }
  })

  beforeEach(() => {
    vi.clearAllMocks()
    // 页面加载即并发读取连接模式（打开对话框前置信息），默认回 mock 口径。
    apiMocks.settingsGet.mockResolvedValue({ backendConnection: 'mock' })
  })

  afterEach(() => {
    cleanup()
  })

  /** 渲染单任务列表并进入删除确认对话框（返回对话框容器辅助断言）。 */
  async function openDeleteDialog(): Promise<HTMLElement> {
    const user = userEvent.setup()
    mockTaskServer(() => [createTask('completed', 'task-del')])
    apiMocks.getCleanupSummary.mockResolvedValue({
      localFileCount: 3,
      localArtifactCount: 2,
      remoteFiles: null
    })
    renderTaskList()
    const card = await screen.findByRole('article', { name: 'completed 任务任务' })
    await user.click(within(card).getByRole('button', { name: '删除' }))
    return await screen.findByRole('dialog', { name: '删除任务' })
  }

  it('打开确认即按 taskId 拉取清理摘要，real 有行时列出文件名与四态清理状态', async () => {
    const user = userEvent.setup()
    mockTaskServer(() => [createTask('completed', 'task-del')])
    apiMocks.settingsGet.mockResolvedValue({ backendConnection: 'real' })
    apiMocks.getCleanupSummary.mockResolvedValue({
      localFileCount: 3,
      localArtifactCount: 2,
      remoteFiles: [
        {
          fileName: '目标表.xlsx',
          isTarget: true,
          cleanupStatus: 'deleted',
          expiresAt: '2026-09-08T10:00:00+08:00'
        },
        {
          fileName: '来源.txt',
          isTarget: false,
          cleanupStatus: 'pending',
          expiresAt: '2026-09-08T10:00:00+08:00'
        },
        {
          fileName: '过期清理文件.txt',
          isTarget: false,
          cleanupStatus: 'expired',
          expiresAt: '2026-09-08T10:00:00+08:00'
        },
        {
          fileName: '失败清理文件.txt',
          isTarget: false,
          cleanupStatus: 'failed',
          expiresAt: '2026-09-08T10:00:00+08:00'
        }
      ]
    })
    renderTaskList()

    const card = await screen.findByRole('article', { name: 'completed 任务任务' })
    await user.click(within(card).getByRole('button', { name: '删除' }))
    const dialog = await screen.findByRole('dialog', { name: '删除任务' })

    // 摘要按卡片任务 ID 取数（本地计数与远端状态同源一次取齐）。
    expect(apiMocks.getCleanupSummary).toHaveBeenCalledWith('task-del')
    // 本地计数如实展示。
    expect(within(dialog).getByText('本地副本 3 个文件，产物 2 个。')).toBeInTheDocument()
    // 各文件名 + 四态徽标（已清理 / 待清理 / 已过期清理 / 清理失败）齐备。
    for (const fileName of ['目标表.xlsx', '来源.txt', '过期清理文件.txt', '失败清理文件.txt']) {
      expect(within(dialog).getByText(fileName)).toBeInTheDocument()
    }
    expect(within(dialog).getByText('已清理')).toBeInTheDocument()
    expect(within(dialog).getByText('待清理')).toBeInTheDocument()
    expect(within(dialog).getByText('已过期清理')).toBeInTheDocument()
    expect(within(dialog).getByText('清理失败')).toBeInTheDocument()
  })

  it('real 模式远端不可达（remoteFiles=null）显示降级说明，不伪造清理状态', async () => {
    apiMocks.settingsGet.mockResolvedValue({ backendConnection: 'real' })
    const dialog = await openDeleteDialog()

    expect(within(dialog).getByText('本地副本 3 个文件，产物 2 个。')).toBeInTheDocument()
    expect(within(dialog).getByText('无法获取服务端清理状态。')).toBeInTheDocument()
    expect(within(dialog).queryByText('Mock 模式不产生服务端临时文件。')).not.toBeInTheDocument()
  })

  it('mock 模式（remoteFiles=null）显示固定说明，不出现降级文案', async () => {
    const dialog = await openDeleteDialog()

    expect(within(dialog).getByText('Mock 模式不产生服务端临时文件。')).toBeInTheDocument()
    expect(within(dialog).queryByText('无法获取服务端清理状态。')).not.toBeInTheDocument()
  })

  it('取消关闭对话框且不触发删除；再次确认时 deleteTask 语义零变更（固定 taskId 一次调用）并重拉列表', async () => {
    const user = userEvent.setup()
    const dialog = await openDeleteDialog()

    // 取消：对话框关闭、零删除调用。
    await user.click(within(dialog).getByRole('button', { name: '取消' }))
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '删除任务' })).not.toBeInTheDocument()
    })
    expect(apiMocks.delete).not.toHaveBeenCalled()
    // 取消不产生重拉（列表请求计数不变）。
    const listCallsAfterCancel = apiMocks.list.mock.calls.length

    // 重新打开并确认：delete 收到固定 taskId，成功后关闭对话框并整体重拉。
    const card = screen.getByRole('article', { name: 'completed 任务任务' })
    await user.click(within(card).getByRole('button', { name: '删除' }))
    const reopened = await screen.findByRole('dialog', { name: '删除任务' })
    apiMocks.delete.mockResolvedValue(undefined)
    await user.click(within(reopened).getByRole('button', { name: '确认删除' }))

    await waitFor(() => {
      expect(apiMocks.delete).toHaveBeenCalledTimes(1)
    })
    expect(apiMocks.delete).toHaveBeenCalledWith('task-del')
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '删除任务' })).not.toBeInTheDocument()
    })
    expect(apiMocks.list.mock.calls.length).toBeGreaterThan(listCallsAfterCancel)
  })
})
