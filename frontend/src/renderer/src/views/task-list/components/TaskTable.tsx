import { useMemo, useState } from 'react'
import {
  ArrowRight,
  Ban,
  CircleAlert,
  CircleCheck,
  FileSpreadsheet,
  LoaderCircle,
  RotateCcw,
  UserRoundCheck,
  type LucideIcon
} from 'lucide-react'
import styled from 'styled-components'
import type { FillTaskState, TaskStatus } from '@shared/contracts/task'
import { Button } from '../../../components/Button/Button'
import { EmptyState } from '../../../components/EmptyState/EmptyState'

type TaskFilter = 'all' | 'active' | 'pending' | 'completed' | 'recoverable'
type TaskActionKind = 'cancel' | 'retry'
type StatusTone = 'neutral' | 'processing' | 'attention' | 'success' | 'danger'

interface TaskTableProps {
  tasks: FillTaskState[]
  loading: boolean
  busyTaskId: string | null
  busyAction: TaskActionKind | null
  canCreateTask: boolean
  onCreateTask: () => void
  onOpenTask: (task: FillTaskState) => void
  onCancelTask: (task: FillTaskState) => void
  onRetryTask: (task: FillTaskState) => void
}

const filterOptions: ReadonlyArray<{ value: TaskFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'active', label: '进行中' },
  { value: 'pending', label: '待处理' },
  { value: 'completed', label: '已完成' },
  { value: 'recoverable', label: '失败与取消' }
]

const activeStatuses = new Set<TaskStatus>([
  'preparing_files',
  'checking_context',
  'analyzing',
  'filling',
  'validating'
])

const pendingStatuses = new Set<TaskStatus>([
  'draft',
  'awaiting_user_input',
  'awaiting_confirmation'
])

const cancellableStatuses = new Set<TaskStatus>([
  'preparing_files',
  'checking_context',
  'analyzing'
])

const statusLabels: Record<TaskStatus, string> = {
  draft: '草稿',
  preparing_files: '正在准备文件',
  checking_context: '正在复核容量',
  analyzing: '正在直接分析',
  awaiting_user_input: '等待处理风险',
  awaiting_confirmation: '等待审核确认',
  filling: '正在生成新表',
  validating: '正在校验结果',
  completed: '已完成',
  failed: '处理失败',
  cancelled: '已取消'
}

const statusIcons: Record<TaskStatus, LucideIcon> = {
  draft: FileSpreadsheet,
  preparing_files: LoaderCircle,
  checking_context: LoaderCircle,
  analyzing: LoaderCircle,
  awaiting_user_input: UserRoundCheck,
  awaiting_confirmation: UserRoundCheck,
  filling: LoaderCircle,
  validating: LoaderCircle,
  completed: CircleCheck,
  failed: CircleAlert,
  cancelled: Ban
}

