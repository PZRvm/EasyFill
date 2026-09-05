import { useEffect, useMemo, useState } from 'react'
import { ArrowLeft, FileCheck2 } from 'lucide-react'
import { useNavigate, useParams } from 'react-router-dom'
import styled from 'styled-components'
import type { FieldDecision, FillTaskState, SourceReference } from '@shared/contracts/task'
import type { EasyFillError } from '@shared/errors'
import { getTaskRoute } from '@shared/task-route'
import { useSession } from '../../app/providers/session-context'
import { Button } from '../../components/Button/Button'
import { Drawer } from '../../components/Drawer/Drawer'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { LoadingState } from '../../components/LoadingState/LoadingState'
import { easyfillApi } from '../../services/easyfill-api'
import { ReviewBlockers } from './components/ReviewBlockers'
import { ReviewFieldTable, type ReviewFilter } from './components/ReviewFieldTable'
import { ReviewMetrics } from './components/ReviewMetrics'
import { SourceReferenceList } from '../../components/SourceReferenceList/SourceReferenceList'
import { getDecisionSources, hasValidConfirmedSource } from './source-references'

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};

  .task-review__back,
  .task-review__header,
  .task-review__footer,
  .task-review__notice {
    display: flex;
    align-items: center;
  }

  .task-review__back {
    width: fit-content;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: 0;
    color: ${({ theme }) => theme.colors.text.link};
    border: 0;
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-review__back:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-review__header {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.xl};
    flex-wrap: wrap;
  }

  .task-review__title,
  .task-review__description,
  .task-review__notice-title,
  .task-review__notice-copy,
  .task-review__footer-copy,
  .task-review__optional-copy {
    margin: 0;
  }

  .task-review__title {
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .task-review__description {
    max-width: 72ch;
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-review__notice {
    align-items: flex-start;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-review__notice-mark {
    width: 38px;
    height: 38px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.link};
  }

  .task-review__notice-title {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-review__notice-copy {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-review__footer {
    position: sticky;
    bottom: calc(-1 * ${({ theme }) => theme.spacing.xl});
    z-index: 2;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
    background: ${({ theme }) => theme.colors.surface.raised};
    flex-wrap: wrap;
  }

  .task-review__footer-copy,
  .task-review__optional-copy {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-review__footer-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .task-review__optional-confirm {
    display: inline-flex;
    align-items: flex-start;
    gap: ${({ theme }) => theme.spacing.sm};
    max-width: 54ch;
    cursor: pointer;
  }

  .task-review__optional-confirm input {
    margin-top: ${({ theme }) => theme.spacing.xs};
    accent-color: ${({ theme }) => theme.colors.action.primary};
  }

  .task-review__optional-confirm:focus-within {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }
`

function getReviewBlocker(field: FieldDecision): string | null {
  if (!hasValidConfirmedSource(field)) {
    return `已确认字段“${field.label}”缺少来源引用，不能写入`
  }
  if (
    field.status === 'Conflict' &&
    !field.userModified &&
    field.selectedAlternativeIndex === undefined
  ) {
    return `“${field.label}”尚未选择冲突候选或填写结果`
  }
  if (
    field.status === 'Conflict' &&
    field.selectedAlternativeIndex !== undefined &&
    getDecisionSources(field).length === 0
  ) {
    return `“${field.label}”选择的冲突候选缺少来源引用`
  }
  if (field.required && !field.finalValue?.trim()) return `必填字段“${field.label}”仍为空`
  if (field.requiresReview) return `“${field.label}”仍未完成风险处理`
  return null
}

// 审核页保留校验、提交和路由编排，统计、阻断项与字段表格由私有组件呈现。
export function TaskReviewView(): React.JSX.Element {
  const { taskId } = useParams()
  const navigate = useNavigate()
  const { handleApiError } = useSession()
  const [task, setTask] = useState<FillTaskState | null>(null)
  const [filter, setFilter] = useState<ReviewFilter>('all')
  const [sources, setSources] = useState<SourceReference[]>([])
  const [sourceTitle, setSourceTitle] = useState('字段来源')
  const [sourceDrawerOpen, setSourceDrawerOpen] = useState(false)
  const [optionalEmptyConfirmed, setOptionalEmptyConfirmed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<EasyFillError | null>(null)
  // 阶段 6 诚实过渡【real 模式】：确认后服务端返回 WRITE_PENDING_PHASE7（Excel 写入
  // 阶段 7 接入），以信息提示呈现而非红色错误面板；任务保留在最终审核状态。
  const [writePending, setWritePending] = useState(false)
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
        if (active) setError(handleApiError(caughtError))
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [handleApiError, reloadKey, taskId])

  const blockers = useMemo(() => {
    return (
      task?.decisions.flatMap((field) => {
        const reason = getReviewBlocker(field)
        return reason ? [{ field, reason }] : []
      }) ?? []
    )
  }, [task])
  const optionalEmpty = useMemo(
    () => task?.decisions.filter((field) => !field.required && !field.finalValue?.trim()) ?? [],
    [task]
  )

  async function confirmTask(): Promise<void> {
    if (!taskId || blockers.length > 0 || (optionalEmpty.length > 0 && !optionalEmptyConfirmed)) {
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const completedTask = await easyfillApi.tasks.confirm(taskId)
      navigate(`/tasks/${encodeURIComponent(completedTask.taskId)}/result`)
    } catch (caughtError) {
      const normalized = handleApiError(caughtError)
      if (normalized.code === 'WRITE_PENDING_PHASE7') {
        // 诚实过渡：信息态提示（不进红色错误面板），页面保留在审核态可继续操作
        setWritePending(true)
      } else {
        setError(normalized)
      }
    } finally {
      setSubmitting(false)
    }
  }

  function reloadTask(): void {
    setLoading(true)
    setError(null)
    setReloadKey((current) => current + 1)
  }

  function openSources(title: string, nextSources: SourceReference[]): void {
    setSourceTitle(title)
    setSources(nextSources)
    setSourceDrawerOpen(true)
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

  if (loading) return <LoadingState label="正在汇总填写结果" />

  if (!task) {
    return (
      <Wrapper>
        {error ? (
          <ErrorPanel error={error} onRetry={error.retryable ? reloadTask : undefined} />
        ) : null}
        <Button variant="outlined" onClick={() => navigate('/tasks')}>
          返回任务列表
        </Button>
      </Wrapper>
    )
  }

  if (task.status !== 'awaiting_confirmation') {
    const recoveryRoute = getTaskRoute(task.taskId, task.status)
    return (
      <Wrapper>
        <ErrorPanel
          error={{
            code: 'TASK_ROUTE_MISMATCH',
            message:
              task.status === 'completed'
                ? '该任务已经生成结果，请从结果页返回审核以创建新版本。'
                : '当前任务尚未进入最终审核阶段，请恢复到正确步骤。',
            retryable: false
          }}
        />
        <Button variant="primary" onClick={() => navigate(recoveryRoute, { replace: true })}>
          恢复任务
        </Button>
      </Wrapper>
    )
  }

  const sourcedCount = task.decisions.filter((field) => getDecisionSources(field).length > 0).length
  const sourceRate = task.decisions.length
    ? Math.round((sourcedCount / task.decisions.length) * 100)
    : 100

  return (
    <Wrapper>
      <button
        className="task-review__back"
        type="button"
        onClick={() => navigate(`/tasks/${encodeURIComponent(task.taskId)}/resolve`)}
      >
        <ArrowLeft size={16} strokeWidth={2} aria-hidden="true" />
        返回修改风险字段
      </button>

      <header className="task-review__header">
        <div>
          <h1 className="task-review__title">填写审核</h1>
          <p className="task-review__description">
            {task.name} · 确认最终值与来源后生成新的 Excel 文件
          </p>
        </div>
        <ReviewMetrics
          writableCount={task.decisions.length - blockers.length}
          sourceRate={sourceRate}
        />
      </header>

      {error ? (
        <ErrorPanel error={error} onRetry={error.retryable ? reloadTask : undefined} />
      ) : null}

      {blockers.length > 0 ? <ReviewBlockers blockers={blockers} /> : null}

      <ReviewFieldTable
        task={task}
        filter={filter}
        onFilterChange={setFilter}
        onOpenSources={openSources}
      />

      <aside className="task-review__notice">
        <span className="task-review__notice-mark" aria-hidden="true">
          <FileCheck2 size={19} strokeWidth={2} />
        </span>
        <div>
          <p className="task-review__notice-title">输出为新文件，不覆盖原始模板</p>
          <p className="task-review__notice-copy">
            预计生成 “
            {(task.originalFileName ?? task.targetFile?.fileName ?? '任务结果.xlsx').replace(
              /\.xlsx$/i,
              '_已填写.xlsx'
            )}
            ”，Mock 阶段不会写入真实磁盘。
          </p>
        </div>
      </aside>

      {writePending ? (
        // 诚实过渡提示【real 模式确认后】：复用通知条样式，role=status 表达非错误语义
        <aside className="task-review__notice" role="status">
          <span className="task-review__notice-mark" aria-hidden="true">
            <FileCheck2 size={19} strokeWidth={2} />
          </span>
          <div>
            <p className="task-review__notice-title">Excel 写入将在阶段 7 接入</p>
            <p className="task-review__notice-copy">
              本次确认的审核结果已在本地冻结，任务保留在最终审核状态（可返回修改风险字段）； Excel
              文件写入将在阶段 7 接入，届时可直接基于已冻结的审核值生成结果文件。
            </p>
          </div>
        </aside>
      ) : null}

      <footer className="task-review__footer">
        <p className="task-review__footer-copy">
          {blockers.length > 0
            ? `还有 ${blockers.length} 个关键风险，需返回风险页处理。`
            : '关键风险均已处理，确认选填空值后即可生成新文件。'}
        </p>
        <div className="task-review__footer-actions">
          {optionalEmpty.length > 0 ? (
            <label className="task-review__optional-confirm">
              <input
                type="checkbox"
                checked={optionalEmptyConfirmed}
                onChange={(event) => setOptionalEmptyConfirmed(event.target.checked)}
              />
              <span className="task-review__optional-copy">
                我确认 {optionalEmpty.map((field) => field.label).join('、')} 等{' '}
                {optionalEmpty.length} 个选填字段保持为空
              </span>
            </label>
          ) : null}
          <Button
            variant="primary"
            disabled={blockers.length > 0 || (optionalEmpty.length > 0 && !optionalEmptyConfirmed)}
            isLoading={submitting}
            loadingLabel="正在生成"
            leadingIcon={<FileCheck2 size={16} strokeWidth={2} aria-hidden="true" />}
            onClick={() => void confirmTask()}
          >
            确认并生成结果
          </Button>
        </div>
      </footer>

      <Drawer
        open={sourceDrawerOpen}
        title={sourceTitle}
        onClose={() => setSourceDrawerOpen(false)}
      >
        <SourceReferenceList sources={sources} />
      </Drawer>
    </Wrapper>
  )
}
