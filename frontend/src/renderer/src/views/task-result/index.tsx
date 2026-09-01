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
import { ExportPanel } from './components/ExportPanel'
import { ResultMetrics } from './components/ResultMetrics'
import { ResultPreview } from './components/ResultPreview'
import { TaskHistoryPanel } from './components/TaskHistoryPanel'
import { ValidationIssues } from './components/ValidationIssues'

// 结果页错误按来源隔离：任务读取、产物导出与返回审核互不覆盖，
// 重试动作依据 scope 分发回失败的操作本身，避免“返回审核失败”误触“重试导出”。
type ResultErrorScope = 'load' | 'export' | 'reopen'

interface ScopedError {
  error: EasyFillError
  scope: ResultErrorScope
}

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
    transition: color ${({ theme }) => theme.motion.fast};
  }

  .task-result__back:hover {
    color: ${({ theme }) => theme.colors.action.primaryHover};
  }

  .task-result__back:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-result__header {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.xl};
  }

  .task-result__title,
  .task-result__description,
  .task-result__success-title,
  .task-result__success-copy,
  .task-result__export-message {
    margin: 0;
  }

  .task-result__title {
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .task-result__description {
    max-width: 70ch;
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

// 结果页只编排任务读取、产物导出和页面级导航；报告区块由私有组件负责展示。
export function TaskResultView(): React.JSX.Element {
  const { taskId } = useParams()
  const navigate = useNavigate()
  const { handleApiError } = useSession()
  const [task, setTask] = useState<FillTaskState | null>(null)
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [exporting, setExporting] = useState(false)
  const [reopening, setReopening] = useState(false)
  const [exportMessage, setExportMessage] = useState('')
  const [scopedError, setScopedError] = useState<ScopedError | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    let active = true
    if (!taskId) return

    void easyfillApi.tasks
      .get(taskId)
      .then((nextTask) => {
        if (active) setTask(nextTask)
      })
      .catch((caughtError: unknown) => {
        if (active) setScopedError({ scope: 'load', error: handleApiError(caughtError) })
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [handleApiError, reloadKey, taskId])

  async function handleExport(artifactId: string): Promise<void> {
    if (!taskId) return
    setExporting(true)
    setScopedError(null)
    setExportMessage('')
    let exportSucceeded = false
    try {
      const exportRef = await easyfillApi.tasks.export(taskId, artifactId)
      // 阶段 2 起导出经系统保存对话框真实写盘；exportRef 是脱敏产物引用，不展示本地路径。
      setExportMessage(`导出完成：${exportRef}（文件已保存到您选择的位置）`)
      exportSucceeded = true
    } catch (caughtError) {
      setScopedError({ scope: 'export', error: handleApiError(caughtError) })
    } finally {
      setExporting(false)
    }
    if (!exportSucceeded) return
    // 导出成功后的快照刷新移出导出 try：读取失败只保留旧快照并静默处理，
    // 不回滚成功提示、不触发导出重试面板，避免用户误判失败后重复导出。
    try {
      setTask(await easyfillApi.tasks.get(taskId))
    } catch {
      // 快照刷新只是附带的读取，失败时沿用旧数据，等待下次任务读取自然恢复。
    }
  }

  async function handleReopenReview(): Promise<void> {
    if (!taskId) return
    setReopening(true)
    setScopedError(null)
    try {
      const reopenedTask = await easyfillApi.tasks.reopenReview(taskId)
      navigate(`/tasks/${encodeURIComponent(reopenedTask.taskId)}/review`)
    } catch (caughtError) {
      // 返回审核失败单独记录来源，重试面板据此回到本操作而不是误触导出。
      setScopedError({ scope: 'reopen', error: handleApiError(caughtError) })
    } finally {
      setReopening(false)
    }
  }

  function reloadTask(): void {
    setLoading(true)
    setScopedError(null)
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
        {scopedError?.scope === 'load' ? (
          <ErrorPanel
            error={scopedError.error}
            onRetry={scopedError.error.retryable ? reloadTask : undefined}
          />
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
  const artifacts = task.artifacts ?? []
  // 选中产物必须始终属于当前任务；集合变化时回退到最新版本，避免悬空选择。
  const selectedArtifact = artifacts.some((artifact) => artifact.artifactId === selectedArtifactId)
    ? (artifacts.find((artifact) => artifact.artifactId === selectedArtifactId) ?? null)
    : (artifacts.at(-1) ?? null)
  const latestVersion = artifacts.at(-1)?.version

  return (
    <Wrapper>
      <button className="task-result__back" type="button" onClick={() => navigate('/tasks')}>
        <ArrowLeft size={16} strokeWidth={2} aria-hidden="true" />
        返回任务列表
      </button>

      <header className="task-result__header">
        <div>
          <h1 className="task-result__title">填写结果</h1>
          <p className="task-result__description">
            {task.name} · 原始模板 {task.originalFileName}
            {latestVersion ? ` · 当前结果版本 v${latestVersion}` : ''}
            ；报告保留最终值、状态和来源摘要。
          </p>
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

      {scopedError && scopedError.scope !== 'load' ? (
        <ErrorPanel
          error={scopedError.error}
          // 重试按错误来源分发：导出失败重试导出当前所选产物，返回审核失败重试返回审核。
          onRetry={
            scopedError.scope === 'export'
              ? () => void handleExport(selectedArtifact?.artifactId ?? '')
              : () => void handleReopenReview()
          }
        />
      ) : null}

      <ResultMetrics report={report} />

      <div className="task-result__content">
        <ResultPreview task={task} />
        <aside className="task-result__side">
          <ValidationIssues issues={report.issues} />
          <ExportPanel
            artifacts={artifacts}
            originalFileName={task.originalFileName}
            selectedArtifactId={selectedArtifact?.artifactId ?? null}
            onSelect={setSelectedArtifactId}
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
          disabled={!selectedArtifact}
          isLoading={exporting}
          loadingLabel="正在导出"
          leadingIcon={<Download size={16} strokeWidth={2} aria-hidden="true" />}
          onClick={() => void handleExport(selectedArtifact?.artifactId ?? '')}
        >
          导出结果{selectedArtifact ? ` v${selectedArtifact.version}` : ''}
        </Button>
      </div>
    </Wrapper>
  )
}
