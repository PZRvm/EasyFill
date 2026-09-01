import { useMemo, useState } from 'react'
import { ArrowRight, Ban, FileSpreadsheet, RotateCcw } from 'lucide-react'
import styled from 'styled-components'
import type { FillTaskState, TaskStatus } from '@shared/contracts/task'
import { Button } from '../../../components/Button/Button'
import { EmptyState } from '../../../components/EmptyState/EmptyState'
import { formatBytes, formatTaskTimestamp } from '../../../features/format'
import { taskStatusMeta } from '../../../features/task-status'

type TaskFilter = 'all' | 'active' | 'pending' | 'completed' | 'recoverable'
type TaskActionKind = 'cancel' | 'retry'

interface TaskListProps {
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

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};

  .task-list__toolbar,
  .task-list__identity,
  .task-list__status,
  .task-list__actions {
    display: flex;
    align-items: center;
  }

  /* 筛选条独立成一张窄条纸面，与下方卡片网格同层排布。 */
  .task-list__toolbar {
    min-height: 52px;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .task-list__filters {
    display: flex;
    flex-wrap: wrap;
    gap: ${({ theme }) => theme.spacing.xs};
  }

  .task-list__filter {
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

  .task-list__filter:hover {
    color: ${({ theme }) => theme.colors.text.primary};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .task-list__filter:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-list__filter:active {
    transform: translateY(1px);
  }

  .task-list__filter--active,
  .task-list__filter--active:hover {
    color: ${({ theme }) => theme.colors.text.link};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-list__count,
  .task-list__file,
  .task-list__cell-label {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-list__count {
    flex: 0 0 auto;
    font-variant-numeric: tabular-nums;
  }

  /* 网格卡片列表：列数随窗口宽度自适应（约 1440 三列 / 1100 两列 / 900 单列），
     卡片之间保留 16px 间隙，不使用共享表头。 */
  .task-list__grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
    gap: ${({ theme }) => theme.spacing.lg};
    align-items: stretch;
  }

  /* 任务卡片：白纸面 + 1px 薄雾描边的静止平面形态；卡片本身不带 hover
     反馈，交互反馈只属于筛选与操作按钮。 */
  .task-list__card {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle});
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .task-list__identity {
    min-width: 0;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .task-list__file-icon {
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

  .task-list__identity-copy {
    min-width: 0;
  }

  .task-list__name,
  .task-list__file {
    margin: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .task-list__name {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-list__file {
    margin-top: ${({ theme }) => theme.spacing.xs};
  }

  /* 状态 / 材料 / 更新三行元信息随卡片携带微标签，替代共享列头。 */
  .task-list__meta {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    margin: 0;
  }

  .task-list__meta-row {
    display: grid;
    grid-template-columns: 40px minmax(0, 1fr);
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .task-list__cell-label {
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-list__meta-value {
    margin: 0;
    min-width: 0;
  }

  .task-list__status {
    width: fit-content;
    gap: ${({ theme }) => theme.spacing.xs};
    min-height: 28px;
    padding: 0 ${({ theme }) => theme.spacing.sm};
    border-radius: ${({ theme }) => theme.radii.sm};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-list__status--neutral {
    color: ${({ theme }) => theme.colors.text.secondary};
    background: ${({ theme }) => theme.colors.statusSurface.missing};
  }

  .task-list__status--processing {
    color: ${({ theme }) => theme.colors.fileStatus.processing};
    background: ${({ theme }) => theme.colors.fileStatus.processingSurface};
  }

  .task-list__status--attention {
    color: ${({ theme }) => theme.colors.text.warning};
    background: ${({ theme }) => theme.colors.statusSurface.inferred};
  }

  .task-list__status--success {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .task-list__status--danger {
    color: ${({ theme }) => theme.colors.text.danger};
    background: ${({ theme }) => theme.colors.statusSurface.conflict};
  }

  .task-list__status--processing svg {
    animation: task-list-spin 1.2s linear infinite;
  }

  .task-list__cell-value {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
  }

  /* 操作区锚定卡片底部，保持同排卡片动作对齐。 */
  .task-list__actions {
    min-width: 0;
    justify-content: flex-end;
    gap: ${({ theme }) => theme.spacing.sm};
    margin-top: auto;
    padding-top: ${({ theme }) => theme.spacing.sm};
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .task-list__skeleton {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .task-list__skeleton-label {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }

  .task-list__skeleton-card {
    height: 220px;
    border: 1px solid ${({ theme }) => theme.colors.border.subtle});
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.default};
    animation: task-list-pulse 1.2s ease-in-out infinite alternate;
  }

  @keyframes task-list-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @keyframes task-list-pulse {
    from {
      opacity: 0.48;
    }

    to {
      opacity: 1;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .task-list__filter {
      transition: none;
    }

    .task-list__status--processing svg,
    .task-list__skeleton-card {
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

function getFileSummary(task: FillTaskState): string {
  const files = [task.targetFile, ...(task.sourceFiles ?? [])].filter(
    (file): file is NonNullable<typeof file> => file !== undefined
  )
  if (files.length === 0) return '尚未选择任务文件'
  const totalBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0)
  return `${files.length} 个文件 · ${formatBytes(totalBytes)}`
}

function getOpenActionLabel(status: TaskStatus): string {
  if (status === 'draft') return '继续配置'
  if (status === 'awaiting_user_input') return '处理风险'
  if (status === 'awaiting_confirmation') return '继续审核'
  if (status === 'completed') return '查看结果'
  return '查看详情'
}

function TaskListSkeleton(): React.JSX.Element {
  return (
    <div className="task-list__skeleton" role="status" aria-live="polite">
      <span className="task-list__skeleton-label">正在读取任务队列</span>
      {Array.from({ length: 4 }, (_, index) => (
        <span className="task-list__skeleton-card" aria-hidden="true" key={index} />
      ))}
    </div>
  )
}

// 网格卡片列表只负责密集展示和合法动作分流；状态跳转由页面统一调用 getTaskRoute。
export function TaskList({
  tasks,
  loading,
  busyTaskId,
  busyAction,
  canCreateTask,
  onCreateTask,
  onOpenTask,
  onCancelTask,
  onRetryTask
}: TaskListProps): React.JSX.Element {
  const [filter, setFilter] = useState<TaskFilter>('all')
  const filteredTasks = useMemo(
    () => tasks.filter((task) => matchesFilter(task.status, filter)),
    [filter, tasks]
  )

  return (
    <Wrapper as="section" aria-label="任务队列">
      <div className="task-list__toolbar">
        <div className="task-list__filters" role="group" aria-label="按状态筛选">
          {filterOptions.map((option) => (
            <button
              className={`task-list__filter${
                filter === option.value ? ' task-list__filter--active' : ''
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
        <span className="task-list__count">当前 {filteredTasks.length} 个</span>
      </div>

      {loading ? <TaskListSkeleton /> : null}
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
        <div className="task-list__grid">
          {filteredTasks.map((task) => {
            const statusMeta = taskStatusMeta[task.status]
            const StatusIcon = statusMeta.icon
            const canCancel = cancellableStatuses.has(task.status)
            const canRetry =
              (task.status === 'failed' || task.status === 'cancelled') &&
              task.error?.retryable !== false
            const updatedLabel = formatTaskTimestamp(task.updatedAt)
            const materialsSummary = getFileSummary(task)
            const targetFileName = task.targetFile?.fileName ?? task.originalFileName

            return (
              <article
                className="task-list__card"
                aria-label={`${task.name}任务`}
                key={task.taskId}
              >
                <div className="task-list__identity">
                  <span className="task-list__file-icon" aria-hidden="true">
                    <FileSpreadsheet size={18} strokeWidth={1.9} />
                  </span>
                  <div className="task-list__identity-copy">
                    <p className="task-list__name">{task.name}</p>
                    <p className="task-list__file" title={targetFileName}>
                      目标表：{targetFileName}
                    </p>
                  </div>
                </div>
                <dl className="task-list__meta">
                  <div className="task-list__meta-row">
                    <dt className="task-list__cell-label">状态</dt>
                    <dd className="task-list__meta-value">
                      <span className={`task-list__status task-list__status--${statusMeta.tone}`}>
                        <StatusIcon size={14} strokeWidth={2.1} aria-hidden="true" />
                        {statusMeta.label}
                      </span>
                    </dd>
                  </div>
                  <div className="task-list__meta-row">
                    <dt className="task-list__cell-label">材料</dt>
                    <dd className="task-list__cell-value">{materialsSummary}</dd>
                  </div>
                  <div className="task-list__meta-row">
                    <dt className="task-list__cell-label">更新</dt>
                    <dd className="task-list__cell-value">
                      <time dateTime={task.updatedAt}>{updatedLabel}</time>
                    </dd>
                  </div>
                </dl>
                <div className="task-list__actions">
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
