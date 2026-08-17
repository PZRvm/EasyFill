import { CircleAlert, CircleDashed, Sparkles } from 'lucide-react'
import styled from 'styled-components'
import type { Evidence, FieldDecision, ReviewDecisionInput } from '@shared/contracts/task'
import { StatusBadge } from '../../../components/StatusBadge/StatusBadge'
import { CandidateOptions } from './CandidateOptions'
import { FieldDecisionEditor } from './FieldDecisionEditor'

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};
  padding: ${({ theme }) => theme.spacing.xl};
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.lg};
  background: ${({ theme }) => theme.colors.surface.raised};

  &.task-resolve__card--resolved {
    border-color: ${({ theme }) => theme.colors.fileStatus.parsed};
  }

  .task-resolve__card-header,
  .task-resolve__field-heading {
    display: flex;
  }

  .task-resolve__card-header {
    align-items: center;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .task-resolve__field-heading {
    min-width: 0;
    align-items: flex-start;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .task-resolve__field-icon {
    width: 38px;
    height: 38px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.warning};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.statusSurface.inferred};
  }

  .task-resolve__field-icon--conflict {
    color: ${({ theme }) => theme.colors.text.danger};
    background: ${({ theme }) => theme.colors.statusSurface.conflict};
  }

  .task-resolve__field-icon--missing {
    color: ${({ theme }) => theme.colors.text.secondary};
    background: ${({ theme }) => theme.colors.statusSurface.missing};
  }

  .task-resolve__field-label,
  .task-resolve__field-meta,
  .task-resolve__guidance {
    margin: 0;
  }

  .task-resolve__field-label {
    font-size: ${({ theme }) => theme.typography.sizeMd};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .task-resolve__required {
    margin-left: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.danger};
  }

  .task-resolve__field-meta {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-resolve__guidance {
    padding: ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }
`

interface RiskFieldCardProps {
  field: FieldDecision
  draft: string
  error?: string
  saving: boolean
  onDraftChange: (fieldId: string, value: string) => void
  onSave: (input: ReviewDecisionInput) => void
  onOpenEvidence: (title: string, evidence: Evidence[]) => void
}

function getFieldGuidance(field: FieldDecision): string {
  if (field.status === 'Conflict') return '多个来源给出了不同结果，请选择可信候选或手动填写。'
  if (field.status === 'Missing') return '本地资料中没有找到可靠答案，请补充内容或明确保持为空。'
  return field.inferenceReason
    ? `这是 AI 推断内容：${field.inferenceReason}`
    : '这是 AI 推断内容，请确认、编辑或保持为空。'
}

function FieldIcon({ status }: Pick<FieldDecision, 'status'>): React.JSX.Element {
  if (status === 'Conflict') return <CircleAlert size={19} strokeWidth={2} aria-hidden="true" />
  if (status === 'Missing') return <CircleDashed size={19} strokeWidth={2} aria-hidden="true" />
  return <Sparkles size={19} strokeWidth={2} aria-hidden="true" />
}

// 风险字段卡负责组合候选与编辑器，页面入口只需提供草稿和持久化回调。
export function RiskFieldCard({
  field,
  draft,
  error,
  saving,
  onDraftChange,
  onSave,
  onOpenEvidence
}: RiskFieldCardProps): React.JSX.Element {
  const iconModifier = field.status.toLocaleLowerCase()

  return (
    <Wrapper as="article" className={field.requiresReview ? '' : 'task-resolve__card--resolved'}>
      <header className="task-resolve__card-header">
        <div className="task-resolve__field-heading">
          <span className={`task-resolve__field-icon task-resolve__field-icon--${iconModifier}`}>
            <FieldIcon status={field.status} />
          </span>
          <div>
            <p className="task-resolve__field-label">
              {field.label}
              {field.required ? (
                <span className="task-resolve__required" aria-label="必填">
                  *
                </span>
              ) : null}
            </p>
            <p className="task-resolve__field-meta">
              {field.required ? '必填字段' : '选填字段'} · {field.fieldId}
            </p>
          </div>
        </div>
        <StatusBadge status={field.status} />
      </header>

      <p className="task-resolve__guidance">{getFieldGuidance(field)}</p>

      {field.status === 'Conflict' ? (
        <CandidateOptions
          field={field}
          saving={saving}
          onSelect={(candidateIndex) =>
            onSave({ fieldId: field.fieldId, action: 'select_candidate', candidateIndex })
          }
          onOpenEvidence={onOpenEvidence}
        />
      ) : null}

      <FieldDecisionEditor
        field={field}
        draft={draft}
        error={error}
        saving={saving}
        onDraftChange={(value) => onDraftChange(field.fieldId, value)}
        onSave={onSave}
      />
    </Wrapper>
  )
}