const Wrapper = styled.div`
  overflow: hidden;
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.md};
  background: ${({ theme }) => theme.colors.surface.raised};

  .task-table__toolbar,
  .task-table__identity,
  .task-table__status,
  .task-table__actions {
    display: flex;
    align-items: center;
  }

  .task-table__toolbar {
    min-height: 52px;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .task-table__filters {
    display: flex;
    flex-wrap: wrap;
    gap: ${({ theme }) => theme.spacing.xs};
  }

  .task-table__filter {
    min-height: 34px;
    padding: 0 ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.secondary};
    border: 1px solid ${({ theme }) => theme.colors.transparent};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.transparent};
    transition:
      color ${({ theme }) => theme.motion.fast},
      background ${({ theme }) => theme.motion.fast};
  }

  .task-table__filter:hover {
    color: ${({ theme }) => theme.colors.text.primary};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .task-table__filter:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-table__filter:active {
    transform: translateY(1px);
  }

  .task-table__filter--active,
  .task-table__filter--active:hover {
    color: ${({ theme }) => theme.colors.text.link};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-table__count,
  .task-table__file,
  .task-table__file-summary,
  .task-table__updated,
  .task-table__compact-updated {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-table__count {
    flex: 0 0 auto;
    font-variant-numeric: tabular-nums;
  }

  .task-table__columns,
  .task-table__row {
    display: grid;
    grid-template-columns: minmax(220px, 1fr) 140px 132px minmax(188px, auto);
    align-items: center;
    gap: ${({ theme }) => theme.spacing.md};
    padding: 0 ${({ theme }) => theme.spacing.lg};
  }

  .task-table__columns {
    min-height: 40px;
    color: ${({ theme }) => theme.colors.text.secondary};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-table__columns span:last-child {
    text-align: right;
  }

  .task-table__row {
    min-height: 92px;
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
    transition: background ${({ theme }) => theme.motion.fast};
  }

  .task-table__row:hover {
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .task-table__identity {
    min-width: 0;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .task-table__file-icon {
    width: 36px;
    height: 36px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.link};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-table__identity-copy {
    min-width: 0;
  }

  .task-table__name,
  .task-table__file,
  .task-table__file-summary,
  .task-table__compact-updated {
    margin: 0;
  }

  .task-table__name,
  .task-table__file {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .task-table__name {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-table__file {
    margin-top: ${({ theme }) => theme.spacing.xs};
  }

  .task-table__file-summary {
    margin-top: 2px;
  }

  .task-table__status {
    width: fit-content;
    gap: ${({ theme }) => theme.spacing.xs};
    min-height: 28px;
    padding: 0 ${({ theme }) => theme.spacing.sm};
    border-radius: ${({ theme }) => theme.radii.sm};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-table__status--neutral {
    color: ${({ theme }) => theme.colors.text.secondary};
    background: ${({ theme }) => theme.colors.statusSurface.missing};
  }

  .task-table__status--processing {
    color: ${({ theme }) => theme.colors.fileStatus.processing};
    background: ${({ theme }) => theme.colors.fileStatus.processingSurface};
  }

  .task-table__status--attention {
    color: ${({ theme }) => theme.colors.text.warning};
    background: ${({ theme }) => theme.colors.statusSurface.inferred};
  }

  .task-table__status--success {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .task-table__status--danger {
    color: ${({ theme }) => theme.colors.text.danger};
    background: ${({ theme }) => theme.colors.statusSurface.conflict};
  }

  .task-table__status--processing svg {
    animation: task-table-spin 1.2s linear infinite;
  }

  .task-table__updated {
    font-variant-numeric: tabular-nums;
  }

  .task-table__compact-updated {
    display: none;
    margin-top: 2px;
  }

  .task-table__actions {
    min-width: 0;
    justify-content: flex-end;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .task-table__skeleton {
    display: grid;
  }

  .task-table__skeleton-label {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }

  .task-table__skeleton-row {
    height: 92px;
    margin: 0 ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
    background: ${({ theme }) => theme.colors.surface.default};
    animation: task-table-pulse 1.2s ease-in-out infinite alternate;
  }

  @keyframes task-table-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @keyframes task-table-pulse {
    from {
      opacity: 0.48;
    }

    to {
      opacity: 1;
    }
  }

  @media (max-width: 1120px) {
    .task-table__columns,
    .task-table__row {
      grid-template-columns: minmax(0, 1fr) 126px minmax(176px, auto);
    }

    .task-table__updated-column,
    .task-table__updated {
      display: none;
    }

    .task-table__compact-updated {
      display: block;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .task-table__filter,
    .task-table__row {
      transition: none;
    }

    .task-table__status--processing svg,
    .task-table__skeleton-row {
      animation: none;
    }
  }
`

function matchesFilter(status: TaskStatus, filter: TaskFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'active') return activeStatuses.has(status)
  if (filter === 'pending') return pendingStatuses.has(status)
  if (filter === 'recoverable') return status === 'failed' || status === 'cancelled'
  return status === 'completed'
}

