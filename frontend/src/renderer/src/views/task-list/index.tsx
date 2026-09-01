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
import { easyfillApi } from '../../services/easyfill-api'
import { TaskSummary } from './components/TaskSummary'
import { TaskTable } from './components/TaskTable'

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

  .task-list__eyebrow,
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

  const summary = useMemo(
    () => ({
      total: tasks.length,
      active: tasks.filter((task) => activeStatuses.has(task.status)).length,
      pending: tasks.filter((task) => pendingStatuses.has(task.status)).length,
      completed: tasks.filter((task) => task.status === 'completed').length
    }),
    [tasks]
  )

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
      <TaskTable
        tasks={tasks}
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
    </Wrapper>
  )
}
