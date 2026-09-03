import { FileText, Info, LibraryBig, LoaderCircle, Trash2 } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import styled from 'styled-components'
import type { TaskFile, TaskFileStatus } from '@shared/contracts/task'
import { formatBytes } from '../../features/format'
import { fileStatusIcons, fileStatusLabels } from './file-status'

// 统一来源文件行【阶段 4 步骤 10，PRD §5.15 / §13】：任务创建页（含重新执行编辑态
// 的 resume 形态）与任务结果页共用的来源材料行，集中承载资料库删除韧性的三态：
// 1. 正常回链：libraryOrigin 存在且 deleted=false → "来自资料库"徽标（条目名），
//    点击经应用内导航跳转 /library/:entryId 条目详情页；
// 2. 条目已删：deleted=true → 提示条（§13 原文"该文件的原资料库条目已删除，任务中
//    的副本不受影响。"），不渲染跳转、不阻塞任何操作（副本语义，删除不影响任务文件）；
// 3. 副本缺失：status='failed' 且 error.code='FILE_MISSING' → 行级错误态（错误信息 +
//    引导"请移除后重新选择文件"），只降级为文件级提示，页面不崩溃。
//

/** 副本缺失错误码：Main 组装态对物理副本缺失文件的统一标记（不可自动重试）。 */
const FILE_MISSING_ERROR_CODE = 'FILE_MISSING'

function formatUnits(value: number): string {
  return `${value.toLocaleString('zh-CN')} 单位`
}

const Wrapper = styled.div`
  .source-row {
    min-width: 0;
    display: grid;
    grid-template-columns: 36px minmax(0, 1fr) auto;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.md};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
    transition:
      border-color ${({ theme }) => theme.motion.normal},
      background ${({ theme }) => theme.motion.normal};
  }

  .source-row:hover {
    border-color: ${({ theme }) => theme.colors.border.default};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  /* 副本缺失/读取失败：行级错误态以 danger 描边与底色表达，不隐藏任何操作。 */
  .source-row--failed {
    border-color: ${({ theme }) => theme.colors.border.danger};
    background: ${({ theme }) => theme.colors.surface.danger};
  }

  .source-row__icon {
    width: 36px;
    height: 36px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .source-row__copy {
    min-width: 0;
    display: grid;
    gap: ${({ theme }) => theme.spacing.xs};
    justify-items: start;
  }

  .source-row__name {
    margin: 0;
    overflow: hidden;
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .source-row__meta {
    display: flex;
    flex-wrap: wrap;
    gap: ${({ theme }) => theme.spacing.xs} ${({ theme }) => theme.spacing.sm};
    margin: 0;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
  }

  /* "来自资料库"回链徽标：品牌蓝描边按钮形态，与系统内"可跳转入口"语义一致；
     条目名同排展示并在超长时省略。 */
  .source-row__library-link {
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.xs};
    max-width: 100%;
    min-height: 24px;
    padding: 0 ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.link};
    border: 1px solid ${({ theme }) => theme.colors.border.focus};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    transition:
      background ${({ theme }) => theme.motion.fast},
      transform ${({ theme }) => theme.motion.fast};
  }

  .source-row__library-link:hover {
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .source-row__library-link:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .source-row__library-link:active {
    transform: translateY(1px);
  }

  .source-row__library-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* 已删条目提示条：中性信息口径（副本不受影响），不可点击、无跳转元素。 */
  .source-row__library-deleted {
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.xs};
    margin: 0;
    padding: ${({ theme }) => theme.spacing.xs} ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .source-row__error {
    display: grid;
    gap: 2px;
    margin: 0;
    color: ${({ theme }) => theme.colors.text.danger};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .source-row__error p {
    margin: 0;
  }

  .source-row__actions {
    display: grid;
    justify-items: end;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .source-row__status {
    min-height: 26px;
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.xs};
    padding: 0 ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    white-space: nowrap;
  }

  .source-row__status--reading {
    color: ${({ theme }) => theme.colors.fileStatus.processing};
    background: ${({ theme }) => theme.colors.fileStatus.processingSurface};
  }

  .source-row__status--ready {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .source-row__status--failed {
    color: ${({ theme }) => theme.colors.text.danger};
    background: ${({ theme }) => theme.colors.surface.danger};
  }

  .source-row__status--reading svg {
    animation: source-row-spin 900ms linear infinite;
  }

  .source-row__remove {
    width: 32px;
    height: 32px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.secondary};
    border: 1px solid ${({ theme }) => theme.colors.transparent};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.transparent};
    transition:
      color ${({ theme }) => theme.motion.fast},
      background ${({ theme }) => theme.motion.fast},
      transform ${({ theme }) => theme.motion.fast};
  }

  .source-row__remove:hover:not(:disabled) {
    color: ${({ theme }) => theme.colors.text.danger};
    background: ${({ theme }) => theme.colors.surface.danger};
  }

  .source-row__remove:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .source-row__remove:active:not(:disabled) {
    transform: translateY(1px);
  }

  .source-row__remove:disabled {
    color: ${({ theme }) => theme.colors.text.disabled};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  @keyframes source-row-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .source-row,
    .source-row__library-link,
    .source-row__remove {
      transition: none;
    }

    .source-row__status svg {
      animation: none;
    }
  }
`

