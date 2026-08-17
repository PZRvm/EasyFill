import { ExternalLink, FileCheck2 } from 'lucide-react'
import styled from 'styled-components'
import type { Evidence, FieldDecision, FillTaskState } from '@shared/contracts/task'
import { EmptyState } from '../../../components/EmptyState/EmptyState'
import { StatusBadge } from '../../../components/StatusBadge/StatusBadge'

export type ReviewFilter = 'all' | 'confirmed' | 'inferred' | 'missing' | 'overwrite'

const filterOptions: ReadonlyArray<{ value: ReviewFilter; label: string }> = [
  { value: 'all', label: '全部字段' },
  { value: 'confirmed', label: '已确认' },
  { value: 'inferred', label: 'AI 推断' },
  { value: 'missing', label: '仍缺失' },
  { value: 'overwrite', label: '已有值覆盖' }
]

const Wrapper = styled.div`
  overflow: hidden;
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.lg};
  background: ${({ theme }) => theme.colors.surface.raised};

  .task-review__toolbar,
  .task-review__field-name,
  .task-review__source-button {
    display: flex;
    align-items: center;
  }

  .task-review__toolbar {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.md} ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .task-review__filters {
    display: flex;
    flex-wrap: wrap;
    gap: ${({ theme }) => theme.spacing.xs};
  }

  .task-review__filter {
    min-height: 34px;
    padding: 0 ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.secondary};
    border: 0;
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.transparent};
  }

  .task-review__filter--active {
    color: ${({ theme }) => theme.colors.text.link};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-review__filter:focus-visible,
  .task-review__source-button:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-review__count {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-review__table-wrap {
    overflow-x: auto;
  }

  .task-review__table {
    width: 100%;
    min-width: 820px;
    border-collapse: collapse;
  }

  .task-review__table th,
  .task-review__table td {
    padding: ${({ theme }) => theme.spacing.md} ${({ theme }) => theme.spacing.lg};
    text-align: left;
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
    vertical-align: middle;
  }

  .task-review__table th {
    color: ${({ theme }) => theme.colors.text.secondary};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-review__field-name {
    gap: ${({ theme }) => theme.spacing.md};
  }

  .task-review__field-icon {
    width: 34px;
    height: 34px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-review__field-label,
  .task-review__field-position,
  .task-review__final-value,
  .task-review__empty-value,
  .task-review__modified {
    margin: 0;
  }

  .task-review__field-label {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-review__field-position {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-review__final-value {
    max-width: 300px;
    overflow: hidden;
    font-size: ${({ theme }) => theme.typography.sizeSm};
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .task-review__empty-value {
    color: ${({ theme }) => theme.colors.text.danger};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-review__modified {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.warning};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-review__source-button {
    gap: ${({ theme }) => theme.spacing.sm};
    padding: 0;
    color: ${({ theme }) => theme.colors.text.link};
    border: 0;
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }
`

interface ReviewFieldTableProps {
  task: FillTaskState
  filter: ReviewFilter
  onFilterChange: (filter: ReviewFilter) => void
  onOpenEvidence: (title: string, evidence: Evidence[]) => void
}

function getFieldPosition(task: FillTaskState, fieldId: string): string {
  const schemaField = task.formSchema?.fields.find((field) => field.id === fieldId)
  return schemaField ? `${schemaField.sheet}!${schemaField.targetRange}` : '位置待确认'
}

function isOverwrite(task: FillTaskState, field: FieldDecision): boolean {
  const schemaField = task.formSchema?.fields.find((item) => item.id === field.fieldId)
  return Boolean(
    schemaField?.existingValue && field.finalValue && schemaField.existingValue !== field.finalValue
  )
}

function matchesFilter(task: FillTaskState, field: FieldDecision, filter: ReviewFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'confirmed') return field.status === 'Confirmed'
  if (filter === 'inferred') return field.status === 'Inferred'
  if (filter === 'missing') return !field.finalValue?.trim()
  return isOverwrite(task, field)
}

function getEvidence(field: FieldDecision): Evidence[] {
  if (field.selectedCandidateIndex !== undefined) {
    return field.candidates[field.selectedCandidateIndex]?.evidence ?? []
  }
  return field.candidates.flatMap((candidate) => candidate.evidence)
}

// 表格内部管理筛选呈现，筛选值仍由页面持有以保留明确的页面状态。
export function ReviewFieldTable({
  task,
  filter,
  onFilterChange,
  onOpenEvidence
}: ReviewFieldTableProps): React.JSX.Element {
  const filteredFields = task.decisions.filter((field) => matchesFilter(task, field, filter))

  return (
    <Wrapper as="section" aria-label="字段审核表">
      <div className="task-review__toolbar">
        <div className="task-review__filters" role="group" aria-label="字段筛选">
          {filterOptions.map((option) => (
            <button
              className={`task-review__filter${
                filter === option.value ? ' task-review__filter--active' : ''
              }`}
              type="button"
              key={option.value}
              aria-pressed={filter === option.value}
              onClick={() => onFilterChange(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
        <span className="task-review__count">{filteredFields.length} 个字段</span>
      </div>

      {filteredFields.length === 0 ? (
        <EmptyState title="没有匹配字段" description="切换筛选条件查看其他填写结果。" />
      ) : (
        <div className="task-review__table-wrap">
          <table className="task-review__table">
            <thead>
              <tr>
                <th>字段</th>
                <th>最终值</th>
                <th>状态</th>
                <th>来源</th>
              </tr>
            </thead>
            <tbody>
              {filteredFields.map((field) => {
                const fieldEvidence = getEvidence(field)
                return (
                  <tr key={field.fieldId}>
                    <td>
                      <div className="task-review__field-name">
                        <span className="task-review__field-icon" aria-hidden="true">
                          <FileCheck2 size={17} strokeWidth={1.9} />
                        </span>
                        <div>
                          <p className="task-review__field-label">{field.label}</p>
                          <p className="task-review__field-position">
                            {getFieldPosition(task, field.fieldId)}
                          </p>
                        </div>
                      </div>
                    </td>
                    <td>
                      {field.finalValue?.trim() ? (
                        <>
                          <p className="task-review__final-value" title={field.finalValue}>
                            {field.finalValue}
                          </p>
                          {field.userModified ? (
                            <p className="task-review__modified">人工修改</p>
                          ) : null}
                        </>
                      ) : (
                        <p className="task-review__empty-value">保持为空</p>
                      )}
                    </td>
                    <td>
                      <StatusBadge status={field.status} />
                    </td>
                    <td>
                      {fieldEvidence.length > 0 ? (
                        <button
                          className="task-review__source-button"
                          type="button"
                          onClick={() => onOpenEvidence(`${field.label} · 来源`, fieldEvidence)}
                        >
                          <ExternalLink size={14} strokeWidth={2} aria-hidden="true" />
                          {fieldEvidence.length} 条证据
                        </button>
                      ) : (
                        <span className="task-review__empty-value">无来源</span>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </Wrapper>
  )
}
