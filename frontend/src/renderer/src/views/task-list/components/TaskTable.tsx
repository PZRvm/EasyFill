import { useMemo, useState } from 'react'
import { ArrowRight, CircleAlert, CircleCheck, Clock3, ListChecks, RotateCcw } from 'lucide-react'
import styled from 'styled-components'
import type { FillTaskState, TaskStatus } from '@shared/contracts/task'
import { Button } from '../../../components/Button/Button'
import { EmptyState } from '../../../components/EmptyState/EmptyState'
import { LoadingState } from '../../../components/LoadingState/LoadingState'

type TaskFilter = 'all' | 'active' | 'pending' | 'completed' | 'failed'

interface TaskTableProps {
  tasks: FillTaskState[]
  loading: boolean
  retryingTaskId: string | null
  canCreateTask: boolean
  onCreateTask: () => void
  onTaskAction: (task: FillTaskState) => void
}

const filterOptions: ReadonlyArray<{ value: TaskFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'active', label: '进行中' },
  { value: 'pending', label: '待处理' },
  { value: 'completed', label: '已完成' },
  { value: 'failed', label: '失败' }
]

const statusLabels: Record<TaskStatus, string> = {
  pending_analysis: '等待分析',
  analyzing: '分析结构',
  retrieving: '检索资料',
  awaiting_user_input: '待处理风险',
  awaiting_confirmation: '待确认',
  filling: '写入表格',
  validating: '结果校验',
  completed: '已完成',
  failed: '失败'
}

const Wrapper = styled.div`
  overflow: hidden;
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.lg};
  background: ${({ theme }) => theme.colors.surface.raised};

  .task-table__toolbar,
  .task-table__row,
  .task-table__identity,
  .task-table__status,
  .task-table__meta {
    display: flex;
    align-items: center;
  }

  .task-table__toolbar {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.md} ${({ theme }) => theme.spacing.lg};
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
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.transparent};
  }

  .task-table__filter:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-table__filter--active {
    color: ${({ theme }) => theme.colors.text.link};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-table__count,
  .task-table__file,
  .task-table__meta {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-table__columns,
  .task-table__row {
    display: grid;
    grid-template-columns: minmax(250px, 1.7fr) minmax(130px, 0.7fr) 120px 136px;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: 0 ${({ theme }) => theme.spacing.lg};
  }

  .task-table__columns {
    min-height: 42px;
    color: ${({ theme }) => theme.colors.text.secondary};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-table__row {
    min-height: 84px;
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .task-table__identity {
    min-width: 0;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .task-table__file-icon {
    width: 38px;
    height: 38px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-table__name,
  .task-table__file,
  .task-table__meta {
    margin: 0;
  }

  .task-table__name {
    overflow: hidden;
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .task-table__file,
  .task-table__meta {
    margin-top: ${({ theme }) => theme.spacing.xs};
  }

  .task-table__status {
    width: fit-content;
    gap: ${({ theme }) => theme.spacing.xs};
    min-height: 28px;
    padding: 0 ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.xl};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-table__status--failed {
    color: ${({ theme }) => theme.colors.text.danger};
    background: ${({ theme }) => theme.colors.statusSurface.conflict};
  }

  .task-table__status--completed {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .task-table__action {
    justify-self: end;
  }

  @media (max-width: 1040px) {
    .task-table__columns,
    .task-table__row {
      grid-template-columns: minmax(220px, 1.4fr) 120px 116px;
    }

    .task-table__created-column,
    .task-table__meta {
      display: none;
    }
  }
`

function matchesFilter(status: TaskStatus, filter: TaskFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'active') return ['pending_analysis', 'analyzing', 'retrieving'].includes(status)
  if (filter === 'pending') {
    return ['awaiting_user_input', 'awaiting_confirmation', 'filling', 'validating'].includes(
      status
    )
  }
  return status === filter
}

// 表格组件集中管理纯展示筛选，任务恢复和重试仍由页面入口调用业务 API。
export function TaskTable({
  tasks,
  loading,
  retryingTaskId,
  canCreateTask,
  onCreateTask,
  onTaskAction
}: TaskTableProps): React.JSX.Element {
  const [filter, setFilter] = useState<TaskFilter>('all')
  const filteredTasks = useMemo(
    () => tasks.filter((task) => matchesFilter(task.status, filter)),
    [filter, tasks]
  )

  return (
    <Wrapper as="section" aria-label="任务列表">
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
        <span className="task-table__count">{filteredTasks.length} 个任务</span>
      </div>

      {loading ? <LoadingState label="正在读取任务" /> : null}
      {!loading && filteredTasks.length === 0 ? (
        <EmptyState
          title={tasks.length === 0 ? '还没有填表任务' : '当前筛选没有任务'}
          description={
            tasks.length === 0
              ? '选择一个 Excel 模板，开始第一次可信填表。'
              : '切换状态筛选，查看其他任务。'
          }
          action={
            tasks.length === 0 ? (
              <Button variant="primary" disabled={!canCreateTask} onClick={onCreateTask}>
                新建任务
              </Button>
            ) : undefined
          }
        />
      ) : null}
      {!loading && filteredTasks.length > 0 ? (
        <div>
          <div className="task-table__columns" aria-hidden="true">
            <span>任务与模板</span>
            <span>当前状态</span>
            <span className="task-table__created-column">创建时间</span>
            <span />
          </div>
          {filteredTasks.map((task) => {
            const isFailed = task.status === 'failed'
            const isCompleted = task.status === 'completed'
            const ActionIcon = isFailed ? RotateCcw : ArrowRight
            const actionLabel = isFailed
              ? '重试'
              : isCompleted
                ? '查看结果'
                : ['awaiting_user_input', 'awaiting_confirmation'].includes(task.status)
                  ? '继续处理'
                  : '查看进度'

            return (
              <article className="task-table__row" key={task.taskId}>
                <div className="task-table__identity">
                  <span className="task-table__file-icon" aria-hidden="true">
                    <ListChecks size={19} strokeWidth={1.9} />
                  </span>
                  <div>
                    <p className="task-table__name">{task.name}</p>
                    <p className="task-table__file">{task.originalFileName}</p>
                  </div>
                </div>
                <span
                  className={`task-table__status${
                    isFailed
                      ? ' task-table__status--failed'
                      : isCompleted
                        ? ' task-table__status--completed'
                        : ''
                  }`}
                >
                  {isFailed ? (
                    <CircleAlert size={14} strokeWidth={2.1} aria-hidden="true" />
                  ) : isCompleted ? (
                    <CircleCheck size={14} strokeWidth={2.1} aria-hidden="true" />
                  ) : (
                    <Clock3 size={14} strokeWidth={2.1} aria-hidden="true" />
                  )}
                  {statusLabels[task.status]}
                </span>
                <time className="task-table__meta" dateTime={task.createdAt}>
                  2026-08-17
                </time>
                <div className="task-table__action">
                  <Button
                    variant={isFailed ? 'outlined' : 'primary'}
                    isLoading={retryingTaskId === task.taskId}
                    loadingLabel="正在重试"
                    leadingIcon={<ActionIcon size={15} strokeWidth={2} aria-hidden="true" />}
                    onClick={() => onTaskAction(task)}
                  >
                    {actionLabel}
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
