import { useEffect, useMemo, useState } from 'react'
import { ArrowLeft, FileCheck2 } from 'lucide-react'
import { useNavigate, useParams } from 'react-router-dom'
import styled from 'styled-components'
import type { Evidence, FieldDecision, FillTaskState } from '@shared/contracts/task'
import type { EasyFillError } from '@shared/errors'
import { getTaskRoute } from '@shared/task-route'
import { useSession } from '../../app/providers/session-context'
import { Button } from '../../components/Button/Button'
import { Dialog } from '../../components/Dialog/Dialog'
import { Drawer } from '../../components/Drawer/Drawer'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { LoadingState } from '../../components/LoadingState/LoadingState'
import { easyfillApi } from '../../services/easyfill-api'
import { EvidenceList } from './components/EvidenceList'
import { ReviewBlockers } from './components/ReviewBlockers'
import { ReviewFieldTable, type ReviewFilter } from './components/ReviewFieldTable'
import { ReviewMetrics } from './components/ReviewMetrics'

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
  }

  .task-review__eyebrow,
  .task-review__title,
  .task-review__description,
  .task-review__notice-title,
  .task-review__notice-copy,
  .task-review__footer-copy,
  .task-review__dialog-copy {
    margin: 0;
  }

  .task-review__eyebrow {
    color: ${({ theme }) => theme.colors.text.link};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightBold};
    letter-spacing: 0.08em;
  }

  .task-review__title {
    margin-top: ${({ theme }) => theme.spacing.xs};
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .task-review__description {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-review__notice {
    align-items: flex-start;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-review__notice-mark {
    width: 38px;
    height: 38px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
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
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
    box-shadow: ${({ theme }) => theme.shadows.raised};
  }

  .task-review__footer-copy,
  .task-review__dialog-copy {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  @media (max-width: 1040px) {
    .task-review__header {
      align-items: flex-start;
      flex-direction: column;
    }
  }
`

function getEvidence(field: FieldDecision): Evidence[] {
  if (field.selectedCandidateIndex !== undefined) {
    return field.candidates[field.selectedCandidateIndex]?.evidence ?? []
  }
  return field.candidates.flatMap((candidate) => candidate.evidence)
}

// 审核页保留校验、提交和路由编排，统计、阻断项与字段表格由私有组件呈现。
export function TaskReviewView(): React.JSX.Element {
  const { taskId } = useParams()
  const navigate = useNavigate()
  const { handleApiError } = useSession()
  const [task, setTask] = useState<FillTaskState | null>(null)
  const [filter, setFilter] = useState<ReviewFilter>('all')
  const [evidence, setEvidence] = useState<Evidence[]>([])
  const [evidenceTitle, setEvidenceTitle] = useState('字段来源')
  const [warningOpen, setWarningOpen] = useState(false)
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<EasyFillError | null>(null)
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

  const blockers = useMemo(
    () =>
      task?.decisions.filter(
        (field) =>
          (field.required && !field.finalValue?.trim()) ||
          (field.status === 'Conflict' && !field.finalValue?.trim())
      ) ?? [],
    [task]
  )
  const optionalEmpty = useMemo(
    () => task?.decisions.filter((field) => !field.required && !field.finalValue?.trim()) ?? [],
    [task]
  )

  async function confirmTask(): Promise<void> {
    if (!taskId || blockers.length > 0) return
    setSubmitting(true)
    setError(null)
    try {
      const completedTask = await easyfillApi.tasks.confirm(taskId)
      navigate(`/tasks/${encodeURIComponent(completedTask.taskId)}/result`)
    } catch (caughtError) {
      setError(handleApiError(caughtError))
      setWarningOpen(false)
    } finally {
      setSubmitting(false)
    }
  }

  function reloadTask(): void {
    setLoading(true)
    setError(null)
    setReloadKey((current) => current + 1)
  }

  function openEvidence(title: string, nextEvidence: Evidence[]): void {
    setEvidenceTitle(title)
    setEvidence(nextEvidence)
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

  const evidencedCount = task.decisions.filter((field) => getEvidence(field).length > 0).length
  const evidenceRate = task.decisions.length
    ? Math.round((evidencedCount / task.decisions.length) * 100)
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
          <p className="task-review__eyebrow">FINAL REVIEW</p>
          <h1 className="task-review__title">填写审核</h1>
          <p className="task-review__description">
            {task.name} · 确认最终值与来源后生成新的 Excel 文件
          </p>
        </div>
        <ReviewMetrics
          writableCount={task.decisions.length - blockers.length}
          evidenceRate={evidenceRate}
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
        onOpenEvidence={openEvidence}
      />

      <aside className="task-review__notice">
        <span className="task-review__notice-mark" aria-hidden="true">
          <FileCheck2 size={19} strokeWidth={2} />
        </span>
        <div>
          <p className="task-review__notice-title">输出为新文件，不覆盖原始模板</p>
          <p className="task-review__notice-copy">
            预计生成“{task.originalFileName.replace(/\.xlsx$/i, '_已填写.xlsx')}”，Mock
            阶段不会写入真实磁盘。
          </p>
        </div>
      </aside>

      <footer className="task-review__footer">
        <p className="task-review__footer-copy">
          {blockers.length > 0
            ? `还有 ${blockers.length} 个关键风险，需返回风险页处理。`
            : optionalEmpty.length > 0
              ? `有 ${optionalEmpty.length} 个选填字段为空，提交时将再次确认。`
              : '关键风险均已处理，可以生成填写结果。'}
        </p>
        <Button
          variant="primary"
          disabled={blockers.length > 0}
          isLoading={submitting}
          loadingLabel="正在生成"
          leadingIcon={<FileCheck2 size={16} strokeWidth={2} aria-hidden="true" />}
          onClick={() => {
            if (optionalEmpty.length > 0) setWarningOpen(true)
            else void confirmTask()
          }}
        >
          确认并生成结果
        </Button>
      </footer>

      <Dialog
        open={warningOpen}
        title="确认保留选填空值"
        description="这些字段不会阻断结果生成，但会降低完成率。"
        onClose={() => setWarningOpen(false)}
        footer={
          <>
            <Button variant="outlined" onClick={() => setWarningOpen(false)}>
              返回检查
            </Button>
            <Button
              variant="primary"
              isLoading={submitting}
              loadingLabel="正在生成"
              onClick={() => void confirmTask()}
            >
              仍然生成
            </Button>
          </>
        }
      >
        <p className="task-review__dialog-copy">
          {optionalEmpty.map((field) => field.label).join('、')}{' '}
          将保持为空。你仍可返回风险页补充内容。
        </p>
      </Dialog>

      <Drawer open={evidence.length > 0} title={evidenceTitle} onClose={() => setEvidence([])}>
        <EvidenceList evidence={evidence} />
      </Drawer>
    </Wrapper>
  )
}