function getStatusTone(status: TaskStatus): StatusTone {
  if (status === 'completed') return 'success'
  if (status === 'failed') return 'danger'
  if (status === 'cancelled' || status === 'draft') return 'neutral'
  if (pendingStatuses.has(status)) return 'attention'
  return 'processing'
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${Math.ceil(value / 1024)} KB`
  return `${(value / 1024 / 1024).toFixed(1)} MB`
}

function getFileSummary(task: FillTaskState): string {
  const files = [task.targetFile, ...(task.sourceFiles ?? [])].filter(
    (file): file is NonNullable<typeof file> => file !== undefined
  )
  if (files.length === 0) return '尚未选择任务文件'
  const totalBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0)
  return `${files.length} 个文件 · ${formatBytes(totalBytes)}`
}

function formatUpdatedAt(value: string): string {
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(new Date(value))
}

function getOpenActionLabel(status: TaskStatus): string {
  if (status === 'draft') return '继续配置'
  if (status === 'awaiting_user_input') return '处理风险'
  if (status === 'awaiting_confirmation') return '继续审核'
  if (status === 'completed') return '查看结果'
  return '查看详情'
}

function TaskTableSkeleton(): React.JSX.Element {
  return (
    <div className="task-table__skeleton" role="status" aria-live="polite">
      <span className="task-table__skeleton-label">正在读取任务队列</span>
      {Array.from({ length: 3 }, (_, index) => (
        <span className="task-table__skeleton-row" aria-hidden="true" key={index} />
      ))}
    </div>
  )
}

// 表格只负责密集展示和合法动作分流；状态跳转由页面统一调用 getTaskRoute。
export function TaskTable({
  tasks,
  loading,
  busyTaskId,
  busyAction,
  canCreateTask,
  onCreateTask,
  onOpenTask,
  onCancelTask,
  onRetryTask
}: TaskTableProps): React.JSX.Element {
  const [filter, setFilter] = useState<TaskFilter>('all')
  const filteredTasks = useMemo(
    () => tasks.filter((task) => matchesFilter(task.status, filter)),
    [filter, tasks]
  )

  return (
    <Wrapper as="section" aria-label="任务队列">
      <div className="task-table__toolbar">
        <div className="task-table__filters" role="group" aria-label="按状态筛选">
          {filterOptions.map((option) => (
            <button
              className={`task-table__filter${
                filter === option.value ? ' task-table__filter--active' : ''
              }`}
              type="button"
              key={option.value}
              aria-pressed={filter === option.value}
              onClick={() => setFilter(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
        <span className="task-table__count">当前 {filteredTasks.length} 个</span>
      </div>

      {loading ? <TaskTableSkeleton /> : null}
      {!loading && filteredTasks.length === 0 ? (
        <EmptyState
          title={tasks.length === 0 ? '还没有填表任务' : '当前筛选没有任务'}
          description={
            tasks.length === 0
              ? '创建任务后，依次选择一张目标表和完整来源材料，系统会先复核容量再整批分析。'
              : '切换上方状态筛选，继续其他任务。'
          }
          action={
            tasks.length === 0 ? (
              <Button variant="primary" disabled={!canCreateTask} onClick={onCreateTask}>
                创建第一个任务
              </Button>
            ) : undefined
          }
        />
      ) : null}
      {!loading && filteredTasks.length > 0 ? (
        <div>
          <div className="task-table__columns" aria-hidden="true">
            <span>任务与文件</span>
            <span>当前状态</span>
            <span className="task-table__updated-column">最近更新</span>
            <span>可用操作</span>
          </div>
          {filteredTasks.map((task) => {
            const StatusIcon = statusIcons[task.status]
            const statusTone = getStatusTone(task.status)
            const canCancel = cancellableStatuses.has(task.status)
            const canRetry =
              (task.status === 'failed' || task.status === 'cancelled') &&
              task.error?.retryable !== false
            const updatedLabel = formatUpdatedAt(task.updatedAt)
            const targetFileName = task.targetFile?.fileName ?? task.originalFileName

            return (
              <article
                className="task-table__row"
                aria-label={`${task.name}任务`}
                key={task.taskId}
              >
                <div className="task-table__identity">
                  <span className="task-table__file-icon" aria-hidden="true">
                    <FileSpreadsheet size={18} strokeWidth={1.9} />
                  </span>
                  <div className="task-table__identity-copy">
                    <p className="task-table__name">{task.name}</p>
                    <p className="task-table__file" title={targetFileName}>
                      目标表：{targetFileName}
                    </p>
                    <p className="task-table__file-summary">{getFileSummary(task)}</p>
                    <p className="task-table__compact-updated">更新于 {updatedLabel}</p>
                  </div>
                </div>
                <span className={`task-table__status task-table__status--${statusTone}`}>
                  <StatusIcon size={14} strokeWidth={2.1} aria-hidden="true" />
                  {statusLabels[task.status]}
                </span>
                <time className="task-table__updated" dateTime={task.updatedAt}>
                  {updatedLabel}
                </time>
                <div className="task-table__actions">
                  {canCancel ? (
                    <Button
                      variant="outlined"
                      isLoading={busyTaskId === task.taskId && busyAction === 'cancel'}
                      loadingLabel="取消中"
                      leadingIcon={<Ban size={15} strokeWidth={2} aria-hidden="true" />}
                      onClick={() => onCancelTask(task)}
                    >
                      取消
                    </Button>
                  ) : null}
                  {canRetry ? (
                    <Button
                      variant="outlined"
                      isLoading={busyTaskId === task.taskId && busyAction === 'retry'}
                      loadingLabel="重试中"
                      leadingIcon={<RotateCcw size={15} strokeWidth={2} aria-hidden="true" />}
                      onClick={() => onRetryTask(task)}
                    >
                      重试
                    </Button>
                  ) : null}
                  <Button
                    variant="primary"
                    disabled={busyTaskId === task.taskId}
                    leadingIcon={<ArrowRight size={15} strokeWidth={2} aria-hidden="true" />}
                    onClick={() => onOpenTask(task)}
                  >
                    {getOpenActionLabel(task.status)}
                  </Button>
                </div>
              </article>
            )
          })}
        </div>
      ) : null}
    </Wrapper>
  )
}
