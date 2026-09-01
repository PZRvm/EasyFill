import { CheckCircle2, FileText } from 'lucide-react'
import styled from 'styled-components'

const Wrapper = styled.div`
  display: flex;
  align-items: center;
  gap: ${({ theme }) => theme.spacing.lg};
  padding-left: ${({ theme }) => theme.spacing.lg};
  border-left: 1px solid ${({ theme }) => theme.colors.border.subtle};

  .task-review__metric {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .task-review__metric-icon {
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.link};
  }

  .task-review__metric-value,
  .task-review__metric-label {
    margin: 0;
  }

  .task-review__metric-value {
    display: inline;
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .task-review__metric-label {
    display: inline;
    margin-left: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }
`

interface ReviewMetricsProps {
  writableCount: number
  sourceRate: number
}

// 审核指标是无状态展示组件，统计口径由页面入口统一计算。
export function ReviewMetrics({
  writableCount,
  sourceRate
}: ReviewMetricsProps): React.JSX.Element {
  return (
    <Wrapper aria-label="审核统计">
      <div className="task-review__metric">
        <span className="task-review__metric-icon" aria-hidden="true">
          <CheckCircle2 size={16} strokeWidth={2} />
        </span>
        <div>
          <p className="task-review__metric-value">{writableCount}</p>
          <p className="task-review__metric-label">可写入字段</p>
        </div>
      </div>
      <div className="task-review__metric">
        <span className="task-review__metric-icon" aria-hidden="true">
          <FileText size={16} strokeWidth={2} />
        </span>
        <div>
          <p className="task-review__metric-value">{sourceRate}%</p>
          <p className="task-review__metric-label">来源覆盖</p>
        </div>
      </div>
    </Wrapper>
  )
}
