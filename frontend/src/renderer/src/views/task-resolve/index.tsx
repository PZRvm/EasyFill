import { useEffect, useMemo, useState } from 'react'
import { ArrowLeft, ArrowRight, CircleAlert } from 'lucide-react'
import { useNavigate, useParams } from 'react-router-dom'
import styled from 'styled-components'
import type { FillTaskState, ReviewDecisionInput, SourceReference } from '@shared/contracts/task'
import type { EasyFillError } from '@shared/errors'
import { getTaskRoute } from '@shared/task-route'
import { useSession } from '../../app/providers/session-context'
import { Button } from '../../components/Button/Button'
import { Drawer } from '../../components/Drawer/Drawer'
import { EmptyState } from '../../components/EmptyState/EmptyState'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { LoadingState } from '../../components/LoadingState/LoadingState'
import { easyfillApi } from '../../services/easyfill-api'
import { RiskFieldCard } from './components/RiskFieldCard'
import { SourceReferenceList } from '../../components/SourceReferenceList/SourceReferenceList'

const Wrapper = styled.div`
  max-width: 960px;
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};
  margin: 0 auto;

  .task-resolve__back,
  .task-resolve__header,
  .task-resolve__summary,
  .task-resolve__footer,
  .task-resolve__actions {
    display: flex;
    align-items: center;
  }

  .task-resolve__back {
    width: fit-content;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: 0;
    color: ${({ theme }) => theme.colors.text.link};
    border: 0;
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-resolve__back:hover {
    color: ${({ theme }) => theme.colors.action.primaryHover};
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  .task-resolve__back:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-resolve__header {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.xl};
    flex-wrap: wrap;
  }

  .task-resolve__title,
  .task-resolve__description,
  .task-resolve__summary-value,
  .task-resolve__summary-label,
  .task-resolve__footer-copy {
    margin: 0;
  }

  .task-resolve__title {
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .task-resolve__description {
    max-width: 72ch;
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-resolve__summary {
    gap: ${({ theme }) => theme.spacing.md};
    padding-left: ${({ theme }) => theme.spacing.lg};
    border-left: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .task-resolve__summary-mark {
    width: 40px;
    height: 40px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.warning};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.statusSurface.inferred};
  }

  .task-resolve__summary-value {
    font-size: ${({ theme }) => theme.typography.sizeLg};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .task-resolve__summary-label {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-resolve__list {
    display: grid;
    overflow: hidden;
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .task-resolve__list > *:last-child {
    border-bottom: 0;
  }

  .task-resolve__actions {
    justify-content: flex-end;
  }

  .task-resolve__footer {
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

  .task-resolve__footer-copy {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }
`

