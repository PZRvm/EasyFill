import { useCallback, useEffect, useMemo, useState } from 'react'
import { Plus } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import styled from 'styled-components'
import type { FillTaskState, TaskStatus } from '@shared/contracts/task'
import type { EasyFillError } from '@shared/errors'
import { getTaskRoute } from '@shared/task-route'
import { useAppShellContext } from '../../app/app-shell-context'
import { useSession } from '../../app/providers/session-context'
import { Button } from '../../components/Button/Button'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { Pagination, paginate } from '../../components/Pagination/Pagination'
import { easyfillApi } from '../../services/easyfill-api'
import { TaskSummary } from './components/TaskSummary'
import { TaskList } from './components/TaskList'
import type { TaskFilter } from './components/TaskList'

const activeStatuses = new Set<TaskStatus>([
  'preparing_files',
  'checking_context',
  'analyzing',
  'filling',
  'validating'
])
const pendingStatuses = new Set<TaskStatus>([
  'draft',
  'awaiting_user_input',
  'awaiting_confirmation'
])
const cancellableStatuses = new Set<TaskStatus>([
  'preparing_files',
  'checking_context',
  'analyzing'
])

// 状态筛选语义与工具栏选项一一对应；筛选与分页同属页面状态，切片前先在这里收敛。
// （该逻辑原先内嵌在 TaskList 中，随受控筛选上提，语义保持不变。）
function matchesFilter(status: TaskStatus, filter: TaskFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'active') return activeStatuses.has(status)
  if (filter === 'pending') return pendingStatuses.has(status)
  if (filter === 'recoverable') return status === 'failed' || status === 'cancelled'
  return status === 'completed'
}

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
  const [tasks, setTasks] = useState<FillTaskState[]>([])
  const [loading, setLoading] = useState(true)
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<TaskActionKind | null>(null)
  const [error, setError] = useState<EasyFillError | null>(null)
  // 筛选与分页为会话内状态：默认全部任务、第 1 页、每页 20 条（产品上限）。
  const [filter, setFilter] = useState<TaskFilter>('all')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)

  const loadTasks = useCallback(async (): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      setTasks(await easyfillApi.tasks.list())
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setLoading(false)
    }
  }, [handleApiError])

  useEffect(() => {
    let active = true
    void easyfillApi.tasks
      .list()
      .then((nextTasks) => {
        if (active) setTasks(nextTasks)
      })
      .catch((caughtError: unknown) => {
        if (active) setError(handleApiError(caughtError))
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [handleApiError])

  // 统计区始终基于全量 tasks，不随筛选与分页收窄（既有语义保持不变）。
  const summary = useMemo(
    () => ({
      total: tasks.length,
      active: tasks.filter((task) => activeStatuses.has(task.status)).length,
      pending: tasks.filter((task) => pendingStatuses.has(task.status)).length,
      completed: tasks.filter((task) => task.status === 'completed').length
    }),
    [tasks]
  )

  // 分页只作用于筛选结果：先按状态过滤，再经 paginate 钳制页码并切片。
  // 每次渲染都会重新计算，任务被删除或状态变化导致当前页越界时自动钳制回合法页。
  const filteredTasks = useMemo(
    () => tasks.filter((task) => matchesFilter(task.status, filter)),
    [filter, tasks]
  )
  const { page: safePage, startIndex, endIndex } = paginate(filteredTasks.length, page, pageSize)
  const pagedTasks = useMemo(
    () => filteredTasks.slice(startIndex, endIndex),
    [filteredTasks, startIndex, endIndex]
  )

  // 筛选或每页条数变化都重置回第 1 页，避免停留在语义已变的页码上。
  function handleFilterChange(nextFilter: TaskFilter): void {
    setFilter(nextFilter)
    setPage(1)
  }

  function handlePageSizeChange(nextPageSize: number): void {
    setPageSize(nextPageSize)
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
      const cancelledTask = await easyfillApi.tasks.cancel(task.taskId)
      setTasks((currentTasks) =>
        currentTasks.map((currentTask) =>
          currentTask.taskId === cancelledTask.taskId ? cancelledTask : currentTask
        )
      )
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setBusyTaskId(null)
      setBusyAction(null)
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
      {error ? <ErrorPanel error={error} onRetry={() => void loadTasks()} /> : null}
      <TaskList
        tasks={pagedTasks}
        totalCount={tasks.length}
        filteredCount={filteredTasks.length}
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
      />
      {/* 分页栏紧随任务列表：加载中沿用骨架屏、筛选结果为空走空态，均不渲染分页。 */}
      {!loading && filteredTasks.length > 0 ? (
        <Pagination
          page={safePage}
          pageSize={pageSize}
          total={filteredTasks.length}
          onPageChange={setPage}
          onPageSizeChange={handlePageSizeChange}
        />
      ) : null}
    </Wrapper>
  )
}
