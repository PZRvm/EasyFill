import { ExternalLink } from 'lucide-react'
import styled from 'styled-components'
import type { FieldDecision } from '@shared/contracts/task'

const Wrapper = styled.div`
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: ${({ theme }) => theme.spacing.md};

  .task-resolve__candidate {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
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

  @media (max-width: 880px) {
    grid-template-columns: 1fr;
  }
`

interface CandidateOptionsProps {
  field: FieldDecision
  saving: boolean
  onSelect: (candidateIndex: number) => void
  onOpenEvidence: (title: string, evidence: FieldDecision['candidates'][number]['evidence']) => void
}

// 冲突候选区只负责展示来源并回传选择，不持有跨字段的保存状态。
export function CandidateOptions({
  field,
  saving,
  onSelect,
  onOpenEvidence
}: CandidateOptionsProps): React.JSX.Element {
  return (
    <Wrapper>
      {field.candidates.map((candidate, index) => {
        const selected = field.selectedCandidateIndex === index && !field.requiresReview
        return (
          <div
            className={`task-resolve__candidate${
              selected ? ' task-resolve__candidate--selected' : ''
            }`}
            key={`${field.fieldId}-${candidate.value}`}
          >
            <div className="task-resolve__candidate-header">
              <label className="task-resolve__candidate-select">
                <input
                  type="radio"
                  name={`candidate-${field.fieldId}`}
                  checked={selected}
                  disabled={saving}
                  onChange={() => onSelect(index)}
                />
                <span className="task-resolve__candidate-value">{candidate.value}</span>
              </label>
              <span className="task-resolve__candidate-confidence">
                {candidate.confidence
                  ? `${Math.round(candidate.confidence * 100)}% 可信度`
                  : '来源候选'}
              </span>
            </div>
            <button
              className="task-resolve__source-button"
              type="button"
              onClick={() => onOpenEvidence(`${field.label} · 候选来源`, candidate.evidence)}
            >
              <ExternalLink size={14} strokeWidth={2} aria-hidden="true" />
              查看来源
            </button>
          </div>
        )
      })}
    </Wrapper>
  )
}
