import { useMemo, useState, type CSSProperties } from 'react'
import {
  ArrowLeft,
  CheckCircle2,
  CircleAlert,
  CircleHelp,
  Clock3,
  FilePlus2,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  LibraryBig,
  LoaderCircle,
  RefreshCw,
  ShieldCheck,
  Trash2,
  type LucideIcon
} from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import styled from 'styled-components'
import type { ContextBudgetStatus, TaskFile, TaskFileStatus } from '@shared/contracts/task'
import { useAppShellContext } from '../../app/app-shell-context'
import { Button } from '../../components/Button/Button'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { TextField } from '../../components/TextField/TextField'
import { useTaskDraft } from '../../features/task-create/use-task-draft'
import { LibrarySourcePicker } from './components/LibrarySourcePicker'

const fileStatusLabels: Record<TaskFileStatus, string> = {
  pending: '等待读取',
  reading: '读取中',
  ready: '准备完成',
  failed: '读取失败'
}

const fileStatusIcons: Record<TaskFileStatus, LucideIcon> = {
  pending: Clock3,
  reading: LoaderCircle,
  ready: CheckCircle2,
  failed: CircleAlert
}

const budgetStatusLabels: Record<ContextBudgetStatus, string> = {
  checking: '正在检查容量',
  fits: '容量可用',
  exceeded: '容量已超限',
  unknown: '容量尚未确认'
}

const budgetStatusIcons: Record<ContextBudgetStatus, LucideIcon> = {
  checking: LoaderCircle,
  fits: ShieldCheck,
  exceeded: CircleAlert,
  unknown: CircleHelp
}

