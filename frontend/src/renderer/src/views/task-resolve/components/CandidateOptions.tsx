import { Files } from 'lucide-react'
import styled from 'styled-components'
import type { FieldDecision, SourceReference } from '@shared/contracts/task'

const Wrapper = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: ${({ theme }) => theme.spacing.md};

  .task-resolve__candidate {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
    transition:
      border-color ${({ theme }) => theme.motion.fast},
      background ${({ theme }) => theme.motion.fast};
  }

  .task-resolve__candidate--selected {
    border-color: ${({ theme }) => theme.colors.border.focus};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-resolve__candidate:focus-within,
  .task-resolve__source-button:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-resolve__candidate-header,
  .task-resolve__candidate-select,
  .task-resolve__source-button {
    display: flex;
    align-items: center;
  }

  .task-resolve__candidate-header {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .task-resolve__candidate-select {
    gap: ${({ theme }) => theme.spacing.sm};
    cursor: pointer;
  }

  .task-resolve__candidate-value,
  .task-resolve__candidate-confidence {
    margin: 0;
  }

  .task-resolve__candidate-value {
    overflow-wrap: anywhere;
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-resolve__candidate-confidence {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-resolve__source-button {
    width: fit-content;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: 0;
    color: ${({ theme }) => theme.colors.text.link};
    border: 0;
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-resolve__source-button:hover:not(:disabled) {
    color: ${({ theme }) => theme.colors.action.primaryHover};
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  .task-resolve__source-button:disabled,
  .task-resolve__source-missing {
    color: ${({ theme }) => theme.colors.text.danger};
  }

  .task-resolve__source-missing {
    margin: 0;
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }
`

interface CandidateOptionsProps {
  field: FieldDecision
  saving: boolean
  onSelect: (candidateIndex: number) => void
  onOpenSources: (title: string, sources: SourceReference[]) => void
}

// 冲突候选严格使用 alternatives；旧 candidates/evidence 只留在兼容契约中，不参与现行 UI。
export function CandidateOptions({
  field,
  saving,
  onSelect,
  onOpenSources
}: CandidateOptionsProps): React.JSX.Element {
  const alternatives = field.alternatives ?? []

  if (alternatives.length === 0) {
    return (
      <Wrapper>
        <p className="task-resolve__source-missing" role="alert">
          模型没有返回可审核的冲突候选，请改为手动填写。
        </p>
      </Wrapper>
    )
  }

  return (
    <Wrapper>
      {alternatives.map((alternative, index) => {
        const selected = field.selectedAlternativeIndex === index && !field.requiresReview
        return (
          <div
            className={`task-resolve__candidate${
              selected ? ' task-resolve__candidate--selected' : ''
            }`}
            key={`${field.fieldId}-${alternative.value}-${index}`}
          >
            <div className="task-resolve__candidate-header">
              <label className="task-resolve__candidate-select">
                <input
                  type="radio"
                  name={`candidate-${field.fieldId}`}
                  checked={selected}
                  disabled={saving || alternative.sources.length === 0}
                  onChange={() => onSelect(index)}
                />
                <span className="task-resolve__candidate-value">{alternative.value}</span>
              </label>
              <span className="task-resolve__candidate-confidence">候选 {index + 1}</span>
            </div>
            {alternative.sources.length > 0 ? (
              <button
                className="task-resolve__source-button"
                type="button"
                onClick={() =>
                  onOpenSources(
                    `${field.label} · “${alternative.value}”的来源`,
                    alternative.sources
                  )
                }
              >
                <Files size={14} strokeWidth={2} aria-hidden="true" />
                查看“{alternative.value}”的 {alternative.sources.length} 条来源
              </button>
            ) : (
              <p className="task-resolve__source-missing" role="alert">
                该候选缺少来源，不能作为可信选择
              </p>
            )}
          </div>
        )
      })}
    </Wrapper>
  )
}
