import { PencilLine, Save, Sparkles } from 'lucide-react'
import styled from 'styled-components'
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
    border-radius: ${({ theme }) => theme.radii.md};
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

  .task-resolve__input:focus,
  .task-resolve__textarea:focus {
    outline: none;
    border-color: ${({ theme }) => theme.colors.border.focus};
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-resolve__field-error {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.danger};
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

// 编辑区统一封装三类人工动作，具体持久化仍由页面入口负责。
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
        {field.status === 'Inferred' ? '推断结果（可编辑）' : '手动填写'}
      </label>
      {field.status === 'Inferred' ? (
        <textarea
          id={inputId}
          className="task-resolve__textarea"
          value={draft}
          disabled={saving}
          onChange={(event) => onDraftChange(event.target.value)}
        />
      ) : (
        <input
          id={inputId}
          className="task-resolve__input"
          value={draft}
          disabled={saving}
          placeholder={field.status === 'Missing' ? '补充字段内容' : '输入可信结果'}
          onChange={(event) => onDraftChange(event.target.value)}
        />
      )}
      {error ? (
        <p className="task-resolve__field-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="task-resolve__actions">
        {field.status === 'Inferred' && field.candidates[0] ? (
          <Button
            variant="outlined"
            disabled={saving}
            leadingIcon={<Sparkles size={15} strokeWidth={2} aria-hidden="true" />}
            onClick={() => onSave({ fieldId: field.fieldId, action: 'accept' })}
          >
            接受推断
          </Button>
        ) : null}
        <Button
          variant="outlined"
          disabled={saving}
          onClick={() => onSave({ fieldId: field.fieldId, action: 'keep_empty' })}
        >
          保持为空
        </Button>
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