const Wrapper = styled.div`
  max-width: 1080px;
  min-width: 0;
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};
  margin: 0 auto;

  .task-create__topline {
    display: flex;
    align-items: flex-start;
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .task-create__back {
    min-height: 36px;
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.xs};
    padding: 0 ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.link};
    border: 1px solid ${({ theme }) => theme.colors.transparent};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    transition:
      background ${({ theme }) => theme.motion.fast},
      transform ${({ theme }) => theme.motion.fast};
  }

  .task-create__back:hover {
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-create__back:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-create__back:active {
    transform: translateY(1px);
  }

  .task-create__heading {
    min-width: 0;
  }

  .task-create__title,
  .task-create__description,
  .task-create__mock-note,
  .task-create__section-title,
  .task-create__section-note,
  .task-create__file-name,
  .task-create__file-meta,
  .task-create__empty-title,
  .task-create__empty-copy,
  .task-create__notice,
  .task-create__budget-label,
  .task-create__budget-value,
  .task-create__privacy-copy,
  .task-create__gate-note {
    margin: 0;
  }

  .task-create__title {
    color: ${({ theme }) => theme.colors.text.primary};
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
    font-weight: ${({ theme }) => theme.typography.weightBold};
    line-height: ${({ theme }) => theme.typography.lineHeightCompact};
  }

  .task-create__description {
    max-width: 72ch;
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-create__mock-note {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-create__desk {
    min-width: 0;
    /* clip-path 只做圆角裁切：overflow:hidden 会切断容量栏 sticky footer 的滚动链。 */
    clip-path: inset(0 round ${({ theme }) => theme.radii.md});
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .task-create__identity {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: end;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg} ${({ theme }) => theme.spacing.xl};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .task-create__identity-copy {
    min-width: 0;
  }

  .task-create__draft-state {
    min-height: 40px;
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.xs};
    padding: 0 ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-create__draft-state--saved {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .task-create__pipeline {
    min-width: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(248px, 0.62fr);
  }

  .task-create__files {
    min-width: 0;
    display: grid;
    align-content: start;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.xl};
  }

  .task-create__file-group {
    min-width: 0;
    display: grid;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .task-create__file-group + .task-create__file-group {
    padding-top: ${({ theme }) => theme.spacing.lg};
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .task-create__section-head {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .task-create__section-copy {
    min-width: 0;
  }

  .task-create__section-title {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeLg};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    line-height: ${({ theme }) => theme.typography.lineHeightCompact};
  }

  .task-create__section-note {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  /* 来源材料的双入口动作区：系统文件与资料库选择共用 busy 互斥，同排右对齐。 */
  .task-create__source-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .task-create__empty {
    min-height: 92px;
    display: grid;
    grid-template-columns: 36px minmax(0, 1fr);
    align-items: center;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px dashed ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .task-create__empty-icon {
    width: 36px;
    height: 36px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-create__empty-title {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-create__empty-copy {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-create__source-list {
    max-height: 276px;
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    overflow: auto;
    scrollbar-color: ${({ theme }) => theme.colors.border.default}
      ${({ theme }) => theme.colors.surface.default};
    scrollbar-width: thin;
  }

  .task-create__file-row {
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

  .task-create__file-row:hover {
    border-color: ${({ theme }) => theme.colors.border.default};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .task-create__file-row--failed {
    border-color: ${({ theme }) => theme.colors.border.danger};
    background: ${({ theme }) => theme.colors.surface.danger};
  }

  .task-create__file-icon {
    width: 36px;
    height: 36px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-create__file-copy {
    min-width: 0;
  }

  .task-create__file-name {
    overflow: hidden;
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .task-create__file-meta {
    display: flex;
    flex-wrap: wrap;
    gap: ${({ theme }) => theme.spacing.xs} ${({ theme }) => theme.spacing.sm};
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
  }

  .task-create__file-error {
    color: ${({ theme }) => theme.colors.text.danger};
  }

  .task-create__file-actions {
    display: grid;
    justify-items: end;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .task-create__status {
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

  .task-create__status--reading,
  .task-create__status--checking {
    color: ${({ theme }) => theme.colors.fileStatus.processing};
    background: ${({ theme }) => theme.colors.fileStatus.processingSurface};
  }

  .task-create__status--ready,
  .task-create__status--fits {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .task-create__status--failed,
  .task-create__status--exceeded {
    color: ${({ theme }) => theme.colors.text.danger};
    background: ${({ theme }) => theme.colors.surface.danger};
  }

  .task-create__status--reading svg,
  .task-create__status--checking svg {
    animation: task-create-spin 900ms linear infinite;
  }

  .task-create__icon-button {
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

  .task-create__icon-button:hover:not(:disabled) {
    color: ${({ theme }) => theme.colors.text.danger};
    background: ${({ theme }) => theme.colors.surface.danger};
  }

  .task-create__icon-button:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-create__icon-button:active:not(:disabled) {
    transform: translateY(1px);
  }

  .task-create__icon-button:disabled {
    color: ${({ theme }) => theme.colors.text.disabled};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .task-create__notice {
    display: flex;
    align-items: flex-start;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-create__file-controls {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .task-create__file-gate {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-create__capacity {
    min-width: 0;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.xl};
    border-left: 1px solid ${({ theme }) => theme.colors.border.subtle};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  /* 容量栏上半组：与 footer 构成两组，配合 space-between 在高窗口锚底。 */
  .task-create__capacity-body {
    display: flex;
    flex-direction: column;
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .task-create__capacity-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .task-create__provider {
    overflow-wrap: anywhere;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-create__budget-track {
    width: 100%;
    height: 10px;
    overflow: hidden;
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.border.subtle};
  }

  .task-create__budget-fill {
    width: 100%;
    height: 100%;
    border-radius: inherit;
    background: ${({ theme }) => theme.colors.action.primary};
    transform-origin: left center;
    transform: scaleX(var(--budget-ratio, 0));
  }

  .task-create__budget-fill--exceeded {
    background: ${({ theme }) => theme.colors.action.danger};
  }

  .task-create__budget-list {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    margin: 0;
  }

  .task-create__budget-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: baseline;
    gap: ${({ theme }) => theme.spacing.sm};
    padding-bottom: ${({ theme }) => theme.spacing.sm};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .task-create__budget-label {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-create__budget-value {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    font-variant-numeric: tabular-nums;
  }

  .task-create__blocking {
    display: grid;
    gap: ${({ theme }) => theme.spacing.xs};
    margin: 0;
    padding: ${({ theme }) => theme.spacing.md} ${({ theme }) => theme.spacing.md}
      ${({ theme }) => theme.spacing.md} ${({ theme }) => theme.spacing.xxl};
    color: ${({ theme }) => theme.colors.text.danger};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.danger};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-create__privacy {
    margin-top: auto;
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: start;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.primary};
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
    cursor: pointer;
  }

  .task-create__privacy:hover {
    border-color: ${({ theme }) => theme.colors.border.focus};
  }

  .task-create__privacy:focus-within {
    border-color: ${({ theme }) => theme.colors.border.focus};
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-create__privacy-input {
    width: 18px;
    height: 18px;
    margin: 2px 0 0;
    accent-color: ${({ theme }) => theme.colors.action.primary};
  }

  .task-create__privacy-copy {
    font-size: ${({ theme }) => theme.typography.sizeXs};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }

  /* 主操作簇吸附在滚动视口底部：900×670 矮窗下“开始完整分析”始终可定位；
     列底锚定由 aside 的 space-between 承担，避免 auto margin 清零 sticky 吸附量。 */
  .task-create__capacity-footer {
    position: sticky;
    bottom: calc(-1 * ${({ theme }) => theme.spacing.xl});
    display: grid;
    gap: ${({ theme }) => theme.spacing.md};
    margin-right: calc(-1 * ${({ theme }) => theme.spacing.xl});
    margin-left: calc(-1 * ${({ theme }) => theme.spacing.xl});
    margin-bottom: calc(-1 * ${({ theme }) => theme.spacing.xl});
    padding: ${({ theme }) => theme.spacing.lg} ${({ theme }) => theme.spacing.xl};
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .task-create__primary > div {
    width: 100%;
    display: flex;
  }

  .task-create__primary button {
    width: 100%;
  }

  .task-create__gate-note {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    text-align: center;
  }

  .task-create__error {
    min-width: 0;
  }

  @keyframes task-create-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .task-create__back,
    .task-create__file-row,
    .task-create__icon-button {
      transition: none;
    }

    .task-create__status svg {
      animation: none;
    }
  }
`