export interface SourceFileRowProps {
  /** 来源文件（TaskFile 契约；libraryOrigin 与 error 由 Main 组装态计算）。 */
  file: TaskFile
  /** 展示状态：创建页在准备期间把 pending 提升为 reading；缺省直接用 file.status。 */
  displayStatus?: TaskFileStatus
  /** 移除按钮整体禁用（busyAction 互斥期）。 */
  disabled?: boolean
  /** 该行移除请求进行中（按钮转入 loading 图标）。 */
  removing?: boolean
  /** 移除回调：创建页/编辑态传入；结果页只读消费（不传则不渲染移除按钮）。 */
  onRemove?: (file: TaskFile) => void
}

function FileStatusBadge({ status }: { status: TaskFileStatus }): React.JSX.Element {
  const StatusIcon = fileStatusIcons[status]

  return (
    <span className={`source-row__status source-row__status--${status}`} role="status">
      <StatusIcon size={14} strokeWidth={2.2} aria-hidden="true" />
      {fileStatusLabels[status]}
    </span>
  )
}

export function SourceFileRow({
  file,
  displayStatus,
  disabled = false,
  removing = false,
  onRemove
}: SourceFileRowProps): React.JSX.Element {
  const navigate = useNavigate()
  const status = displayStatus ?? file.status
  // 副本缺失判定：仅 FILE_MISSING 追加"请移除后重新选择文件"引导；
  // 其他失败（如读取失败）沿用错误信息本身，行为与既有来源行一致。
  const copyMissing = file.status === 'failed' && file.error?.code === FILE_MISSING_ERROR_CODE
  const libraryOrigin = file.libraryOrigin

  return (
    <Wrapper>
      <article
        className={`source-row${status === 'failed' ? ' source-row--failed' : ''}`}
        aria-label={`来源材料 ${file.fileName}`}
      >
        <span className="source-row__icon" aria-hidden="true">
          <FileText size={19} strokeWidth={2} />
        </span>
        <div className="source-row__copy">
          <p className="source-row__name" title={file.fileName}>
            {file.fileName}
          </p>
          <p className="source-row__meta">
            <span>来源材料</span>
            <span>{file.extension.replace(/^\./, '').toLocaleUpperCase()}</span>
            <span>{formatBytes(file.sizeBytes)}</span>
            {/* 容量预估是创建页关注的信息：有值才展示，结果页只读行不出现"待估算"。 */}
            {file.estimatedInputUnits !== undefined ? (
              <span>预计 {formatUnits(file.estimatedInputUnits)}</span>
            ) : null}
          </p>
          {libraryOrigin && !libraryOrigin.deleted ? (
            // 回链徽标：应用内导航到条目详情页（不新开窗口、不离开任务上下文时仍在）。
            // 显式 aria-label 固定可访问名（图标 + 两个 span 的拼接在不同读屏下不稳定）。
            <button
              className="source-row__library-link"
              type="button"
              aria-label={`来自资料库 ${libraryOrigin.entryName}，查看条目详情`}
              title={`查看资料条目 ${libraryOrigin.entryName}`}
              onClick={() => navigate(`/library/${encodeURIComponent(libraryOrigin.entryId)}`)}
            >
              <LibraryBig size={13} strokeWidth={2.1} aria-hidden="true" />
              <span>来自资料库</span>
              <span className="source-row__library-name">{libraryOrigin.entryName}</span>
            </button>
          ) : null}
          {libraryOrigin?.deleted ? (
            // §13 原文逐字对齐：提示条只陈述事实（副本不受影响），无跳转、不阻塞操作。
            <p className="source-row__library-deleted" role="status">
              <Info size={13} strokeWidth={2.1} aria-hidden="true" />
              该文件的原资料库条目已删除，任务中的副本不受影响。
            </p>
          ) : null}
          {file.error ? (
            <div className="source-row__error" role="alert">
              <p>{file.error.message}</p>
              {copyMissing ? <p>请移除后重新选择文件。</p> : null}
            </div>
          ) : null}
        </div>
        <div className="source-row__actions">
          <FileStatusBadge status={status} />
          {onRemove ? (
            <button
              className="source-row__remove"
              type="button"
              disabled={disabled}
              aria-label={`移除来源材料 ${file.fileName}`}
              onClick={() => onRemove(file)}
            >
              {removing ? (
                <LoaderCircle size={16} strokeWidth={2.2} aria-hidden="true" />
              ) : (
                <Trash2 size={16} strokeWidth={2.2} aria-hidden="true" />
              )}
            </button>
          ) : null}
        </div>
      </article>
    </Wrapper>
  )
}
