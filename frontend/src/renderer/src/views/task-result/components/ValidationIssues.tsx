import { CheckCircle2, TriangleAlert } from 'lucide-react'
import styled from 'styled-components'
import type { FillReport } from '@shared/contracts/task'

interface ValidationIssuesProps {
  issues: FillReport['issues']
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
    color: ${({ theme }) => theme.colors.text.warning};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.warning};
  }

  .validation-issues__message {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }
`

// 校验问题组件统一处理“无问题”和问题列表两种报告状态。
export function ValidationIssues({ issues }: ValidationIssuesProps): React.JSX.Element {
  return (
    <Wrapper>
      <section aria-labelledby="result-issues-title">
        <header className="validation-issues__header">
          <h2 id="result-issues-title" className="validation-issues__title">
            校验问题
          </h2>
          <p className="validation-issues__note">{issues.length} 条提示</p>
        </header>
        <div className="validation-issues__list">
          {issues.length === 0 ? (
            <div className="validation-issues__item">
              <CheckCircle2 size={16} strokeWidth={2} aria-hidden="true" />
              <p className="validation-issues__message">未发现格式、长度或必填校验问题。</p>
            </div>
          ) : (
            issues.map((issue) => (
              <div className="validation-issues__item" key={`${issue.fieldId}-${issue.message}`}>
                <TriangleAlert size={16} strokeWidth={2} aria-hidden="true" />
                <p className="validation-issues__message">{issue.message}</p>
              </div>
            ))
          )}
        </div>
      </section>
    </Wrapper>
  )
}
