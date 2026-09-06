import { useEffect, useState } from 'react'
import { ArrowLeft, Ban, CircleAlert, Clock3, Files, RefreshCw } from 'lucide-react'
import { useNavigate, useParams } from 'react-router-dom'
import styled from 'styled-components'
import type { FillTaskState, TaskStatus } from '@shared/contracts/task'
import type { EasyFillError } from '@shared/errors'
import { getTaskRoute } from '@shared/task-route'
import { useSession } from '../../app/providers/session-context'
import { Button } from '../../components/Button/Button'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { LoadingState } from '../../components/LoadingState/LoadingState'
import { taskStatusMeta, type TaskStatusPresentation } from '../../features/task-status'
import { easyfillApi } from '../../services/easyfill-api'
import { AnalysisProgressPanel } from './components/AnalysisProgressPanel'
import { GenerationStreamPanel } from './components/GenerationStreamPanel'

type TaskAction = 'cancel' | 'retry' | null

// 轮询预算【用户实测反馈 2026-09-06】：正常路径由 tasks:state-changed 推送驱动
// （推送触发快照刷新并重置预算），轮询仅作推送失效时的兜底；60 次 × 1.5s = 90s
// 覆盖真实百炼分析（含图片多模态）的常见时长。
const MAX_AUTOMATIC_POLLS = 60
const POLL_INTERVAL_MS = 1500

const pollingStatuses = new Set<TaskStatus>([
  'preparing_files',
  'analyzing',
  'filling',
  'validating'
])
const cancellableStatuses = new Set<TaskStatus>(['preparing_files', 'analyzing'])
const forwardStatuses = new Set<TaskStatus>([
  'draft',
  'awaiting_user_input',
  'awaiting_confirmation',
  'completed'
])

// 状态徽标统一消费 features/task-status 的单一映射，只覆盖进度页与任务列表的既有差异字段
// （合并决策见 presenter 内注释）：draft 在进度页仅是转发前的兜底展示，沿用“等待配置文件”
// 与时钟图标；两个等待态沿用警示 / 时钟图标，避免改变页面可见文案与色档。
const statusPresentation: Record<TaskStatus, TaskStatusPresentation> = {
  ...taskStatusMeta,
  draft: { ...taskStatusMeta.draft, label: '等待配置文件', icon: Clock3 },
  awaiting_user_input: { ...taskStatusMeta.awaiting_user_input, icon: CircleAlert },
  awaiting_confirmation: { ...taskStatusMeta.awaiting_confirmation, icon: Clock3 }
}

