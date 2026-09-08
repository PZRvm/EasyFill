import { useEffect, useRef, useState } from 'react'
import { Plus } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import styled from 'styled-components'
import { DEFAULT_PAGE_SIZE, type PageSize } from '@shared/contracts/pagination'
import type { BackendConnection } from '@shared/contracts/settings'
import type { CleanupSummary, FillTaskState, TaskFilter, TaskStatus } from '@shared/contracts/task'
import type { EasyFillError } from '@shared/errors'
import { getTaskRoute } from '@shared/task-route'
import { useAppShellContext } from '../../app/app-shell-context'
import { useSession } from '../../app/providers/session-context'
import { Button } from '../../components/Button/Button'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { Pagination } from '../../components/Pagination/Pagination'
import { easyfillApi } from '../../services/easyfill-api'
import { DeleteTaskDialog } from './components/DeleteTaskDialog'
import { TaskSummary } from './components/TaskSummary'
import { TaskList } from './components/TaskList'

// 仅可取消状态集合留在页面：这是卡片动作门禁（与 Main 状态机一致），不是筛选语义。
// 筛选语义（进行中/待处理等）自步骤 8 起完全由 Main 按 taskStatusesForFilter 执行。
const cancellableStatuses = new Set<TaskStatus>(['preparing_files', 'analyzing'])

