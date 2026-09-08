import { Clock3, History } from 'lucide-react'
import styled from 'styled-components'
import type { FillTaskState, TaskArtifact } from '@shared/contracts/task'

interface TaskHistoryPanelProps {
  task: FillTaskState
  /** 版本历史【阶段 4，生成形态】：跨版本全部 markdown 产物；提供时渲染可切换的版本条目 */
  versionedArtifacts?: TaskArtifact[]
  selectedArtifactId?: string | null
  onSelectArtifact?: (artifactId: string) => void
}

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
  .task-history__empty,
  .task-history__versions-title,
  .task-history__versions-note {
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

  .task-history__versions {
    display: grid;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .task-history__versions-heading {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .task-history__versions-title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .task-history__versions-note {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-history__version-list {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
    gap: ${({ theme }) => theme.spacing.md};
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .task-history__version {
    display: grid;
    gap: ${({ theme }) => theme.spacing.xs};
    justify-items: start;
    padding: ${({ theme }) => theme.spacing.md};
    text-align: left;
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
    transition: background ${({ theme }) => theme.motion.fast};
  }

  .task-history__version:hover {
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .task-history__version:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-history__version--selected {
    border-color: ${({ theme }) => theme.colors.border.focus};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-history__version--selected:hover {
    background: ${({ theme }) => theme.colors.action.secondaryHover};
  }

  .task-history__version-title,
  .task-history__version-file,
  .task-history__version-time {
    margin: 0;
  }

  .task-history__version-title {
    color: ${({ theme }) => theme.colors.text.link};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-history__version-file {
    overflow: hidden;
    max-width: 100%;
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .task-history__version-time {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
  }
`

// 操作历史呈现 Main 登记的任务动作；生成形态额外渲染版本历史——跨版本全部
// markdown 产物条目，点击即切换页面选中产物（预览与导出共用同一选中 ID）。
export function TaskHistoryPanel({
  task,
  versionedArtifacts,
  selectedArtifactId = null,
  onSelectArtifact
}: TaskHistoryPanelProps): React.JSX.Element {
  const activities = task.activities ?? []
  const versions = versionedArtifacts ?? []

  return (
    <Wrapper as="section" aria-labelledby="activity-history-title">
      {versions.length > 0 ? (
        <div className="task-history__versions">
          <div className="task-history__versions-heading">
            <History size={18} strokeWidth={1.9} aria-hidden="true" />
            <h3 id="version-history-title" className="task-history__versions-title">
              版本历史
            </h3>
          </div>
          <p className="task-history__versions-note">
            每次重新执行都会生成新版本；点击条目切换所选产物版本，全部旧版本保留可查。
          </p>
          <ul className="task-history__version-list" aria-labelledby="version-history-title">
            {versions.map((artifact) => {
              const selected = artifact.artifactId === selectedArtifactId
              return (
                <li key={artifact.artifactId}>
                  <button
                    type="button"
                    className={`task-history__version${
                      selected ? ' task-history__version--selected' : ''
                    }`}
                    aria-pressed={selected}
                    aria-label={`查看版本 v${artifact.version} ${artifact.fileName}`}
                    onClick={() => onSelectArtifact?.(artifact.artifactId)}
                  >
                    <span className="task-history__version-title">版本 v{artifact.version}</span>
                    <span className="task-history__version-file" title={artifact.fileName}>
                      {artifact.fileName}
                    </span>
                    <time className="task-history__version-time" dateTime={artifact.createdAt}>
                      生成于 {new Date(artifact.createdAt).toLocaleString('zh-CN')}
                    </time>
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}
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