function formatFileSize(sizeBytes: number): string {
  if (sizeBytes >= 1024 * 1024) return `${(sizeBytes / 1024 / 1024).toFixed(1)} MB`
  return `${(sizeBytes / 1024).toFixed(1)} KB`
}

function formatUnits(value: number | undefined): string {
  return value === undefined ? '待估算' : `${value.toLocaleString('zh-CN')} 单位`
}

function FileStatus({ status }: { status: TaskFileStatus }): React.JSX.Element {
  const StatusIcon = fileStatusIcons[status]

  return (
    <span className={`task-create__status task-create__status--${status}`} role="status">
      <StatusIcon size={14} strokeWidth={2.2} aria-hidden="true" />
      {fileStatusLabels[status]}
    </span>
  )
}

function BudgetStatus({ status }: { status: ContextBudgetStatus }): React.JSX.Element {
  const StatusIcon = budgetStatusIcons[status]

  return (
    <span className={`task-create__status task-create__status--${status}`} role="status">
      <StatusIcon size={14} strokeWidth={2.2} aria-hidden="true" />
      {budgetStatusLabels[status]}
    </span>
  )
}

interface TaskFileRowProps {
  file: TaskFile
  displayStatus: TaskFileStatus
  disabled: boolean
  removing: boolean
  onRemove: (file: TaskFile) => void
}

