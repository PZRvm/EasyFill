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
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: ${({ theme }) => theme.spacing.md};

  .task-summary__card {
    display: grid;
    grid-template-columns: 42px 1fr;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .task-summary__icon {
    width: 42px;
    height: 42px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-summary__value,
  .task-summary__label {
    margin: 0;
  }

  .task-summary__value {
    font-size: ${({ theme }) => theme.typography.sizeLg};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .task-summary__label {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  @media (max-width: 1040px) {
    grid-template-columns: repeat(2, minmax(0, 1fr));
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
        <article className="task-summary__card" key={card.label}>
          <span className="task-summary__icon" aria-hidden="true">
            <card.icon size={20} strokeWidth={1.9} />
          </span>
          <div>
            <p className="task-summary__value">{card.value}</p>
            <p className="task-summary__label">{card.label}</p>
          </div>
        </article>
      ))}
    </Wrapper>
  )
}
