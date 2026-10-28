import { GitCompareArrows, History, Layers } from 'lucide-react'
import styled from 'styled-components'
import type { TaskVersionSummary } from '@shared/contracts/task'

// 版本查询面板【阶段 8 步骤 6】：消费 tasks.listVersions 的版本摘要，呈现任务的
// 分析版本选择器——每行标注版本号 / 版本说明（004 起，产生该版本的输入变化；
// 旧数据无说明时省略）/ 创建时间 / 该版本产物数 / 提示词摘要，当前
// 活动版本带"当前版本"标记且不提供动作（页面主区已呈现其完整结果）；历史版本行
// 提供"查看该版本"（只读详情）与"与当前版本对比"（两版本对比）两个只读入口。
// 填表与生成任务共用本面板（对比形态由页面按 taskType 分叉）。

interface VersionHistoryPanelProps {
  /** listVersions 返回的版本摘要（仓储按版本号降序，最新在前）。 */
  versions: readonly TaskVersionSummary[]
  /** 任务当前活动版本号：对应行标记"当前版本"并禁用查看/对比动作。 */
  activeVersion?: number
  /** 正在查看的历史版本号（null = 当前版本态）：对应行带"正在查看"标记。 */
  viewingVersion?: number | null
  onViewVersion: (version: number) => void
  onCompareVersion: (version: number) => void
}

const Wrapper = styled.div`
  overflow: hidden;
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.md};
  background: ${({ theme }) => theme.colors.surface.raised};

  .version-history__header,
  .version-history__heading,
  .version-history__row,
  .version-history__row-main,
  .version-history__actions {
    display: flex;
    align-items: center;
  }

  .version-history__header {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .version-history__heading {
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .version-history__title,
  .version-history__note,
  .version-history__row-title,
  .version-history__row-reason,
  .version-history__row-meta,
  .version-history__row-prompt,
  .version-history__current,
  .version-history__viewing {
    margin: 0;
  }

  .version-history__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .version-history__note {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .version-history__list {
    display: grid;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .version-history__row {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.md} ${({ theme }) => theme.spacing.lg};
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .version-history__row:first-child {
    border-top: 0;
  }

  /* 正在查看的历史版本行：焦点色左边条 + 已选底色，与页面"正在查看历史版本"态呼应。 */
  .version-history__row--viewing {
    border-left: 3px solid ${({ theme }) => theme.colors.border.focus};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .version-history__row-main {
    flex: 1 1 auto;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .version-history__row-icon {
    width: 34px;
    height: 34px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .version-history__row-body {
    min-width: 0;
    display: grid;
    gap: 2px;
  }

  .version-history__row-title {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .version-history__current,
  .version-history__viewing {
    padding: 1px ${({ theme }) => theme.spacing.xs};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    border-radius: ${({ theme }) => theme.radii.sm};
  }

  .version-history__current {
    color: ${({ theme }) => theme.colors.text.link};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .version-history__viewing {
    color: ${({ theme }) => theme.colors.text.warning};
    background: ${({ theme }) => theme.colors.surface.warning};
  }

  .version-history__row-meta {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
  }

  /* 版本说明：比标题弱一档的主体色，与提示词摘要同字号但颜色更实，区分"原因"与"内容"。 */
  .version-history__row-reason {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .version-history__row-prompt {
    overflow: hidden;
    max-width: 72ch;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .version-history__actions {
    flex: 0 0 auto;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .version-history__action {
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.xs};
    padding: ${({ theme }) => theme.spacing.xs} ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.link};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    transition: color ${({ theme }) => theme.motion.fast};
  }

  .version-history__action:hover {
    color: ${({ theme }) => theme.colors.action.primaryHover};
  }

  .version-history__action:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }
`

// 纯展示组件：数据获取与查看/对比状态的编排都在结果页 index.tsx。
export function VersionHistoryPanel({
  versions,
  activeVersion,
  viewingVersion = null,
  onViewVersion,
  onCompareVersion
}: VersionHistoryPanelProps): React.JSX.Element {
  return (
    <Wrapper as="section" aria-labelledby="version-history-title">
      <header className="version-history__header">
        <div>
          <div className="version-history__heading">
            <History size={18} strokeWidth={1.9} aria-hidden="true" />
            {/* 标题避开 ReportContextPanel 的"分析版本"小节名（同一页面共存）。 */}
            <h2 id="version-history-title" className="version-history__title">
              版本记录
            </h2>
          </div>
          <p className="version-history__note">
            每次修改文件集合或提示词都会产生新分析版本；历史版本只读可查，可与当前版本对比。
          </p>
        </div>
        <GitCompareArrows size={20} strokeWidth={1.9} aria-hidden="true" />
      </header>
      <ul className="version-history__list" aria-labelledby="version-history-title">
        {versions.map((version) => {
          const isCurrent = version.analysisVersion === activeVersion
          const isViewing = version.analysisVersion === viewingVersion
          return (
            <li
              key={version.analysisVersion}
              className={`version-history__row${isViewing ? ' version-history__row--viewing' : ''}`}
            >
              <div className="version-history__row-main">
                <span className="version-history__row-icon" aria-hidden="true">
                  <Layers size={16} strokeWidth={1.9} />
                </span>
                <div className="version-history__row-body">
                  <p className="version-history__row-title">
                    版本 v{version.analysisVersion}
                    {isCurrent ? <span className="version-history__current">当前版本</span> : null}
                    {isViewing ? <span className="version-history__viewing">正在查看</span> : null}
                  </p>
                  {/* 版本说明（004 起）：标注产生该版本的输入变化；旧数据无说明时省略。 */}
                  {version.reason ? (
                    <p className="version-history__row-reason">{version.reason}</p>
                  ) : null}
                  <p className="version-history__row-meta">
                    创建于 {new Date(version.createdAt).toLocaleString('zh-CN')} · 产物{' '}
                    {version.artifactCount} 个
                  </p>
                  {version.promptSnippet ? (
                    <p
                      className="version-history__row-prompt"
                      title={version.promptSnippet}
                    >{`提示词：${version.promptSnippet}`}</p>
                  ) : null}
                </div>
              </div>
              {/* 当前版本即页面主区呈现的结果，无需查看/对比自身；动作仅历史版本提供。 */}
              {!isCurrent ? (
                <div className="version-history__actions">
                  <button
                    type="button"
                    className="version-history__action"
                    aria-label={`查看历史版本 v${version.analysisVersion}`}
                    onClick={() => onViewVersion(version.analysisVersion)}
                  >
                    <History size={14} strokeWidth={2} aria-hidden="true" />
                    查看该版本
                  </button>
                  <button
                    type="button"
                    className="version-history__action"
                    aria-label={`与当前版本对比 v${version.analysisVersion}`}
                    onClick={() => onCompareVersion(version.analysisVersion)}
                  >
                    <GitCompareArrows size={14} strokeWidth={2} aria-hidden="true" />
                    与当前版本对比
                  </button>
                </div>
              ) : null}
            </li>
          )
        })}
      </ul>
    </Wrapper>
  )
}