function TaskFileRow({
  file,
  displayStatus,
  disabled,
  removing,
  onRemove
}: TaskFileRowProps): React.JSX.Element {
  const FileIcon = file.role === 'target_workbook' ? FileSpreadsheet : FileText
  const roleLabel = file.role === 'target_workbook' ? '目标工作簿' : '来源材料'

  return (
    <article
      className={`task-create__file-row${
        displayStatus === 'failed' ? ' task-create__file-row--failed' : ''
      }`}
    >
      <span className="task-create__file-icon" aria-hidden="true">
        <FileIcon size={19} strokeWidth={2} />
      </span>
      <div className="task-create__file-copy">
        <p className="task-create__file-name" title={file.fileName}>
          {file.fileName}
        </p>
        <p className="task-create__file-meta">
          <span>{roleLabel}</span>
          <span>{file.extension.replace(/^\./, '').toLocaleUpperCase()}</span>
          <span>{formatFileSize(file.sizeBytes)}</span>
          <span>预计 {formatUnits(file.estimatedInputUnits)}</span>
        </p>
        {file.error ? (
          <p className="task-create__file-meta task-create__file-error" role="alert">
            {file.error.message}
          </p>
        ) : null}
      </div>
      <div className="task-create__file-actions">
        <FileStatus status={displayStatus} />
        <button
          className="task-create__icon-button"
          type="button"
          disabled={disabled}
          aria-label={`移除${roleLabel} ${file.fileName}`}
          onClick={() => onRemove(file)}
        >
          {removing ? (
            <LoaderCircle size={16} strokeWidth={2.2} aria-hidden="true" />
          ) : (
            <Trash2 size={16} strokeWidth={2.2} aria-hidden="true" />
          )}
        </button>
      </div>
    </article>
  )
}

