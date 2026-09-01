import { Clock3 } from 'lucide-react'
import styled from 'styled-components'
import type { FillTaskState } from '@shared/contracts/task'

const Wrapper = styled.div`
  overflow: hidden;
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.md};
  background: ${({ theme }) => theme.colors.surface.raised};

  .task-history__header {
    padding: ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .task-history__heading {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .task-history__title,
  .task-history__item-title,
  .task-history__item-note,
  .task-history__empty {
    margin: 0;
  }

  .task-history__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .task-history__empty {
    padding: 0 ${({ theme }) => theme.spacing.lg} ${({ theme }) => theme.spacing.lg};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-history__list {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
    gap: ${({ theme }) => theme.spacing.lg};
    margin: 0;
    padding: ${({ theme }) => theme.spacing.lg};
    list-style: none;
  }

  .task-history__item {
    display: grid;
    gap: ${({ theme }) => theme.spacing.xs};
    align-content: start;
    padding-top: ${({ theme }) => theme.spacing.sm};
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .task-history__item-title {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-history__item-note {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
  }
`

// 操作历史呈现 Main 登记的任务动作；产物版本清单在导出面板中与导出动作相邻。
export function TaskHistoryPanel({ task }: { task: FillTaskState }): React.JSX.Element {
  const activities = task.activities ?? []

  return (
    <Wrapper as="section" aria-labelledby="activity-history-title">
      <header className="task-history__header">
        <div className="task-history__heading">
          <Clock3 size={18} strokeWidth={1.9} aria-hidden="true" />
          <h2 id="activity-history-title" className="task-history__title">
            操作记录
          </h2>
        </div>
      </header>
      {activities.length === 0 ? (
        <p className="task-history__empty">当前任务还没有登记操作记录。</p>
      ) : (
        <ol className="task-history__list">
          {activities.map((activity) => (
            <li className="task-history__item" key={activity.activityId}>
              <p className="task-history__item-title">{activity.summary}</p>
              <time className="task-history__item-note" dateTime={activity.createdAt}>
                {new Date(activity.createdAt).toLocaleString('zh-CN')}
              </time>
            </li>
          ))}
        </ol>
      )}
    </Wrapper>
  )
}
