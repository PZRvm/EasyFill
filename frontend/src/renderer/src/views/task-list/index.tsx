import { useCallback, useEffect, useMemo, useState } from 'react'
import { Plus } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import styled from 'styled-components'
import type { FillTaskState } from '@shared/contracts/task'
import type { EasyFillError } from '@shared/errors'
import { getTaskRoute } from '@shared/task-route'
import { useAppShellContext } from '../../app/app-shell-context'
import { useSession } from '../../app/providers/session-context'
import { Button } from '../../components/Button/Button'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { easyfillApi } from '../../services/easyfill-api'
import { TaskSummary } from './components/TaskSummary'
import { TaskTable } from './components/TaskTable'

const activeStatuses = new Set(['pending_analysis', 'analyzing', 'retrieving'])
const pendingStatuses = new Set([
  'awaiting_user_input',
  'awaiting_confirmation',
  'filling',
  'validating'
])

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

  .task-list__eyebrow {
    color: ${({ theme }) => theme.colors.text.link};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightBold};
    letter-spacing: 0.08em;
  }

  .task-list__title {
    margin-top: ${({ theme }) => theme.spacing.xs};
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .task-list__description {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }
`

// 任务列表页面负责读取任务、调用重试 API，并将展示职责交给页面私有组件。
export function TaskListView(): React.JSX.Element {
  const navigate = useNavigate()
  const { handleApiError } = useSession()
  const { aiTaskAvailable } = useAppShellContext()
  const [tasks, setTasks] = useState<FillTaskState[]>([])
  const [loading, setLoading] = useState(true)
  const [retryingTaskId, setRetryingTaskId] = useState<string | null>(null)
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

  async function handleTaskAction(task: FillTaskState): Promise<void> {
    if (task.status !== 'failed') {
      navigate(getTaskRoute(task.taskId, task.status))
      return
    }

    setRetryingTaskId(task.taskId)
    setError(null)
    try {
      const nextTask = await easyfillApi.tasks.retry(task.taskId)
      navigate(getTaskRoute(nextTask.taskId, nextTask.status))
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setRetryingTaskId(null)
    }
  }

  return (
    <Wrapper>
      <header className="task-list__header">
        <div>
          <p className="task-list__eyebrow">FILL TASKS</p>
          <h1 className="task-list__title">填表任务</h1>
          <p className="task-list__description">
            从分析、风险处理到结果导出，继续每个任务的当前步骤。
          </p>
        </div>
        <Button
          variant="primary"
          disabled={!aiTaskAvailable}
          title={aiTaskAvailable ? undefined : 'AI 服务恢复后才能创建填表任务'}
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
        retryingTaskId={retryingTaskId}
        canCreateTask={aiTaskAvailable}
        onCreateTask={() => {
          if (aiTaskAvailable) navigate('/tasks/new')
        }}
        onTaskAction={(task) => void handleTaskAction(task)}
      />
    </Wrapper>
  )
}