// 新建页只负责布局、文案与门禁展示；草稿生命周期编排（惰性建草稿、快照回填、
// busyAction 互斥、取消静默处理）集中在 features/task-create/use-task-draft。
export function TaskCreateView(): React.JSX.Element {
  const navigate = useNavigate()
  const { aiTaskAvailable, provider } = useAppShellContext()
  // 资料库选择器的打开状态【3.2 追加】：挂载即打开，关闭即卸载，
  // 筛选与已选集合随每次打开自然重置，也保证每次拿到最新资料列表。
  const [pickerOpen, setPickerOpen] = useState(false)
  const {
    name,
    updateName,
    nameError,
    task,
    targetFile,
    sourceFiles,
    budget,
    privacyConfirmed,
    setPrivacyConfirmed,
    busyAction,
    notice,
    scopedError,
    handleSelectTarget,
    handleAddSources,
    handleAddSourcesFromLibrary,
    handleRemoveFile,
    handlePrepareAndCheck,
    handleAnalyze,
    retryAction
  } = useTaskDraft()

  const allFiles = useMemo(
    () => [targetFile, ...sourceFiles].filter((file): file is TaskFile => Boolean(file)),
    [sourceFiles, targetFile]
  )
  const allFilesReady =
    Boolean(targetFile) &&
    sourceFiles.length > 0 &&
    allFiles.every((file) => file.status === 'ready')
  const capacityStatus: ContextBudgetStatus =
    busyAction === 'capacity' ? 'checking' : (budget?.status ?? 'unknown')
  const canAnalyze =
    aiTaskAvailable &&
    task?.status === 'checking_context' &&
    allFilesReady &&
    capacityStatus === 'fits' &&
    privacyConfirmed &&
    !busyAction
  const providerId = budget?.providerId ?? task?.providerBinding.providerId ?? provider?.providerId
  const modelId = budget?.modelId ?? task?.providerBinding.modelId ?? provider?.modelId

  const gateMessage = !targetFile
    ? '先选择一张非空 .xlsx 目标表'
    : sourceFiles.length === 0
      ? '至少加入一份来源材料'
      : !allFilesReady
        ? '全部文件准备完成后才能分析'
        : capacityStatus !== 'fits'
          ? '上下文容量必须检查通过'
          : !privacyConfirmed
            ? '请确认完整发送范围'
            : !aiTaskAvailable
              ? '当前 Provider 不可用，请稍后重试'
              : '全部门禁已通过'

  return (
    <Wrapper>
      <div className="task-create__topline">
        <button className="task-create__back" type="button" onClick={() => navigate('/tasks')}>
          <ArrowLeft size={16} strokeWidth={2.1} aria-hidden="true" />
          返回任务列表
        </button>
        <header className="task-create__heading">
          <h1 className="task-create__title">新建填表任务</h1>
          <p className="task-create__description">
            把一张目标表和全部来源材料放到同一个上下文中；容量不通过时，整批分析不会开始。
          </p>
        </header>
      </div>

      <p className="task-create__mock-note">
        <CircleHelp size={15} strokeWidth={2.1} aria-hidden="true" />
        阶段 1 Mock 使用确定性演示元数据验证流程，不代表已经读取或上传真实文件内容。
      </p>

      {scopedError?.scope === 'resume' ? (
        <div className="task-create__error">
          <ErrorPanel error={scopedError.error} />
        </div>
      ) : null}

      <main className="task-create__desk" aria-busy={Boolean(busyAction)}>
        <section className="task-create__identity" aria-label="任务名称与草稿状态">
          <div className="task-create__identity-copy">
            <TextField
              id="task-name"
              label="任务名称"
              placeholder="例如：2026 年奖学金申请"
              value={name}
              error={nameError}
              description={
                task
                  ? '任务名已随草稿保存；如需更名，请返回任务列表重新建立草稿。'
                  : '首次选择文件时会自动建立本地草稿，并锁定当前名称。'
              }
              required
              maxLength={80}
              disabled={Boolean(task) || busyAction === 'resume'}
              onChange={(event) => updateName(event.target.value)}
            />
            {scopedError?.scope === 'draft' ? (
              <div className="task-create__error">
                <ErrorPanel error={scopedError.error} />
              </div>
            ) : null}
          </div>
          <span
            className={`task-create__draft-state${task ? ' task-create__draft-state--saved' : ''}`}
          >
            {task ? (
              <CheckCircle2 size={15} strokeWidth={2.2} aria-hidden="true" />
            ) : (
              <Clock3 size={15} strokeWidth={2.2} aria-hidden="true" />
            )}
            {task ? '草稿已保存' : '尚未建立草稿'}
          </span>
        </section>

        <div className="task-create__pipeline">
          <section className="task-create__files" aria-label="任务文件集合">
            <div className="task-create__file-group">
              <div className="task-create__section-head">
                <div className="task-create__section-copy">
                  <h2 className="task-create__section-title">目标工作簿</h2>
                  <p className="task-create__section-note">仅一张非空 .xlsx，始终生成新文件。</p>
                </div>
                <Button
                  variant="outlined"
                  disabled={Boolean(busyAction)}
                  isLoading={busyAction === 'target' || busyAction === 'draft'}
                  loadingLabel="正在选择"
                  leadingIcon={<FolderOpen size={16} strokeWidth={2.1} aria-hidden="true" />}
                  onClick={() => void handleSelectTarget()}
                >
                  {targetFile ? '重新选择目标表' : '选择目标工作簿'}
                </Button>
              </div>
              {targetFile ? (
                <TaskFileRow
                  file={targetFile}
                  displayStatus={
                    busyAction === 'prepare' && targetFile.status === 'pending'
                      ? 'reading'
                      : targetFile.status
                  }
                  disabled={Boolean(busyAction)}
                  removing={busyAction === `remove:${targetFile.id}`}
                  onRemove={(file) => void handleRemoveFile(file)}
                />
              ) : (
                <div className="task-create__empty">
                  <span className="task-create__empty-icon" aria-hidden="true">
                    <FileSpreadsheet size={18} strokeWidth={2} />
                  </span>
                  <div>
                    <p className="task-create__empty-title">先选择要填写的 Excel 表</p>
                    <p className="task-create__empty-copy">
                      系统选择器负责校验文件；页面不会接收 File 对象或本机路径。
                    </p>
                  </div>
                </div>
              )}
            </div>

            <div className="task-create__file-group">
              <div className="task-create__section-head">
                <div className="task-create__section-copy">
                  <h2 className="task-create__section-title">来源材料</h2>
                  <p className="task-create__section-note">
                    支持 PDF、Word、Excel、TXT 与图片，可一次选择多份。
                  </p>
                </div>
                <div className="task-create__source-actions">
                  <Button
                    variant="outlined"
                    disabled={Boolean(busyAction)}
                    isLoading={busyAction === 'source' || busyAction === 'draft'}
                    loadingLabel="正在选择"
                    leadingIcon={<FilePlus2 size={16} strokeWidth={2.1} aria-hidden="true" />}
                    onClick={() => void handleAddSources()}
                  >
                    添加来源材料
                  </Button>
                  <Button
                    variant="outlined"
                    disabled={Boolean(busyAction)}
                    isLoading={busyAction === 'source' || busyAction === 'draft'}
                    loadingLabel="正在选择"
                    leadingIcon={<LibraryBig size={16} strokeWidth={2.1} aria-hidden="true" />}
                    onClick={() => setPickerOpen(true)}
                  >
                    从资料库选择
                  </Button>
                </div>
              </div>
              {sourceFiles.length > 0 ? (
                <div className="task-create__source-list" aria-label="已选来源材料">
                  {sourceFiles.map((file) => (
                    <TaskFileRow
                      key={file.id}
                      file={file}
                      displayStatus={
                        busyAction === 'prepare' && file.status === 'pending'
                          ? 'reading'
                          : file.status
                      }
                      disabled={Boolean(busyAction)}
                      removing={busyAction === `remove:${file.id}`}
                      onRemove={(selectedFile) => void handleRemoveFile(selectedFile)}
                    />
                  ))}
                </div>
              ) : (
                <div className="task-create__empty">
                  <span className="task-create__empty-icon" aria-hidden="true">
                    <FilePlus2 size={18} strokeWidth={2} />
                  </span>
                  <div>
                    <p className="task-create__empty-title">加入支撑填表内容的全部材料</p>
                    <p className="task-create__empty-copy">
                      重复内容会按 Hash 复用；不会建立资料库或跨任务知识索引。
                    </p>
                  </div>
                </div>
              )}
            </div>

            {notice ? (
              <p className="task-create__notice" role="status" aria-live="polite">
                <CheckCircle2 size={15} strokeWidth={2.2} aria-hidden="true" />
                {notice}
              </p>
            ) : null}

            {scopedError && ['target', 'source', 'files'].includes(scopedError.scope) ? (
              <div className="task-create__error">
                <ErrorPanel error={scopedError.error} onRetry={retryAction} />
              </div>
            ) : null}

            <div className="task-create__file-controls">
              <span className="task-create__file-gate">
                {allFilesReady
                  ? `${allFiles.length} 份文件已全部准备完成`
                  : '文件集合改变后必须重新准备并检查容量'}
              </span>
              <Button
                variant="secondary"
                disabled={!task || !targetFile || sourceFiles.length === 0 || Boolean(busyAction)}
                isLoading={busyAction === 'prepare' || busyAction === 'capacity'}
                loadingLabel={busyAction === 'capacity' ? '正在检查容量' : '正在准备文件'}
                leadingIcon={<RefreshCw size={16} strokeWidth={2.1} aria-hidden="true" />}
                onClick={() => void handlePrepareAndCheck()}
              >
                {allFiles.some((file) => file.status === 'failed')
                  ? '重新准备并检查容量'
                  : '准备文件并检查容量'}
              </Button>
            </div>
          </section>

          <aside className="task-create__capacity" aria-labelledby="context-budget-title">
            <div className="task-create__capacity-body">
              <div className="task-create__capacity-head">
                <div className="task-create__section-copy">
                  <h2 id="context-budget-title" className="task-create__section-title">
                    Context Budget
                  </h2>
                  <p className="task-create__provider">
                    {providerId && modelId
                      ? `${providerId} / ${modelId}`
                      : '建立草稿后确定 Provider / model'}
                  </p>
                </div>
                <BudgetStatus status={capacityStatus} />
              </div>

              <div
                className="task-create__budget-track"
                role="progressbar"
                aria-label="上下文预计总量占 Provider 上限"
                aria-valuemin={0}
                aria-valuemax={budget?.providerLimit ?? 1}
                aria-valuenow={budget?.estimatedTotal ?? 0}
              >
                <div
                  className={`task-create__budget-fill${
                    capacityStatus === 'exceeded' ? ' task-create__budget-fill--exceeded' : ''
                  }`}
                  style={
                    {
                      '--budget-ratio': budget
                        ? String(
                            Math.min(1, budget.estimatedTotal / Math.max(1, budget.providerLimit))
                          )
                        : '0'
                    } as CSSProperties
                  }
                />
              </div>

              <dl className="task-create__budget-list">
                <div className="task-create__budget-row">
                  <dt className="task-create__budget-label">Provider 上限</dt>
                  <dd className="task-create__budget-value">
                    {budget ? formatUnits(budget.providerLimit) : '—'}
                  </dd>
                </div>
                <div className="task-create__budget-row">
                  <dt className="task-create__budget-label">预计输入</dt>
                  <dd className="task-create__budget-value">
                    {budget ? formatUnits(budget.estimatedInput) : '—'}
                  </dd>
                </div>
                <div className="task-create__budget-row">
                  <dt className="task-create__budget-label">输出预留</dt>
                  <dd className="task-create__budget-value">
                    {budget ? formatUnits(budget.reservedOutput) : '—'}
                  </dd>
                </div>
                <div className="task-create__budget-row">
                  <dt className="task-create__budget-label">安全余量</dt>
                  <dd className="task-create__budget-value">
                    {budget ? formatUnits(budget.safetyMargin) : '—'}
                  </dd>
                </div>
                <div className="task-create__budget-row">
                  <dt className="task-create__budget-label">预计总量</dt>
                  <dd className="task-create__budget-value">
                    {budget ? formatUnits(budget.estimatedTotal) : '—'}
                  </dd>
                </div>
              </dl>

              {budget && budget.blockingReasons.length > 0 ? (
                <ul className="task-create__blocking" aria-label="容量阻断原因">
                  {budget.blockingReasons.map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                  {budget.status === 'exceeded' ? (
                    <li>请移除或替换材料，或联系管理员切换更大上下文的 Provider；不能强行继续。</li>
                  ) : null}
                </ul>
              ) : null}

              {scopedError && ['capacity', 'analysis'].includes(scopedError.scope) ? (
                <div className="task-create__error">
                  <ErrorPanel error={scopedError.error} onRetry={retryAction} />
                </div>
              ) : null}
            </div>

            <div className="task-create__capacity-footer">
              <label className="task-create__privacy">
                <input
                  className="task-create__privacy-input"
                  type="checkbox"
                  checked={privacyConfirmed}
                  disabled={!allFilesReady || capacityStatus !== 'fits' || Boolean(busyAction)}
                  onChange={(event) => setPrivacyConfirmed(event.target.checked)}
                />
                <span className="task-create__privacy-copy">
                  我确认将目标表与全部 {sourceFiles.length} 份来源材料完整发送给当前
                  Provider；不做摘要、 截断、抽样或部分提交。
                </span>
              </label>

              <div className="task-create__primary">
                <Button
                  variant="primary"
                  disabled={!canAnalyze}
                  isLoading={busyAction === 'analysis'}
                  loadingLabel="正在提交完整文件集合"
                  leadingIcon={<ShieldCheck size={17} strokeWidth={2.1} aria-hidden="true" />}
                  onClick={() => void handleAnalyze()}
                >
                  开始完整分析
                </Button>
              </div>
              <p className="task-create__gate-note" aria-live="polite">
                {gateMessage}
              </p>
            </div>
          </aside>
        </div>
      </main>

      {/* 资料库选择器：确认后先关闭对话框再交给 handler 复制，页面按钮随
          busyAction 'source' 转入互斥加载态；取消与右上角关闭一致只卸载。 */}
      {pickerOpen ? (
        <LibrarySourcePicker
          onClose={() => setPickerOpen(false)}
          onConfirm={(entryIds) => {
            setPickerOpen(false)
            void handleAddSourcesFromLibrary(entryIds)
          }}
        />
      ) : null}
    </Wrapper>
  )
}
