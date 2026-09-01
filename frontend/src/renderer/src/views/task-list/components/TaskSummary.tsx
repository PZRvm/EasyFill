import { CircleCheck, Clock3, FileClock, ListChecks, type LucideIcon } from 'lucide-react'
import styled from 'styled-components'

interface TaskSummaryProps {
  total: number
  active: number
  pending: number
  completed: number
}

interface SummaryCard {
  label: string
  value: number
  icon: LucideIcon
}

const Wrapper = styled.div`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: ${({ theme }) => theme.spacing.lg};
  min-height: 44px;
  padding: 0 ${({ theme }) => theme.spacing.lg};
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.md};
  background: ${({ theme }) => theme.colors.surface.raised};

  .task-summary__item {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .task-summary__icon {
    color: ${({ theme }) => theme.colors.text.link};
  }

  .task-summary__value,
  .task-summary__label {
    margin: 0;
  }

  .task-summary__value {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightBold};
    font-variant-numeric: tabular-nums;
  }

  .task-summary__label {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }
`

// 统计区只呈现页面已经计算好的数量，避免在展示组件中重复解释任务状态。
export function TaskSummary({
  total,
  active,
  pending,
  completed
}: TaskSummaryProps): React.JSX.Element {
  const cards: SummaryCard[] = [
    { label: '全部任务', value: total, icon: ListChecks },
    { label: '进行中', value: active, icon: FileClock },
    { label: '等待处理', value: pending, icon: Clock3 },
    { label: '已完成', value: completed, icon: CircleCheck }
  ]

  return (
    <Wrapper as="section" aria-label="任务统计">
      {cards.map((card) => (
        <div className="task-summary__item" key={card.label}>
          <span className="task-summary__icon" aria-hidden="true">
            <card.icon size={16} strokeWidth={2} />
          </span>
          <p className="task-summary__label">{card.label}</p>
          <p className="task-summary__value">{card.value}</p>
        </div>
      ))}
    </Wrapper>
  )
}
