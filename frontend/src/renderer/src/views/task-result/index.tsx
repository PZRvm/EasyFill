import { useEffect, useState } from 'react'
import { ArrowLeft, CheckCircle2, Download } from 'lucide-react'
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
import { ResultMetrics } from './components/ResultMetrics'
import { ResultPreview } from './components/ResultPreview'
import { TaskHistoryPanel } from './components/TaskHistoryPanel'
import { ValidationIssues } from './components/ValidationIssues'
import { WritebackOptions } from './components/WritebackOptions'

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};

  .task-result__back,
  .task-result__header,
  .task-result__success,
  .task-result__actions {
    display: flex;
    align-items: center;
  }

  .task-result__back {
    width: fit-content;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: 0;
    color: ${({ theme }) => theme.colors.text.link};
    border: 0;
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-result__back:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-result__header {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.xl};
  }

  .task-result__eyebrow,
  .task-result__title,
  .task-result__description,
  .task-result__success-title,
  .task-result__success-copy,
  .task-result__export-message {
    margin: 0;
  }

  .task-result__eyebrow {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightBold};
    letter-spacing: 0.08em;
  }

  .task-result__title {
    margin-top: ${({ theme }) => theme.spacing.xs};
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .task-result__description {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-result__success {
    min-width: 240px;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.md} ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.fileStatus.parsed};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .task-result__success-mark {
    width: 42px;
    height: 42px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .task-result__success-title {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .task-result__success-copy {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-result__content {
    display: grid;
    grid-template-columns: minmax(0, 1.55fr) minmax(270px, 0.7fr);
    gap: ${({ theme }) => theme.spacing.lg};
    align-items: start;
  }

  .task-result__side {
    display: grid;
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .task-result__export-message {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-result__actions {
    justify-content: flex-end;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  @media (max-width: 1080px) {
    .task-result__content {
      grid-template-columns: 1fr;
    }
  }
`

// 结果页只编排任务读取、导出和页面级导航，报告区块由私有组件负责展示。
export function TaskResultView(): React.JSX.Element {
  const { taskId } = useParams()
  const navigate = useNavigate()
  const { handleApiError } = useSession()
  const [task, setTask] = useState<FillTaskState | null>(null)
  const [selectedWritebackIds, setSelectedWritebackIds] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [exporting, setExporting] = useState(false)
  const [reopening, setReopening] = useState(false)
  const [writingBack, setWritingBack] = useState(false)
  const [exportMessage, setExportMessage] = useState('')
  const [writebackMessage, setWritebackMessage] = useState('')
  const [error, setError] = useState<EasyFillError | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    let active = true
    if (!taskId) return

    void easyfillApi.tasks
      .get(taskId)
      .then((nextTask) => {
        if (active) {
          setTask(nextTask)
          // 用户修改和冲突选择默认勾选，AI 推断保持默认关闭。
          setSelectedWritebackIds(
            nextTask.writebackFieldIds ??
              nextTask.decisions
                .filter(
                  (field) =>
                    Boolean(field.finalValue?.trim()) &&
                    field.status !== 'Inferred' &&
                    (field.userModified || field.status === 'Conflict')
                )
                .map((field) => field.fieldId)
          )
        }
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
  }, [handleApiError, reloadKey, taskId])

  async function handleExport(): Promise<void> {
    if (!taskId) return
    setExporting(true)
    setError(null)
    setExportMessage('')
    try {
      const exportPath = await easyfillApi.tasks.export(taskId)
      setExportMessage(`Mock 导出已准备：${exportPath}`)
      setTask(await easyfillApi.tasks.get(taskId))
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setExporting(false)
    }
  }

  async function handleReopenReview(): Promise<void> {
    if (!taskId) return
    setReopening(true)
    setError(null)
    try {
      const reopenedTask = await easyfillApi.tasks.reopenReview(taskId)
      navigate(`/tasks/${encodeURIComponent(reopenedTask.taskId)}/review`)
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setReopening(false)
    }
  }

  async function handleWriteback(): Promise<void> {
    if (!taskId) return
    setWritingBack(true)
    setError(null)
    setWritebackMessage('')
    try {
      const updatedTask = await easyfillApi.tasks.writeback(taskId, selectedWritebackIds)
      setTask(updatedTask)
      setWritebackMessage(
        selectedWritebackIds.length > 0
          ? `已回写 ${selectedWritebackIds.length} 项确认信息`
          : '已跳过本次知识回写'
      )
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setWritingBack(false)
    }
  }

  function reloadTask(): void {
    setLoading(true)
    setError(null)
    setReloadKey((current) => current + 1)
  }

  if (!taskId) {
    return (
      <Wrapper>
        <ErrorPanel
          error={{ code: 'TASK_ID_MISSING', message: '任务地址缺少任务 ID', retryable: false }}
        />
      </Wrapper>
    )
  }

  if (loading) return <LoadingState label="正在读取任务结果" />

  if (!task || task.status !== 'completed' || !task.report) {
    const recoveryRoute = task ? getTaskRoute(task.taskId, task.status) : '/tasks'
    return (
      <Wrapper>
        {error ? (
          <ErrorPanel error={error} onRetry={error.retryable ? reloadTask : undefined} />
        ) : (
          <ErrorPanel
            error={{
              code: 'TASK_ROUTE_MISMATCH',
              message: task ? '任务尚未完成，请恢复到当前处理步骤。' : '没有找到可展示的任务结果。',
              retryable: false
            }}
          />
        )}
        <div className="task-result__actions">
          <Button variant="primary" onClick={() => navigate(recoveryRoute)}>
            {task ? '恢复任务' : '返回任务列表'}
          </Button>
        </div>
      </Wrapper>
    )
  }

  const report = task.report
  const writebackFields = task.decisions.filter((field) => Boolean(field.finalValue?.trim()))

  return (
    <Wrapper>
      <button className="task-result__back" type="button" onClick={() => navigate('/tasks')}>
        <ArrowLeft size={16} strokeWidth={2} aria-hidden="true" />
        返回任务列表
      </button>

      <header className="task-result__header">
        <div>
          <p className="task-result__eyebrow">TASK COMPLETED</p>
          <h1 className="task-result__title">填写结果</h1>
          <p className="task-result__description">{task.name} · 报告保留最终值、状态和来源摘要</p>
        </div>
        <div className="task-result__success" role="status">
          <span className="task-result__success-mark" aria-hidden="true">
            <CheckCircle2 size={22} strokeWidth={2} />
          </span>
          <div>
            <p className="task-result__success-title">结果已生成</p>
            <p className="task-result__success-copy">{task.outputFileName}</p>
          </div>
        </div>
      </header>

      {error ? <ErrorPanel error={error} onRetry={() => void handleExport()} /> : null}

      <ResultMetrics report={report} />

      <div className="task-result__content">
        <ResultPreview task={task} />
        <aside className="task-result__side">
          <ValidationIssues issues={report.issues} />
          <WritebackOptions
            fields={writebackFields}
            selectedFieldIds={selectedWritebackIds}
            savedFieldIds={task.writebackFieldIds ?? []}
            saving={writingBack}
            message={writebackMessage}
            onChange={setSelectedWritebackIds}
            onSubmit={() => void handleWriteback()}
          />
        </aside>
      </div>

      <TaskHistoryPanel task={task} />

      {exportMessage ? (
        <p className="task-result__export-message" role="status">
          {exportMessage}
        </p>
      ) : null}

      <div className="task-result__actions">
        <Button
          variant="outlined"
          isLoading={reopening}
          loadingLabel="正在返回审核"
          onClick={() => void handleReopenReview()}
        >
          返回审核并生成新版本
        </Button>
        <Button
          variant="primary"
          isLoading={exporting}
          loadingLabel="正在导出"
          leadingIcon={<Download size={16} strokeWidth={2} aria-hidden="true" />}
          onClick={() => void handleExport()}
        >
          Mock 导出结果
        </Button>
      </div>
    </Wrapper>
  )
}