// 风险页保留数据、路由和持久化编排，字段内部展示由页面私有组件负责。
export function TaskResolveView(): React.JSX.Element {
  const { taskId } = useParams()
  const navigate = useNavigate()
  const { handleApiError } = useSession()
  const [task, setTask] = useState<FillTaskState | null>(null)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [sources, setSources] = useState<SourceReference[]>([])
  const [sourceTitle, setSourceTitle] = useState('来源详情')
  const [sourceDrawerOpen, setSourceDrawerOpen] = useState(false)
  const [savingFieldId, setSavingFieldId] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [error, setError] = useState<EasyFillError | null>(null)
  const [loading, setLoading] = useState(true)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    let active = true
    if (!taskId) return

    void easyfillApi.tasks
      .get(taskId)
      .then((nextTask) => {
        if (!active) return
        setTask(nextTask)
        setDrafts(
          Object.fromEntries(
            nextTask.decisions.map((decision) => [
              decision.fieldId,
              decision.finalValue ?? decision.proposedValue ?? ''
            ])
          )
        )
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

  const riskFields = useMemo(
    () => task?.decisions.filter((decision) => decision.status !== 'Confirmed') ?? [],
    [task]
  )
  const unresolvedCount = riskFields.filter((decision) => decision.requiresReview).length

  function openSources(title: string, nextSources: SourceReference[]): void {
    setSourceTitle(title)
    setSources(nextSources)
    setSourceDrawerOpen(true)
  }

  function updateDraft(fieldId: string, value: string): void {
    setDrafts((current) => ({ ...current, [fieldId]: value }))
  }

  async function saveDecision(input: ReviewDecisionInput): Promise<void> {
    if (!taskId) return
    const field = task?.decisions.find((decision) => decision.fieldId === input.fieldId)
    if (input.action === 'manual_input' && !input.value?.trim()) {
      setFieldErrors((current) => ({ ...current, [input.fieldId]: '请输入内容后再保存' }))
      return
    }
    if (input.action === 'keep_empty' && field?.required) {
      setFieldErrors((current) => ({ ...current, [input.fieldId]: '必填字段不能保持为空' }))
      return
    }

    setSavingFieldId(input.fieldId)
    setError(null)
    setFieldErrors((current) => ({ ...current, [input.fieldId]: '' }))
    try {
      const nextTask = await easyfillApi.tasks.submitReview(taskId, { decisions: [input] })
      setTask(nextTask)
      const savedField = nextTask.decisions.find((decision) => decision.fieldId === input.fieldId)
      if (savedField) {
        setDrafts((current) => ({
          ...current,
          [savedField.fieldId]: savedField.finalValue ?? savedField.proposedValue ?? ''
        }))
      }
      if (nextTask.status === 'awaiting_confirmation') {
        navigate(`/tasks/${encodeURIComponent(nextTask.taskId)}/review`)
      }
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setSavingFieldId(null)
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

  if (loading) return <LoadingState label="正在读取风险字段" />

  if (!task) {
    return (
      <Wrapper>
        {error ? (
          <ErrorPanel error={error} onRetry={error.retryable ? reloadTask : undefined} />
        ) : null}
        <div className="task-resolve__actions">
          <Button variant="outlined" onClick={() => navigate('/tasks')}>
            返回任务列表
          </Button>
        </div>
      </Wrapper>
    )
  }

  if (task.status !== 'awaiting_user_input') {
    const recoveryRoute = getTaskRoute(task.taskId, task.status)
    return (
      <Wrapper>
        <ErrorPanel
          error={{
            code: 'TASK_ROUTE_MISMATCH',
            message:
              task.status === 'awaiting_confirmation'
                ? '风险字段已经处理完成，请进入填写审核。'
                : '当前任务不处于风险处理阶段，请恢复到正确步骤。',
            retryable: false
          }}
        />
        <div className="task-resolve__actions">
          <Button variant="primary" onClick={() => navigate(recoveryRoute, { replace: true })}>
            {task.status === 'awaiting_confirmation' ? '进入填写审核' : '恢复任务'}
          </Button>
        </div>
      </Wrapper>
    )
  }

  return (
    <Wrapper>
      <button
        className="task-resolve__back"
        type="button"
        onClick={() => navigate(`/tasks/${encodeURIComponent(task.taskId)}/progress`)}
      >
        <ArrowLeft size={16} strokeWidth={2} aria-hidden="true" />
        返回分析进度
      </button>

      <header className="task-resolve__header">
        <div>
          <h1 className="task-resolve__title">处理风险字段</h1>
          <p className="task-resolve__description">
            {task.name} · 所有人工选择都会保存为可恢复草稿
          </p>
        </div>
        <div className="task-resolve__summary" aria-label="待处理统计">
          <span className="task-resolve__summary-mark" aria-hidden="true">
            <CircleAlert size={20} strokeWidth={2} />
          </span>
          <div>
            <p className="task-resolve__summary-value">{unresolvedCount}</p>
            <p className="task-resolve__summary-label">项尚未处理</p>
          </div>
        </div>
      </header>

      {error ? (
        <ErrorPanel error={error} onRetry={error.retryable ? reloadTask : undefined} />
      ) : null}

      {riskFields.length === 0 ? (
        <EmptyState
          title="没有风险字段"
          description="所有字段都已获得可靠答案，可以直接进入审核。"
        />
      ) : (
        <section className="task-resolve__list" aria-label="风险字段">
          {riskFields.map((field) => (
            <RiskFieldCard
              key={field.fieldId}
              field={field}
              draft={drafts[field.fieldId] ?? ''}
              error={fieldErrors[field.fieldId]}
              saving={savingFieldId === field.fieldId}
              onDraftChange={updateDraft}
              onSave={(input) => void saveDecision(input)}
              onOpenSources={openSources}
            />
          ))}
        </section>
      )}

      <footer className="task-resolve__footer">
        <p className="task-resolve__footer-copy">
          {unresolvedCount === 0
            ? '风险项均已明确处理，可以进入集中审核。'
            : `仍有 ${unresolvedCount} 项未处理；审核页会阻断必填缺失和未选择的冲突。`}
        </p>
        <Button
          variant="primary"
          disabled={unresolvedCount > 0}
          leadingIcon={<ArrowRight size={16} strokeWidth={2} aria-hidden="true" />}
          onClick={() => navigate(`/tasks/${encodeURIComponent(task.taskId)}/review`)}
        >
          进入填写审核
        </Button>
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
