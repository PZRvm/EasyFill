import { CheckCircle2, CircleX, Crosshair, TriangleAlert } from 'lucide-react'
import styled from 'styled-components'
import type { FillReport } from '@shared/contracts/task'
import type { ValidationIssue } from '@shared/contracts/report'

// 校验问题面板【阶段 8 步骤 5】：消费报告 issues（五类规则真实输出），呈现
// 类型徽标（required/format/length/logic/write_consistency）+ severity 视觉区分
//（error=danger 色系、warning=warning 色系）+ 关联字段定位（点击回调由页面接线到
// 结果预览的字段明细行）。空态保持诚实：检不出问题就如实说"未发现…"。
interface ValidationIssuesProps {
  issues: FillReport['issues']
  /** 字段决策清单：解析 issue.fieldId → 可读字段名（同时是定位按钮出现的前提）。 */
  fields: FillReport['fields']
  /** 点击"定位字段"时回调（页面负责切换预览 Tab 并滚动到对应行）。 */
  onLocateField?: (fieldId: string) => void
}

// 五类类型徽标文案：与 validationIssueSchema 的 type 枚举一一对应。
const ISSUE_TYPE_LABELS: Record<ValidationIssue['type'], string> = {
  required: '必填',
  format: '格式',
  length: '长度',
  logic: '逻辑',
  write_consistency: '写入一致性'
}

const Wrapper = styled.div`
  overflow: hidden;
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.lg};
  background: ${({ theme }) => theme.colors.surface.raised};

  .validation-issues__header {
    padding: ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .validation-issues__title,
  .validation-issues__note,
  .validation-issues__message {
    margin: 0;
  }

  .validation-issues__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .validation-issues__note {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
  }

  .validation-issues__list {
    display: grid;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
  }

  .validation-issues__item {
    display: flex;
    align-items: flex-start;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.md};
    border-left: 3px solid ${({ theme }) => theme.colors.text.warning};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.warning};
  }

  /* severity 视觉区分：error 用 danger 色系（含错误图标），warning 保持 warning 色系。 */
  .validation-issues__item--error {
    border-left-color: ${({ theme }) => theme.colors.text.danger};
    background: ${({ theme }) => theme.colors.surface.danger};
  }

  .validation-issues__icon {
    flex: 0 0 auto;
    margin-top: 1px;
    color: ${({ theme }) => theme.colors.text.warning};
  }

  .validation-issues__item--error .validation-issues__icon {
    color: ${({ theme }) => theme.colors.text.danger};
  }

  .validation-issues__body {
    display: grid;
    gap: ${({ theme }) => theme.spacing.xs};
    min-width: 0;
  }

  .validation-issues__badges {
    display: flex;
    flex-wrap: wrap;
    gap: ${({ theme }) => theme.spacing.xs};
  }

  .validation-issues__type,
  .validation-issues__severity {
    padding: 2px ${({ theme }) => theme.spacing.sm};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    border-radius: ${({ theme }) => theme.radii.sm};
  }

  .validation-issues__type {
    color: ${({ theme }) => theme.colors.text.secondary};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .validation-issues__severity {
    color: ${({ theme }) => theme.colors.text.warning};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .validation-issues__item--error .validation-issues__severity {
    color: ${({ theme }) => theme.colors.text.danger};
  }

  .validation-issues__message {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .validation-issues__locate {
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.xs};
    width: fit-content;
    padding: 2px ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.link};
    border: 0;
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    transition: color ${({ theme }) => theme.motion.fast};
  }

  .validation-issues__locate:hover {
    color: ${({ theme }) => theme.colors.action.primaryHover};
  }

  .validation-issues__locate:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }
`

// 校验问题组件统一处理"无问题"和问题列表两种报告状态：列表项带类型/严重度徽标，
// 可定位字段附带跳转按钮（无 fieldId 或字段不可解析时如实不提供定位）。
export function ValidationIssues({
  issues,
  fields,
  onLocateField
}: ValidationIssuesProps): React.JSX.Element {
  const errorCount = issues.filter((issue) => issue.severity === 'error').length
  const warningCount = issues.length - errorCount

  return (
    <Wrapper>
      <section aria-labelledby="result-issues-title">
        <header className="validation-issues__header">
          <h2 id="result-issues-title" className="validation-issues__title">
            校验问题
          </h2>
          <p className="validation-issues__note">
            共 {issues.length} 条：错误 {errorCount} · 警告 {warningCount}
          </p>
        </header>
        <div className="validation-issues__list">
          {issues.length === 0 ? (
            <div className="validation-issues__item">
              <CheckCircle2
                size={16}
                strokeWidth={2}
                aria-hidden="true"
                className="validation-issues__icon"
              />
              <p className="validation-issues__message">
                未发现必填、格式、长度、逻辑或写入一致性校验问题。
              </p>
            </div>
          ) : (
            issues.map((issue) => {
              const fieldId = issue.fieldId
              const label = fieldId
                ? fields.find((field) => field.fieldId === fieldId)?.label
                : undefined
              return (
                <div
                  className={`validation-issues__item${
                    issue.severity === 'error' ? ' validation-issues__item--error' : ''
                  }`}
                  key={`${issue.fieldId ?? 'no-field'}-${issue.type}-${issue.message}`}
                >
                  {issue.severity === 'error' ? (
                    <CircleX
                      size={16}
                      strokeWidth={2}
                      aria-hidden="true"
                      className="validation-issues__icon"
                    />
                  ) : (
                    <TriangleAlert
                      size={16}
                      strokeWidth={2}
                      aria-hidden="true"
                      className="validation-issues__icon"
                    />
                  )}
                  <div className="validation-issues__body">
                    <span className="validation-issues__badges">
                      <span className="validation-issues__type">
                        {ISSUE_TYPE_LABELS[issue.type]}
                      </span>
                      <span className="validation-issues__severity">
                        {issue.severity === 'error' ? '错误' : '警告'}
                      </span>
                    </span>
                    <p className="validation-issues__message">{issue.message}</p>
                    {fieldId && label && onLocateField ? (
                      <button
                        type="button"
                        className="validation-issues__locate"
                        aria-label={`定位字段 ${label}`}
                        onClick={() => onLocateField(fieldId)}
                      >
                        <Crosshair size={14} strokeWidth={2} aria-hidden="true" />
                        定位：{label}
                      </button>
                    ) : null}
                  </div>
                </div>
              )
            })
          )}
        </div>
      </section>
    </Wrapper>
  )
}
