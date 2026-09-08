import { Trash2 } from 'lucide-react'
import styled from 'styled-components'
import type { BackendConnection } from '@shared/contracts/settings'
import type { CleanupSummary, FillTaskState } from '@shared/contracts/task'
import { Button } from '../../../components/Button/Button'
import { Dialog } from '../../../components/Dialog/Dialog'

interface DeleteTaskDialogProps {
  // 待删除任务（null 即关闭）；删除动作只消费 taskId，语义与阶段 2 的 tasks.delete 零变更。
  task: FillTaskState | null
  // 连接模式：remoteFiles=null 时区分「Mock 模式说明」与「real 不可达降级」两态。
  backendConnection: BackendConnection
  // 清理范围摘要（null = 读取中）；本地计数与服务端临时文件状态同源一次取齐。
  summary: CleanupSummary | null
  // 摘要读取失败：本地计数也不可得时如实标注，不伪造任何清理状态。
  summaryFailed: boolean
  deleting: boolean
  onCancel: () => void
  onConfirm: () => void
}

// 服务端临时文件清理状态四态文案：deleted/expired 表达「已清理」语义，
// pending/failed 如实呈现当前状态（计划 §2.3：不可达不伪造“已清理”）。
const cleanupStatusMeta = {
  pending: { label: '待清理', tone: 'pending' },
  deleted: { label: '已清理', tone: 'ok' },
  expired: { label: '已过期清理', tone: 'ok' },
  failed: { label: '清理失败', tone: 'danger' }
} as const

// 删除确认对话框【阶段 8 步骤 7】：在既有删除动作（tasks.delete，零变更）之前
// 展示清理范围——本地副本/产物计数 + 服务端临时文件状态三态（有行 / real 降级 /
// mock 说明）。数据经页面层调 getCleanupSummary 汇总，组件只负责呈现。
export function DeleteTaskDialog({
  task,
  backendConnection,
  summary,
  summaryFailed,
  deleting,
  onCancel,
  onConfirm
}: DeleteTaskDialogProps): React.JSX.Element {
  const remoteFiles = summary?.remoteFiles ?? null
  return (
    <Wrapper>
      <Dialog
        open={task !== null}
        title="删除任务"
        description={task ? `将删除「${task.name}」，删除后无法恢复。` : undefined}
        onClose={onCancel}
        footer={
          <>
            <Button variant="secondary" disabled={deleting} onClick={onCancel}>
              取消
            </Button>
            <Button
              variant="danger"
              isLoading={deleting}
              loadingLabel="正在删除"
              leadingIcon={<Trash2 size={15} strokeWidth={2} aria-hidden="true" />}
              onClick={onConfirm}
            >
              确认删除
            </Button>
          </>
        }
      >
        <section className="delete-task-dialog__scope" aria-label="清理范围">
          <h3 className="delete-task-dialog__scope-title">删除时将清理以下内容</h3>
          {summaryFailed ? (
            // 摘要读取失败：如实标注，不展示任何猜测的计数或状态。
            <p className="delete-task-dialog__note delete-task-dialog__note--degraded">
              无法读取清理范围，确认删除仍会按本地数据执行清理。
            </p>
          ) : summary === null ? (
            <p className="delete-task-dialog__note">正在读取清理范围……</p>
          ) : (
            <>
              <p className="delete-task-dialog__local">
                本地副本 {summary.localFileCount} 个文件，产物 {summary.localArtifactCount} 个。
              </p>
              {remoteFiles !== null ? (
                remoteFiles.length > 0 ? (
                  <ul className="delete-task-dialog__remote-list">
                    {remoteFiles.map((file, index) => {
                      const meta = cleanupStatusMeta[file.cleanupStatus]
                      return (
                        // 摘要可含跨版本同名文件多行，fileName 不唯一——行索引作 key。
                        <li
                          className="delete-task-dialog__remote-row"
                          key={`${file.fileName}-${index}`}
                        >
                          <span className="delete-task-dialog__remote-name" title={file.fileName}>
                            {file.fileName}
                          </span>
                          <span className="delete-task-dialog__remote-role">
                            {file.isTarget ? '目标表' : '来源材料'}
                          </span>
                          <span
                            className={`delete-task-dialog__badge delete-task-dialog__badge--${meta.tone}`}
                          >
                            {meta.label}
                          </span>
                        </li>
                      )
                    })}
                  </ul>
                ) : (
                  <p className="delete-task-dialog__note">服务端当前没有登记中的临时文件。</p>
                )
              ) : backendConnection === 'mock' ? (
                // mock 链路没有服务端登记（引擎不产生远端临时文件），固定说明。
                <p className="delete-task-dialog__note">Mock 模式不产生服务端临时文件。</p>
              ) : (
                // real 模式但远端查询失败：remoteFiles=null 是降级信号，如实呈现。
                <p className="delete-task-dialog__note delete-task-dialog__note--degraded">
                  无法获取服务端清理状态。
                </p>
              )}
            </>
          )}
        </section>
      </Dialog>
    </Wrapper>
  )
}

const Wrapper = styled.div`
  .delete-task-dialog__scope {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .delete-task-dialog__scope-title,
  .delete-task-dialog__local,
  .delete-task-dialog__note,
  .delete-task-dialog__remote-row {
    margin: 0;
  }

  .delete-task-dialog__scope-title {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .delete-task-dialog__local {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-variant-numeric: tabular-nums;
  }

  .delete-task-dialog__note {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  /* 降级说明（读取失败 / 服务端不可达）：用警示语义与普通说明区分。 */
  .delete-task-dialog__note--degraded {
    color: ${({ theme }) => theme.colors.text.warning};
  }

  .delete-task-dialog__remote-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: grid;
    gap: ${({ theme }) => theme.spacing.xs};
  }

  .delete-task-dialog__remote-row {
    min-width: 0;
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .delete-task-dialog__remote-name {
    min-width: 0;
    flex: 1 1 auto;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .delete-task-dialog__remote-role {
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  /* 清理状态徽标（文字标签，非图标语义）：ok=已清理族、pending=待清理、danger=失败。 */
  .delete-task-dialog__badge {
    flex: 0 0 auto;
    min-height: 22px;
    display: inline-flex;
    align-items: center;
    padding: 0 ${({ theme }) => theme.spacing.xs};
    border-radius: ${({ theme }) => theme.radii.sm};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .delete-task-dialog__badge--ok {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .delete-task-dialog__badge--pending {
    color: ${({ theme }) => theme.colors.text.secondary};
    background: ${({ theme }) => theme.colors.statusSurface.missing};
  }

  .delete-task-dialog__badge--danger {
    color: ${({ theme }) => theme.colors.text.danger};
    background: ${({ theme }) => theme.colors.statusSurface.conflict};
  }
`
