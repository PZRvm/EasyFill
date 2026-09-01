import { PencilLine, Save, Sparkles } from 'lucide-react'
import styled from 'styled-components'
import { REVIEW_INPUT_MAX_LENGTH } from '@shared/contracts/task'
import type { FieldDecision, ReviewDecisionInput } from '@shared/contracts/task'
import { Button } from '../../../components/Button/Button'

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.sm};

  .task-resolve__editor-label {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-resolve__input,
  .task-resolve__textarea {
    width: 100%;
    padding: ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.primary};
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .task-resolve__input {
    min-height: 42px;
  }

  .task-resolve__textarea {
    min-height: 104px;
    resize: vertical;
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }

  .task-resolve__input:focus-visible,
  .task-resolve__textarea:focus-visible {
    outline: none;
    border-color: ${({ theme }) => theme.colors.border.focus};
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-resolve__field-error {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.danger};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-resolve__editor-help {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-resolve__actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: ${({ theme }) => theme.spacing.sm};
  }
`

interface FieldDecisionEditorProps {
  field: FieldDecision
  draft: string
  error?: string
  saving: boolean
  onDraftChange: (value: string) => void
  onSave: (input: ReviewDecisionInput) => void
}

// 编辑区每次只上送一个结构化人工动作，草稿文本由页面从 Main 快照恢复。
export function FieldDecisionEditor({
  field,
  draft,
  error,
  saving,
  onDraftChange,
  onSave
}: FieldDecisionEditorProps): React.JSX.Element {
  const inputId = `draft-${field.fieldId}`

  return (
    <Wrapper>
      <label className="task-resolve__editor-label" htmlFor={inputId}>
        {field.status === 'Inferred' ? '推断结果（可接受或编辑）' : '手动填写'}
      </label>
      {field.status === 'Inferred' ? (
        <textarea
          id={inputId}
          className="task-resolve__textarea"
          value={draft}
          disabled={saving}
          maxLength={REVIEW_INPUT_MAX_LENGTH}
          aria-invalid={Boolean(error)}
          onChange={(event) => onDraftChange(event.target.value)}
        />
      ) : (
        <input
          id={inputId}
          className="task-resolve__input"
          value={draft}
          disabled={saving}
          maxLength={REVIEW_INPUT_MAX_LENGTH}
          aria-invalid={Boolean(error)}
          placeholder={field.status === 'Missing' ? '补充字段内容' : '输入可信结果'}
          onChange={(event) => onDraftChange(event.target.value)}
        />
      )}
      <p className="task-resolve__editor-help">
        {field.required
          ? '必填字段必须保存一个非空值，不能保持为空。'
          : '如果没有合适内容，可明确选择保持为空。'}
      </p>
      {error ? (
        <p className="task-resolve__field-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="task-resolve__actions">
        {field.status === 'Inferred' && field.proposedValue !== undefined ? (
          <Button
            variant="outlined"
            disabled={saving}
            leadingIcon={<Sparkles size={15} strokeWidth={2} aria-hidden="true" />}
            onClick={() => onSave({ fieldId: field.fieldId, action: 'accept' })}
          >
            接受推断
          </Button>
        ) : null}
        {!field.required ? (
          <Button
            variant="outlined"
            disabled={saving}
            onClick={() => onSave({ fieldId: field.fieldId, action: 'keep_empty' })}
          >
            明确保持为空
          </Button>
        ) : null}
        <Button
          variant="primary"
          isLoading={saving}
          loadingLabel="正在保存"
          leadingIcon={
            field.status === 'Inferred' ? (
              <PencilLine size={15} strokeWidth={2} aria-hidden="true" />
            ) : (
              <Save size={15} strokeWidth={2} aria-hidden="true" />
            )
          }
          onClick={() => onSave({ fieldId: field.fieldId, action: 'manual_input', value: draft })}
        >
          {field.status === 'Inferred' ? '保存修改' : '保存内容'}
        </Button>
      </div>
    </Wrapper>
  )
}