const Wrapper = styled.div`
  max-width: 920px;
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};
  margin: 0 auto;

  .task-progress__back,
  .task-progress__header,
  .task-progress__status,
  .task-progress__actions,
  .task-progress__polling-note {
    display: flex;
    align-items: center;
  }

  .task-progress__back {
    width: fit-content;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.link};
    border: 0;
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-progress__back:hover {
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-progress__back:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-progress__back:active {
    transform: translateY(1px);
  }

  .task-progress__header {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.xl};
  }

  .task-progress__title,
  .task-progress__description {
    margin: 0;
  }

  .task-progress__title {
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .task-progress__description {
    max-width: 70ch;
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-progress__header-status {
    display: grid;
    justify-items: end;
    gap: ${({ theme }) => theme.spacing.sm};
    flex: 0 0 auto;
  }

  .task-progress__header-mark {
    width: 44px;
    height: 44px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.link};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-progress__status {
    gap: ${({ theme }) => theme.spacing.xs};
    min-height: 28px;
    padding: 0 ${({ theme }) => theme.spacing.sm};
    border-radius: ${({ theme }) => theme.radii.sm};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-progress__status--neutral {
    color: ${({ theme }) => theme.colors.text.secondary};
    background: ${({ theme }) => theme.colors.statusSurface.missing};
  }

  .task-progress__status--processing {
    color: ${({ theme }) => theme.colors.fileStatus.processing};
    background: ${({ theme }) => theme.colors.fileStatus.processingSurface};
  }

  .task-progress__status--attention {
    color: ${({ theme }) => theme.colors.text.warning};
    background: ${({ theme }) => theme.colors.statusSurface.inferred};
  }

  .task-progress__status--success {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .task-progress__status--danger {
    color: ${({ theme }) => theme.colors.text.danger};
    background: ${({ theme }) => theme.colors.statusSurface.conflict};
  }

  .task-progress__status--processing svg {
    animation: task-progress-spin 1.2s linear infinite;
  }

  .task-progress__actions {
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .task-progress__polling-note {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.md} ${({ theme }) => theme.spacing.lg};
    color: ${({ theme }) => theme.colors.text.secondary};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-progress__polling-copy {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    margin: 0;
  }

  @keyframes task-progress-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .task-progress__status--processing svg {
      animation: none;
    }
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

function getFileSummary(task: FillTaskState): string {
  const sourceCount = task.sourceFiles?.length ?? 0
  // 生成任务没有目标表：摘要只描述来源材料数量，不出现目标表表述或 undefined。
  if (task.taskType === 'generate') return `${sourceCount} 份来源材料`
  const targetName = task.targetFile?.fileName ?? task.originalFileName
  return `${targetName} · ${sourceCount} 份来源材料`
}

// 进度页只读取 Main 权威快照；自动刷新有明确上限，不在 Renderer 猜测或推进业务状态。
export function TaskProgressView(): React.JSX.Element {
  const { taskId } = useParams()
  const navigate = useNavigate()
  const { handleApiError } = useSession()
  const [task, setTask] = useState<FillTaskState | null>(null)
  const [error, setError] = useState<EasyFillError | null>(null)
  const [loading, setLoading] = useState(true)
  const [taskAction, setTaskAction] = useState<TaskAction>(null)
  const [pollKey, setPollKey] = useState(0)
  const [pollingPaused, setPollingPaused] = useState(false)

  useEffect(() => {
    let active = true
    let timerId: number | undefined
    let pollCount = 0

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

        if (forwardStatuses.has(nextTask.status)) {
          navigate(getTaskRoute(nextTask.taskId, nextTask.status), { replace: true })
          return
        }

        if (pollingStatuses.has(nextTask.status)) {
          pollCount += 1
          if (pollCount >= MAX_AUTOMATIC_POLLS) {
            setPollingPaused(true)
            return
          }
          timerId = window.setTimeout(() => void pollTask(), POLL_INTERVAL_MS)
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
  }, [handleApiError, navigate, pollKey, taskId])

  // 状态变更推送订阅【用户实测反馈 2026-09-06】：Main 侧分析泵等后台执行体改变任务
  // 状态后即时触发快照刷新（setPollKey 重跑轮询 effect，预算随之重置）——分析完成
  // /失败不再依赖轮询窗口，推送到达即跳转。轮询保留为推送失效时的兜底。unmount 解绑。
  useEffect(() => {
    if (!taskId) return
    const unsubscribe = easyfillApi.tasks.onTaskStateChanged((payload) => {
      if (payload.taskId === taskId) setPollKey((current) => current + 1)
    })
    return unsubscribe
  }, [taskId])

  function refreshSnapshot(): void {
    setLoading(task === null)
    setError(null)
    setPollingPaused(false)
    setPollKey((current) => current + 1)
  }

  async function retryTask(): Promise<void> {
    if (
      !taskId ||
      !task ||
      !['failed', 'cancelled'].includes(task.status) ||
      task.error?.retryable === false
    ) {
      return
    }
    setTaskAction('retry')
    setError(null)
    try {
      const nextTask = await easyfillApi.tasks.retry(taskId)
      if (forwardStatuses.has(nextTask.status)) {
        navigate(getTaskRoute(nextTask.taskId, nextTask.status), { replace: true })
        return
      }
      setTask(nextTask)
      // 轮询重置跟随用户事件（retry/refresh）而非 effect，避免级联渲染。
      setPollingPaused(false)
      setPollKey((current) => current + 1)
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setTaskAction(null)
    }
  }

  async function cancelTask(): Promise<void> {
    if (!taskId || !task || !cancellableStatuses.has(task.status)) return
    setTaskAction('cancel')
    setError(null)
    try {
      setTask(await easyfillApi.tasks.cancel(taskId))
      setPollingPaused(false)
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setTaskAction(null)
    }
  }

  if (loading && !task) return <LoadingState label="正在读取任务权威快照" />

  if (!task) {
    return (
      <Wrapper>
        {error ? (
          <ErrorPanel error={error} onRetry={error.retryable ? refreshSnapshot : undefined} />
        ) : null}
        <div className="task-progress__actions">
          <Button variant="outlined" onClick={() => navigate('/tasks')}>
            返回任务列表
          </Button>
        </div>
      </Wrapper>
    )
  }

  const presentation = statusPresentation[task.status]
  const StatusIcon = presentation.icon
  const canCancel = cancellableStatuses.has(task.status)
  const canRetry =
    (task.status === 'failed' || task.status === 'cancelled') && task.error?.retryable !== false

  return (
    <Wrapper>
      <button className="task-progress__back" type="button" onClick={() => navigate('/tasks')}>
        <ArrowLeft size={16} strokeWidth={2} aria-hidden="true" />
        返回任务列表
      </button>

      <header className="task-progress__header">
        <div>
          <h1 className="task-progress__title">{task.name}</h1>
          <p className="task-progress__description">
            {getFileSummary(task)}；页面只展示 Main 返回的当前快照。
          </p>
        </div>
        <div className="task-progress__header-status">
          <span className="task-progress__header-mark" aria-hidden="true">
            <Files size={22} strokeWidth={1.9} />
          </span>
          <span className={`task-progress__status task-progress__status--${presentation.tone}`}>
            <StatusIcon size={14} strokeWidth={2.1} aria-hidden="true" />
            {presentation.label}
          </span>
        </div>
      </header>

      {error ? (
        <ErrorPanel error={error} onRetry={error.retryable ? refreshSnapshot : undefined} />
      ) : null}
      {!error && task.error ? <ErrorPanel error={task.error} /> : null}

      {pollingPaused ? (
        <div className="task-progress__polling-note" role="status">
          <p className="task-progress__polling-copy">
            <Clock3 size={17} strokeWidth={2} aria-hidden="true" />
            已暂停自动刷新，避免长时间重复请求。任务仍保留在 Main 中。
          </p>
          <Button
            variant="outlined"
            leadingIcon={<RefreshCw size={15} strokeWidth={2} aria-hidden="true" />}
            onClick={refreshSnapshot}
          >
            刷新状态
          </Button>
        </div>
      ) : null}

      <AnalysisProgressPanel
        task={task}
        onContinue={() => navigate(getTaskRoute(task.taskId, task.status))}
      />

      {/* 生成形态优先消费推送流【SSE 批次·步骤 9】：面板只做实时预览与终态冻结，
          导航与错误展示仍由上方轮询/终态转发兜底（面板不负责跳转）。 */}
      {task.taskType === 'generate' && taskId ? <GenerationStreamPanel taskId={taskId} /> : null}

      <div className="task-progress__actions">
        {!pollingPaused ? (
          <Button
            variant="outlined"
            leadingIcon={<RefreshCw size={16} strokeWidth={2} aria-hidden="true" />}
            onClick={refreshSnapshot}
          >
            刷新快照
          </Button>
        ) : null}
        {canCancel ? (
          <Button
            variant="outlined"
            isLoading={taskAction === 'cancel'}
            loadingLabel="正在取消"
            leadingIcon={<Ban size={16} strokeWidth={2} aria-hidden="true" />}
            onClick={() => void cancelTask()}
          >
            取消任务
          </Button>
        ) : null}
        {canRetry ? (
          <Button
            variant="primary"
            isLoading={taskAction === 'retry'}
            loadingLabel="正在恢复"
            leadingIcon={<RefreshCw size={16} strokeWidth={2} aria-hidden="true" />}
            onClick={() => void retryTask()}
          >
            重试失败阶段
          </Button>
        ) : null}
      </div>
    </Wrapper>
  )
}
