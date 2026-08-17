import { useEffect, useState } from 'react'
import { ArrowLeft, FileSearch, RefreshCw } from 'lucide-react'
import { useNavigate, useParams } from 'react-router-dom'
import styled from 'styled-components'
import type { FillTaskState } from '@shared/contracts/task'
import type { EasyFillError } from '@shared/errors'
import { getTaskRoute } from '@shared/task-route'
import { useSession } from '../../app/providers/session-context'
import { Button } from '../../components/Button/Button'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { LoadingState } from '../../components/LoadingState/LoadingState'
import { easyfillApi } from '../../services/easyfill-api'
import { AnalysisProgressPanel } from './components/AnalysisProgressPanel'

const Wrapper = styled.div`
  max-width: 920px;
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};
  margin: 0 auto;

  .task-progress__back,
  .task-progress__header,
  .task-progress__actions {
    display: flex;
    align-items: center;
  }

  .task-progress__back {
    width: fit-content;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: 0;
    color: ${({ theme }) => theme.colors.text.link};
    border: 0;
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-progress__back:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-progress__header {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.xl};
  }

  .task-progress__eyebrow,
  .task-progress__title,
  .task-progress__description {
    margin: 0;
  }

  .task-progress__eyebrow {
    color: ${({ theme }) => theme.colors.text.link};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightBold};
    letter-spacing: 0.08em;
  }

  .task-progress__title {
    margin-top: ${({ theme }) => theme.spacing.xs};
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .task-progress__description {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-progress__header-mark {
    width: 52px;
    height: 52px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-progress__actions {
    justify-content: flex-end;
    gap: ${({ theme }) => theme.spacing.sm};
  }
`

const pendingSnapshotRequests = new Map<string, Promise<FillTaskState>>()

// StrictMode 重挂载时复用同一个未完成请求，避免重复 IPC；请求完成后立即释放缓存。
function requestTaskSnapshot(taskId: string): Promise<FillTaskState> {
  const pendingRequest = pendingSnapshotRequests.get(taskId)
  if (pendingRequest) return pendingRequest

  const nextRequest = easyfillApi.tasks.get(taskId).finally(() => {
    pendingSnapshotRequests.delete(taskId)
  })
  pendingSnapshotRequests.set(taskId, nextRequest)
  return nextRequest
}

// 进度页只轮询任务快照；时间驱动的幂等推进由 Main Mock Adapter 保持单一事实来源。
export function TaskProgressView(): React.JSX.Element {
  const { taskId } = useParams()
  const navigate = useNavigate()
  const { handleApiError } = useSession()
  const [task, setTask] = useState<FillTaskState | null>(null)
  const [error, setError] = useState<EasyFillError | null>(null)
  const [loading, setLoading] = useState(true)
  const [retrying, setRetrying] = useState(false)
  const [pollKey, setPollKey] = useState(0)

  useEffect(() => {
    let active = true
    let timerId: number | undefined

    async function pollTask(): Promise<void> {
      if (!taskId) {
        setError({ code: 'TASK_ID_MISSING', message: '任务地址缺少任务 ID', retryable: false })
        setLoading(false)
        return
      }

      try {
        const nextTask = await requestTaskSnapshot(taskId)
        if (!active) return
        setTask(nextTask)
        setError(null)
        setLoading(false)
        if (
          ['pending_analysis', 'analyzing', 'retrieving', 'filling', 'validating'].includes(
            nextTask.status
          )
        ) {
          timerId = window.setTimeout(() => void pollTask(), 1200)
        }
      } catch (caughtError) {
        if (!active) return
        setError(handleApiError(caughtError))
        setLoading(false)
      }
    }

    void pollTask()
    return () => {
      active = false
      if (timerId !== undefined) window.clearTimeout(timerId)
    }
  }, [handleApiError, pollKey, taskId])

  async function handleRetry(): Promise<void> {
    if (!taskId) return
    setRetrying(true)
    setError(null)
    try {
      setTask(await easyfillApi.tasks.retry(taskId))
      setPollKey((current) => current + 1)
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setRetrying(false)
    }
  }

  function restartPolling(): void {
    setLoading(true)
    setError(null)
    setPollKey((current) => current + 1)
  }

  if (loading && !task) return <LoadingState label="正在读取分析状态" />

  if (!task) {
    return (
      <Wrapper>
        {error ? (
          <ErrorPanel error={error} onRetry={error.retryable ? restartPolling : undefined} />
        ) : null}
        <div className="task-progress__actions">
          <Button variant="outlined" onClick={() => navigate('/tasks')}>
            返回任务列表
          </Button>
        </div>
      </Wrapper>
    )
  }

  return (
    <Wrapper>
      <button className="task-progress__back" type="button" onClick={() => navigate('/tasks')}>
        <ArrowLeft size={16} strokeWidth={2} aria-hidden="true" />
        返回任务列表
      </button>

      <header className="task-progress__header">
        <div>
          <p className="task-progress__eyebrow">TASK ANALYSIS</p>
          <h1 className="task-progress__title">{task.name}</h1>
          <p className="task-progress__description">
            {task.originalFileName} · 分析状态由本地任务服务统一推进
          </p>
        </div>
        <span className="task-progress__header-mark" aria-hidden="true">
          <FileSearch size={25} strokeWidth={1.8} />
        </span>
      </header>

      {error ? (
        <ErrorPanel error={error} onRetry={error.retryable ? restartPolling : undefined} />
      ) : task.error ? (
        <ErrorPanel error={task.error} onRetry={() => void handleRetry()} />
      ) : null}

      <AnalysisProgressPanel
        task={task}
        onContinue={() => navigate(getTaskRoute(task.taskId, task.status))}
      />

      {task.status === 'failed' ? (
        <div className="task-progress__actions">
          <Button
            variant="primary"
            isLoading={retrying}
            loadingLabel="正在恢复"
            leadingIcon={<RefreshCw size={16} strokeWidth={2} aria-hidden="true" />}
            onClick={() => void handleRetry()}
          >
            重试当前阶段
          </Button>
        </div>
      ) : null}
    </Wrapper>
  )
}
