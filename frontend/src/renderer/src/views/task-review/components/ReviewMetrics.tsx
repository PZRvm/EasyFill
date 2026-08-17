import { CheckCircle2, FileText } from 'lucide-react'
import styled from 'styled-components'

const Wrapper = styled.div`
  display: flex;
  align-items: center;
  gap: ${({ theme }) => theme.spacing.md};

  .task-review__metric {
    min-width: 132px;
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.md};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .task-review__metric-icon {
    width: 36px;
    height: 36px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-review__metric-value,
  .task-review__metric-label {
    margin: 0;
  }

  .task-review__metric-value {
    font-size: ${({ theme }) => theme.typography.sizeMd};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .task-review__metric-label {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  @media (max-width: 1040px) {
    flex-wrap: wrap;
  }
`

interface ReviewMetricsProps {
  writableCount: number
  evidenceRate: number
}

// 审核指标是无状态展示组件，统计口径由页面入口统一计算。
export function ReviewMetrics({
  writableCount,
  evidenceRate
}: ReviewMetricsProps): React.JSX.Element {
  return (
    <Wrapper aria-label="审核统计">
      <div className="task-review__metric">
        <span className="task-review__metric-icon" aria-hidden="true">
          <CheckCircle2 size={18} strokeWidth={2} />
        </span>
        <div>
          <p className="task-review__metric-value">{writableCount}</p>
          <p className="task-review__metric-label">可写入字段</p>
        </div>
      </div>
      <div className="task-review__metric">
        <span className="task-review__metric-icon" aria-hidden="true">
          <FileText size={18} strokeWidth={2} />
        </span>
        <div>
          <p className="task-review__metric-value">{evidenceRate}%</p>
          <p className="task-review__metric-label">证据覆盖</p>
        </div>
      </div>
    </Wrapper>
  )
}
