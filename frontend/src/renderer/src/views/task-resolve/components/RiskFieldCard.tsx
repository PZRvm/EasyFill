import { Files } from 'lucide-react'
import styled from 'styled-components'
import type { FieldDecision, ReviewDecisionInput, SourceReference } from '@shared/contracts/task'
import { StatusBadge } from '../../../components/StatusBadge/StatusBadge'
import { CandidateOptions } from './CandidateOptions'
import { FieldDecisionEditor } from './FieldDecisionEditor'

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};
  padding: ${({ theme }) => theme.spacing.xl};
  border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};

  &.task-resolve__card--resolved {
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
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
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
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
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }

  .task-resolve__inferred-source {
    width: fit-content;
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: 0;
    color: ${({ theme }) => theme.colors.text.link};
    border: 0;
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-resolve__inferred-source:hover {
    color: ${({ theme }) => theme.colors.action.primaryHover};
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  .task-resolve__inferred-source:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }
`

interface RiskFieldCardProps {
  field: FieldDecision
  draft: string
  error?: string
  saving: boolean
  /** AI 草稿流式生成中标记（页面级会话，仅 Missing 字段会为 true）。 */
  generating?: boolean
  /** 生成中逐字累积的草稿文本（Provider 推送增量原文）。 */
  streamedDraft?: string
  /** AI 草稿触发回调：仅信息缺失字段由页面传入，其它字段不渲染该按钮。 */
  onGenerateDraft?: () => void
  onDraftChange: (fieldId: string, value: string) => void
  onSave: (input: ReviewDecisionInput) => void
  onOpenSources: (title: string, sources: SourceReference[]) => void
}

function getFieldGuidance(field: FieldDecision): string {
  if (field.status === 'Conflict') return '多个来源给出了不同结果，请选择可信候选或手动填写。'
  if (field.status === 'Missing') return '本地资料中没有找到可靠答案，请补充内容或明确保持为空。'
  return field.reason ? `推断说明：${field.reason}` : '这是 AI 推断内容，请确认、编辑或保持为空。'
}

// 风险字段卡负责组合候选与编辑器，页面入口只需提供草稿和持久化回调。
export function RiskFieldCard({
  field,
  draft,
  error,
  saving,
  generating,
  streamedDraft,
  onGenerateDraft,
  onDraftChange,
  onSave,
  onOpenSources
}: RiskFieldCardProps): React.JSX.Element {
  return (
    <Wrapper as="article" className={field.requiresReview ? '' : 'task-resolve__card--resolved'}>
      <header className="task-resolve__card-header">
        <div className="task-resolve__field-heading">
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
          onOpenSources={onOpenSources}
        />
      ) : null}

      {field.status === 'Inferred' && (field.sources?.length ?? 0) > 0 ? (
        <button
          className="task-resolve__inferred-source"
          type="button"
          onClick={() => onOpenSources(`${field.label} · 推断来源`, field.sources ?? [])}
        >
          <Files size={14} strokeWidth={2} aria-hidden="true" />
          查看推断使用的 {field.sources?.length ?? 0} 条来源
        </button>
      ) : null}

      <FieldDecisionEditor
        field={field}
        draft={draft}
        error={error}
        saving={saving}
        generating={generating}
        streamedDraft={streamedDraft}
        onGenerateDraft={onGenerateDraft}
        onDraftChange={(value) => onDraftChange(field.fieldId, value)}
        onSave={onSave}
      />
    </Wrapper>
  )
}
