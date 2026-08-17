import { LibraryBig } from 'lucide-react'
import styled from 'styled-components'
import type { FieldDecision } from '@shared/contracts/task'
import { Button } from '../../../components/Button/Button'

interface WritebackOptionsProps {
  fields: FieldDecision[]
  selectedFieldIds: string[]
  savedFieldIds: string[]
  saving: boolean
  message: string
  onChange: (fieldIds: string[]) => void
  onSubmit: () => void
}

const Wrapper = styled.div`
  overflow: hidden;
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.lg};
  background: ${({ theme }) => theme.colors.surface.raised};

  .writeback-options__header,
  .writeback-options__field,
  .writeback-options__actions {
    display: flex;
    align-items: center;
  }

  .writeback-options__header {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .writeback-options__title,
  .writeback-options__note,
  .writeback-options__field-label,
  .writeback-options__field-value,
  .writeback-options__field-source,
  .writeback-options__message {
    margin: 0;
  }

  .writeback-options__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .writeback-options__note,
  .writeback-options__field-source,
  .writeback-options__message {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .writeback-options__list {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.lg};
  }

  .writeback-options__field {
    align-items: flex-start;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.md};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
  }

  .writeback-options__field-label {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .writeback-options__field-value {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.link};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .writeback-options__field-source {
    margin-top: ${({ theme }) => theme.spacing.xs};
  }

  .writeback-options__actions {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.md};
    padding: 0 ${({ theme }) => theme.spacing.lg} ${({ theme }) => theme.spacing.lg};
  }
`

function getFieldSource(field: FieldDecision): string {
  const evidence =
    field.selectedCandidateIndex === undefined
      ? field.candidates.flatMap((candidate) => candidate.evidence)
      : (field.candidates[field.selectedCandidateIndex]?.evidence ?? [])
  if (evidence.length === 0) return field.userModified ? '本次用户输入' : '无外部来源'
  return evidence
    .map((item) => `${item.fileName ?? '本次审核'} · ${item.location ?? item.refId}`)
    .join('；')
}

// 回写项逐条选择并显式提交；AI 推断项由父页面控制为默认不选。
export function WritebackOptions({
  fields,
  selectedFieldIds,
  savedFieldIds,
  saving,
  message,
  onChange,
  onSubmit
}: WritebackOptionsProps): React.JSX.Element {
  function toggleField(fieldId: string): void {
    onChange(
      selectedFieldIds.includes(fieldId)
        ? selectedFieldIds.filter((item) => item !== fieldId)
        : [...selectedFieldIds, fieldId]
    )
  }

  return (
    <Wrapper>
      <section aria-labelledby="writeback-title">
        <header className="writeback-options__header">
          <div>
            <h2 id="writeback-title" className="writeback-options__title">
              本地知识回写
            </h2>
            <p className="writeback-options__note">逐项确认；AI 推断内容默认不回写。</p>
          </div>
          <LibraryBig size={19} strokeWidth={1.9} aria-hidden="true" />
        </header>
        <div className="writeback-options__list">
          {fields.map((field) => (
            <label className="writeback-options__field" key={field.fieldId}>
              <input
                type="checkbox"
                checked={selectedFieldIds.includes(field.fieldId)}
                disabled={saving}
                onChange={() => toggleField(field.fieldId)}
              />
              <span>
                <span className="writeback-options__field-label">{field.label}</span>
                <span className="writeback-options__field-value">{field.finalValue}</span>
                <span className="writeback-options__field-source">
                  来源：{getFieldSource(field)}
                </span>
              </span>
            </label>
          ))}
        </div>
        <div className="writeback-options__actions">
          <p className="writeback-options__message" role="status">
            {message ||
              (savedFieldIds.length > 0 ? `已回写 ${savedFieldIds.length} 项` : '尚未回写')}
          </p>
          <Button variant="outlined" isLoading={saving} loadingLabel="正在回写" onClick={onSubmit}>
            {selectedFieldIds.length === 0
              ? '确认跳过回写'
              : `确认回写 ${selectedFieldIds.length} 项`}
          </Button>
        </div>
      </section>
    </Wrapper>
  )
}