type TaskActionKind = 'cancel' | 'retry'

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};

  .task-list__header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.xl};
  }

  .task-list__title,
  .task-list__description {
    margin: 0;
  }

  .task-list__title {
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .task-list__description {
    max-width: 70ch;
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }
`

// 任务列表页面统一调用状态路由、取消与重试 API，避免展示组件自行解释 Main 状态机。
export function TaskListView(): React.JSX.Element {
  const navigate = useNavigate()
  const { handleApiError } = useSession()
  const { aiTaskAvailable } = useAppShellContext()
  // 服务端分页状态：tasks 只是当前页切片，total 是筛选后总数（均来自 Main，
  // 页面不再持有全量快照，也不做任何本地过滤或切片——双轨退役）。
  const [tasks, setTasks] = useState<FillTaskState[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<TaskActionKind | null>(null)
  const [error, setError] = useState<EasyFillError | null>(null)
  // 筛选与分页为会话内状态：默认全部任务、第 1 页、每页 20 条（分页契约默认值）。
  const [filter, setFilter] = useState<TaskFilter>('all')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<PageSize>(DEFAULT_PAGE_SIZE)
  // 数据变更（取消任务、错误重试）后的重拉信号：自增一次即同时刷新列表页与统计区。
  const [reloadToken, setReloadToken] = useState(0)
  // 统计区四项计数各自取服务端 total（页面不再持有全量列表，无法本地分类统计）。
  const [summary, setSummary] = useState({ total: 0, active: 0, pending: 0, completed: 0 })
  // 请求序号：快速连续切换筛选/页码时丢弃过期响应，只应用最新一次请求的结果。
  const requestSeq = useRef(0)
  const summarySeq = useRef(0)
  // ===== 删除确认状态【阶段 8 步骤 7】 =====
  // deleteRequest 非空即弹出确认对话框；每次打开都生成新对象驱动下方 effect 重新
  // 拉取（同一任务取消后再删也能取到最新清理范围）。
  const [deleteRequest, setDeleteRequest] = useState<{ task: FillTaskState } | null>(null)
  const [deleteSummary, setDeleteSummary] = useState<CleanupSummary | null>(null)
  // 摘要读取失败标记：本地计数也不可得时对话框如实标注降级，不伪造清理状态。
  const [deleteSummaryFailed, setDeleteSummaryFailed] = useState(false)
  const [deleting, setDeleting] = useState(false)
  // 连接模式：remoteFiles=null 时区分「Mock 说明」与「real 不可达降级」。
  const [backendConnection, setBackendConnection] = useState<BackendConnection>('mock')

  /**
   * 打开删除确认时拉取清理范围【阶段 8 步骤 7】：本地计数 + 服务端临时文件状态
   * 经 getCleanupSummary 一次取齐；连接模式经 settings 并发读取（信息项，读取
   * 失败静默保持 mock 口径——与审核页预告条同一安全默认）。目标切换或关闭时
   * cleanup 置 active=false 丢弃过期响应；setState 只出现在异步回调里。
   */
  useEffect(() => {
    const target = deleteRequest?.task
    if (!target) return
    let active = true
    void easyfillApi.tasks
      .getCleanupSummary(target.taskId)
      .then((summary) => {
        if (!active) return
        setDeleteSummary(summary)
      })
      .catch(() => {
        // 摘要是展示信息：失败不阻断删除入口，对话框按降级说明如实呈现。
        if (!active) return
        setDeleteSummaryFailed(true)
      })
    void easyfillApi.settings
      .get()
      .then((settings) => {
        if (!active) return
        setBackendConnection(settings.backendConnection)
      })
      .catch(() => {
        // 连接模式读取失败保持默认 mock 口径（不宣称 real 语义）。
      })
    return () => {
      active = false
    }
  }, [deleteRequest])

  /**
   * 列表拉取（内联在 effect 中，setState 只出现在异步回调里——React 编译器规则
   * 禁止在 effect 体内同步调用 setState）：筛选 / 页码 / 每页条数 / 重拉信号任一
   * 变化即重新请求当前页。首次加载由初始 loading=true 驱动骨架屏，后续翻页与筛选
   * 沿用旧数据直至新页返回，不做中途骨架屏闪烁。
   */
  useEffect(() => {
    // 序号丢弃过期响应 + active 拦截卸载后 setState（与 use-task-draft 的双保护一致）。
    let active = true
    const seq = requestSeq.current + 1
    requestSeq.current = seq
    void easyfillApi.tasks
      .list({ filter, page, pageSize })
      .then((result) => {
        if (!active || seq !== requestSeq.current) return
        setTasks(result.items)
        setTotal(result.total)
        setError(null)
        // 末页越界钳制（如取消任务使其离开当前筛选、他处删除）：当前页被取空但
        // 筛选结果仍有数据时，按服务端 total 回退到最后一个合法页（触发一次重拉）；
        // 重拉期间回到加载态，避免空页误闪“当前筛选没有任务”。
        const lastPage = Math.max(1, Math.ceil(result.total / pageSize))
        if (result.items.length === 0 && lastPage !== page) {
          setLoading(true)
          setPage(lastPage)
          return
        }
        setLoading(false)
      })
      .catch((caughtError: unknown) => {
        if (!active || seq !== requestSeq.current) return
        setError(handleApiError(caughtError))
        setLoading(false)
      })
    return () => {
      active = false
    }
  }, [filter, handleApiError, page, pageSize, reloadToken])

  // 统计区计数：并行取四个筛选值的服务端 total（每页条数取契约最小值 5，
  // 只消费 total，本地 SQLite 计数代价极低）；失败静默，不打断列表本身。
  useEffect(() => {
    let active = true
    const seq = summarySeq.current + 1
    summarySeq.current = seq
    const countQuery = { page: 1, pageSize: 5 } as const
    void Promise.all([
      easyfillApi.tasks.list({ ...countQuery, filter: 'all' }),
      easyfillApi.tasks.list({ ...countQuery, filter: 'active' }),
      easyfillApi.tasks.list({ ...countQuery, filter: 'pending' }),
      easyfillApi.tasks.list({ ...countQuery, filter: 'completed' })
    ])
      .then(([all, activeFilter, pending, completed]) => {
        if (!active || seq !== summarySeq.current) return
        setSummary({
          total: all.total,
          active: activeFilter.total,
          pending: pending.total,
          completed: completed.total
        })
      })
      .catch(() => {
        // 统计条是辅助信息：拉取失败保持上一次计数，不弹错误面板。
      })
    return () => {
      active = false
    }
  }, [reloadToken])

  // 筛选或每页条数变化都重置回第 1 页，避免停留在语义已变的页码上。
  function handleFilterChange(nextFilter: TaskFilter): void {
    setFilter(nextFilter)
    setPage(1)
  }

  // 数据变更后的统一重拉：错误面板重试与取消任务都走这里（列表页 + 统计区）。
  function refresh(): void {
    setReloadToken((token) => token + 1)
  }

  function handlePageSizeChange(nextPageSize: number): void {
    // 页大小选项来自 Pagination 的闭集下拉（5/10/20），与分页契约一致。
    setPageSize(nextPageSize as PageSize)
    setPage(1)
  }

  function openTask(task: FillTaskState): void {
    navigate(getTaskRoute(task.taskId, task.status))
  }

  async function retryTask(task: FillTaskState): Promise<void> {
    if (!['failed', 'cancelled'].includes(task.status) || task.error?.retryable === false) {
      return
    }

    setBusyTaskId(task.taskId)
    setBusyAction('retry')
    setError(null)
    try {
      const nextTask = await easyfillApi.tasks.retry(task.taskId)
      navigate(getTaskRoute(nextTask.taskId, nextTask.status))
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setBusyTaskId(null)
      setBusyAction(null)
    }
  }

  async function cancelTask(task: FillTaskState): Promise<void> {
    if (!cancellableStatuses.has(task.status)) return

    setBusyTaskId(task.taskId)
    setBusyAction('cancel')
    setError(null)
    try {
      await easyfillApi.tasks.cancel(task.taskId)
      // 取消会改变任务状态分布（当前筛选可能不再包含它）：整体重拉当前页与统计，
      // 让列表与统计条始终反映服务端真相，而不是本地改写单条数据。
      refresh()
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setBusyTaskId(null)
      setBusyAction(null)
    }
  }

  // 打开删除确认：重置上一次的摘要展示（新对象驱动 effect 重新拉取清理范围）。
  function openDeleteConfirm(task: FillTaskState): void {
    setDeleteSummary(null)
    setDeleteSummaryFailed(false)
    setDeleteRequest({ task })
  }

  function closeDeleteConfirm(): void {
    setDeleteRequest(null)
    setDeleteSummary(null)
    setDeleteSummaryFailed(false)
  }

  /**
   * 确认删除【阶段 8 步骤 7】：删除动作本身零变更（阶段 2 的 tasks.delete 链路，
   * 本地副本与产物随任务目录物理清理）；成功后关闭对话框并整体重拉列表与统计。
   */
  async function confirmDelete(): Promise<void> {
    const task = deleteRequest?.task
    if (!task || deleting) return
    setDeleting(true)
    setError(null)
    try {
      await easyfillApi.tasks.delete(task.taskId)
      closeDeleteConfirm()
      refresh()
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setDeleting(false)
    }
  }

  return (
    <Wrapper>
      <header className="task-list__header">
        <div>
          <h1 className="task-list__title">填表任务</h1>
          <p className="task-list__description">
            每个任务只使用本次选择的目标表和完整来源材料，按当前状态继续处理。
          </p>
        </div>
        <Button
          variant="primary"
          disabled={!aiTaskAvailable}
          title={aiTaskAvailable ? undefined : '当前任务服务未准备好，暂时无法创建任务'}
          leadingIcon={<Plus size={17} strokeWidth={2} aria-hidden="true" />}
          onClick={() => navigate('/tasks/new')}
        >
          新建填表任务
        </Button>
      </header>

      <TaskSummary {...summary} />
      {error ? <ErrorPanel error={error} onRetry={refresh} /> : null}
      <TaskList
        tasks={tasks}
        total={total}
        unfiltered={filter === 'all'}
        filter={filter}
        onFilterChange={handleFilterChange}
        loading={loading}
        busyTaskId={busyTaskId}
        busyAction={busyAction}
        canCreateTask={aiTaskAvailable}
        onCreateTask={() => {
          if (aiTaskAvailable) navigate('/tasks/new')
        }}
        onOpenTask={openTask}
        onCancelTask={(task) => void cancelTask(task)}
        onRetryTask={(task) => void retryTask(task)}
        onDeleteTask={openDeleteConfirm}
      />
      {/* 删除确认对话框：清理范围三态展示（real 有行 / real 降级 / mock 说明）。 */}
      <DeleteTaskDialog
        task={deleteRequest?.task ?? null}
        backendConnection={backendConnection}
        summary={deleteSummary}
        summaryFailed={deleteSummaryFailed}
        deleting={deleting}
        onCancel={closeDeleteConfirm}
        onConfirm={() => void confirmDelete()}
      />
      {/* 分页栏紧随任务列表：加载中沿用骨架屏、筛选结果为空走空态，均不渲染分页。 */}
      {!loading && total > 0 ? (
        <Pagination
          page={page}
          pageSize={pageSize}
          total={total}
          onPageChange={setPage}
          onPageSizeChange={handlePageSizeChange}
        />
      ) : null}
    </Wrapper>
  )
}
