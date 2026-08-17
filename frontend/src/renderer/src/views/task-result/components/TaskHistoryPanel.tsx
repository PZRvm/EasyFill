import { Clock3, Files } from 'lucide-react'
import styled from 'styled-components'
import type { FillTaskState } from '@shared/contracts/task'

const Wrapper = styled.div`
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: ${({ theme }) => theme.spacing.lg};

  .task-history__card {
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .task-history__title,
  .task-history__item-title,
  .task-history__item-note {
    margin: 0;
  }

  .task-history__heading {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .task-history__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .task-history__list {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    margin: ${({ theme }) => theme.spacing.md} 0 0;
    padding: 0;
    list-style: none;
  }

  .task-history__item {
    padding-top: ${({ theme }) => theme.spacing.sm};
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .task-history__item-title {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-history__item-note {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  @media (max-width: 820px) {
    grid-template-columns: 1fr;
  }
`

// 版本和操作记录共同构成任务历史壳，后续接入数据库时可直接替换数据源。
export function TaskHistoryPanel({ task }: { task: FillTaskState }): React.JSX.Element {
  const artifacts = task.artifacts ?? []
  const activities = task.activities ?? []

  return (
    <Wrapper>
      <section className="task-history__card" aria-labelledby="artifact-history-title">
        <div className="task-history__heading">
          <Files size={18} strokeWidth={1.9} aria-hidden="true" />
          <h2 id="artifact-history-title" className="task-history__title">
            结果文件版本
          </h2>
        </div>
        <ol className="task-history__list">
          <li className="task-history__item">
            <p className="task-history__item-title">原始模板 · {task.originalFileName}</p>
            <p className="task-history__item-note">原文件始终保留，结果文件按版本另存</p>
          </li>
          {artifacts.map((artifact) => (
            <li className="task-history__item" key={artifact.artifactId}>
              <p className="task-history__item-title">
                v{artifact.version} · {artifact.fileName}
              </p>
              <p className="task-history__item-note">
                {new Date(artifact.createdAt).toLocaleString('zh-CN')}
              </p>
            </li>
          ))}
        </ol>
      </section>
      <section className="task-history__card" aria-labelledby="activity-history-title">
        <div className="task-history__heading">
          <Clock3 size={18} strokeWidth={1.9} aria-hidden="true" />
          <h2 id="activity-history-title" className="task-history__title">
            操作记录
          </h2>
        </div>
        <ol className="task-history__list">
          {activities.map((activity) => (
            <li className="task-history__item" key={activity.activityId}>
              <p className="task-history__item-title">{activity.summary}</p>
              <p className="task-history__item-note">
                {new Date(activity.createdAt).toLocaleString('zh-CN')}
              </p>
            </li>
          ))}
        </ol>
      </section>
    </Wrapper>
  )
}
