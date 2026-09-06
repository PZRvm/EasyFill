import { EyeOff, Files, PencilLine } from 'lucide-react'
import styled from 'styled-components'
import type { FieldDecision, FillTaskState, SourceReference } from '@shared/contracts/task'
import { EmptyState } from '../../../components/EmptyState/EmptyState'
import { StatusBadge } from '../../../components/StatusBadge/StatusBadge'
import { isSensitiveField } from '../sensitive-fields'
import { getDecisionSources } from '../source-references'

export type ReviewFilter = 'all' | 'confirmed' | 'inferred' | 'conflict' | 'missing' | 'overwrite'

const filterOptions: ReadonlyArray<{ value: ReviewFilter; label: string }> = [
  { value: 'all', label: '全部字段' },
  { value: 'confirmed', label: '已确认' },
  { value: 'inferred', label: 'AI 推断' },
  { value: 'conflict', label: '冲突' },
  { value: 'missing', label: '缺失' },
  { value: 'overwrite', label: '已有值覆盖' }
]

const Wrapper = styled.div`
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.md};
  background: ${({ theme }) => theme.colors.surface.raised};

  .task-review__toolbar,
  .task-review__field-name,
  .task-review__source-button,
  .task-review__modified {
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
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.transparent};
  }

  .task-review__filter--active {
    color: ${({ theme }) => theme.colors.text.link};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-review__filter:hover:not(.task-review__filter--active) {
    color: ${({ theme }) => theme.colors.text.primary};
    background: ${({ theme }) => theme.colors.surface.default};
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

  .task-review__table {
    width: 100%;
    table-layout: fixed;
    border-collapse: collapse;
  }

  .task-review__table th,
  .task-review__table td {
    padding: ${({ theme }) => theme.spacing.md};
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
    align-items: baseline;
    gap: ${({ theme }) => theme.spacing.xs};
  }

  .task-review__field-label,
  .task-review__target-cell,
  .task-review__final-value,
  .task-review__empty-value,
  .task-review__modified {
    margin: 0;
  }

  .task-review__field-label {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    overflow-wrap: anywhere;
  }

  .task-review__required {
    color: ${({ theme }) => theme.colors.text.danger};
  }

  /* 敏感字段徽标【PRD §5.7】：仅提示不打码不阻断，保守关键词命中即展示 */
  .task-review__sensitive {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 0 ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.warning};
    border: 1px solid ${({ theme }) => theme.colors.text.warning};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.statusSurface.inferred};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
    white-space: nowrap;
  }

  .task-review__target-cell {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    overflow-wrap: anywhere;
  }

  .task-review__final-value {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
    overflow-wrap: anywhere;
  }

  .task-review__empty-value {
    color: ${({ theme }) => theme.colors.text.danger};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-review__modified {
    gap: ${({ theme }) => theme.spacing.xs};
    margin-top: ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.warning};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-review__source-button {
    max-width: 100%;
    align-items: flex-start;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: 0;
    color: ${({ theme }) => theme.colors.text.link};
    border: 0;
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
    text-align: left;
    overflow-wrap: anywhere;
  }

  .task-review__source-button:hover {
    color: ${({ theme }) => theme.colors.action.primaryHover};
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  .task-review__source-summary {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
    overflow-wrap: anywhere;
  }
`

interface ReviewFieldTableProps {
  task: FillTaskState
  filter: ReviewFilter
  onFilterChange: (filter: ReviewFilter) => void
  onOpenSources: (title: string, sources: SourceReference[]) => void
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
  if (filter === 'conflict') return field.status === 'Conflict'
  if (filter === 'missing') return field.status === 'Missing'
  return isOverwrite(task, field)
}

function getSourceSummary(sources: SourceReference[]): string {
  if (sources.length === 0) return ''
  if (sources.length === 1) return sources[0].fileName
  return `${sources[0].fileName} 等 ${sources.length} 份来源`
}

// 表格内部管理筛选呈现，筛选值仍由页面持有以保留明确的页面状态。
export function ReviewFieldTable({
  task,
  filter,
  onFilterChange,
  onOpenSources
}: ReviewFieldTableProps): React.JSX.Element {
  // 敏感字段恒显（PRD §5.7「始终可见」）：命中保守关键词的字段不参与任何筛选隐藏，
  // 即使不匹配当前筛选也保留行，保证用户在任何筛选视图下都能看到敏感字段徽标。
  const filteredFields = task.decisions.filter(
    (field) => isSensitiveField(field.label) || matchesFilter(task, field, filter)
  )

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
        <table className="task-review__table">
          <colgroup>
            <col style={{ width: '20%' }} />
            <col style={{ width: '14%' }} />
            <col style={{ width: '27%' }} />
            <col style={{ width: '17%' }} />
            <col style={{ width: '22%' }} />
          </colgroup>
          <thead>
            <tr>
              <th>字段</th>
              <th>目标单元格</th>
              <th>最终值</th>
              <th>处理状态</th>
              <th>来源摘要</th>
            </tr>
          </thead>
          <tbody>
            {filteredFields.map((field) => {
              const fieldSources = getDecisionSources(field)
              return (
                <tr key={field.fieldId}>
                  <td>
                    <div className="task-review__field-name">
                      <p className="task-review__field-label">{field.label}</p>
                      {field.required ? (
                        <span className="task-review__required" aria-label="必填">
                          *
                        </span>
                      ) : null}
                      {isSensitiveField(field.label) ? (
                        <span className="task-review__sensitive">
                          <EyeOff size={12} strokeWidth={2} aria-hidden="true" />
                          敏感字段
                        </span>
                      ) : null}
                    </div>
                  </td>
                  <td>
                    <p className="task-review__target-cell">
                      {getFieldPosition(task, field.fieldId)}
                    </p>
                  </td>
                  <td>
                    {field.finalValue?.trim() ? (
                      <>
                        <p className="task-review__final-value" title={field.finalValue}>
                          {field.finalValue}
                        </p>
                        {field.userModified ? (
                          <p className="task-review__modified">
                            <PencilLine size={13} strokeWidth={2} aria-hidden="true" />
                            人工修改
                          </p>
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
                    {fieldSources.length > 0 ? (
                      <button
                        className="task-review__source-button"
                        type="button"
                        onClick={() => onOpenSources(`${field.label} · 来源`, fieldSources)}
                      >
                        <Files size={14} strokeWidth={2} aria-hidden="true" />
                        {getSourceSummary(fieldSources)}
                      </button>
                    ) : (
                      <span
                        className={
                          field.userModified
                            ? 'task-review__source-summary'
                            : 'task-review__empty-value'
                        }
                      >
                        {field.userModified ? '人工填写，无直接来源' : '未提供来源'}
                      </span>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </Wrapper>
  )
}
