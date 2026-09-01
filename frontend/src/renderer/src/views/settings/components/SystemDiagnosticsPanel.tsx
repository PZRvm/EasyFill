import { Activity, CircleAlert, CircleCheck, Download, FileClock, HardDrive } from 'lucide-react'
import styled from 'styled-components'
import type { SystemDiagnostics } from '@shared/contracts/system'
import { Button } from '../../../components/Button/Button'

interface SystemDiagnosticsPanelProps {
  diagnostics: SystemDiagnostics
  exporting: boolean
  exportMessage: string
  onExport: () => void
}

const diagnosticStatusLabels: Record<
  SystemDiagnostics['indexStatus'],
  { label: string; tone: 'success' | 'processing' | 'warning' | 'danger' }
> = {
  ready: { label: '任务服务可用', tone: 'success' },
  indexing: { label: '正在刷新客户端状态', tone: 'processing' },
  degraded: { label: '任务诊断需关注', tone: 'warning' },
  failed: { label: '任务诊断不可用', tone: 'danger' }
}

const Wrapper = styled.div`
  padding: ${({ theme }) => theme.spacing.lg};
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.md};
  background: ${({ theme }) => theme.colors.surface.raised};

  .system-diagnostics__header,
  .system-diagnostics__metric,
  .system-diagnostics__footer,
  .system-diagnostics__status {
    display: flex;
    align-items: center;
  }

  .system-diagnostics__header,
  .system-diagnostics__footer {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .system-diagnostics__title,
  .system-diagnostics__note,
  .system-diagnostics__metric-label,
  .system-diagnostics__metric-value,
  .system-diagnostics__message {
    margin: 0;
  }

  .system-diagnostics__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .system-diagnostics__note,
  .system-diagnostics__metric-label,
  .system-diagnostics__message {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .system-diagnostics__note {
    max-width: 70ch;
    margin-top: ${({ theme }) => theme.spacing.xs};
  }

  .system-diagnostics__grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: ${({ theme }) => theme.spacing.md};
    margin-top: ${({ theme }) => theme.spacing.lg};
  }

  .system-diagnostics__metric {
    min-width: 0;
    align-items: flex-start;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.md};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .system-diagnostics__metric-copy {
    min-width: 0;
  }

  .system-diagnostics__metric-value {
    margin-top: ${({ theme }) => theme.spacing.xs};
    overflow: hidden;
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .system-diagnostics__status {
    width: fit-content;
    gap: ${({ theme }) => theme.spacing.xs};
    min-height: 26px;
    padding: 0 ${({ theme }) => theme.spacing.sm};
    border-radius: ${({ theme }) => theme.radii.sm};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .system-diagnostics__status--success {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .system-diagnostics__status--processing {
    color: ${({ theme }) => theme.colors.fileStatus.processing};
    background: ${({ theme }) => theme.colors.fileStatus.processingSurface};
  }

  .system-diagnostics__status--warning {
    color: ${({ theme }) => theme.colors.text.warning};
    background: ${({ theme }) => theme.colors.statusSurface.inferred};
  }

  .system-diagnostics__status--danger {
    color: ${({ theme }) => theme.colors.text.danger};
    background: ${({ theme }) => theme.colors.statusSurface.conflict};
  }

  .system-diagnostics__footer {
    margin-top: ${({ theme }) => theme.spacing.lg};
  }

  .system-diagnostics__message {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  @media (max-width: 980px) {
    .system-diagnostics__grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
`

function formatBytes(value: number): string {
  return `${(value / 1024 / 1024).toFixed(1)} MB`
}

// 旧诊断字段只在此翻译为客户端与任务兼容语义，不向现行界面泄漏旧业务模型。
export function SystemDiagnosticsPanel({
  diagnostics,
  exporting,
  exportMessage,
  onExport
}: SystemDiagnosticsPanelProps): React.JSX.Element {
  const taskStatus = diagnosticStatusLabels[diagnostics.indexStatus]
  const TaskStatusIcon = taskStatus.tone === 'success' ? CircleCheck : CircleAlert

  return (
    <Wrapper>
      <section aria-labelledby="system-diagnostics-title">
        <header className="system-diagnostics__header">
          <div>
            <h2 id="system-diagnostics-title" className="system-diagnostics__title">
              本地任务与诊断
            </h2>
            <p className="system-diagnostics__note">
              只展示客户端运行摘要；导出包由 Main 受控生成，不包含认证凭据。
            </p>
          </div>
          <Activity size={20} strokeWidth={1.9} aria-hidden="true" />
        </header>
        <div className="system-diagnostics__grid">
          <article className="system-diagnostics__metric">
            <HardDrive size={17} strokeWidth={1.9} aria-hidden="true" />
            <div className="system-diagnostics__metric-copy">
              <p className="system-diagnostics__metric-label">任务存储占用</p>
              <p className="system-diagnostics__metric-value">
                {formatBytes(diagnostics.databaseSizeBytes)}
              </p>
            </div>
          </article>
          <article className="system-diagnostics__metric">
            <Activity size={17} strokeWidth={1.9} aria-hidden="true" />
            <div className="system-diagnostics__metric-copy">
              <p className="system-diagnostics__metric-label">客户端状态</p>
              <p
                className={`system-diagnostics__status system-diagnostics__status--${taskStatus.tone}`}
              >
                <TaskStatusIcon size={14} strokeWidth={2.1} aria-hidden="true" />
                {taskStatus.label}
              </p>
            </div>
          </article>
          <article className="system-diagnostics__metric">
            <FileClock size={17} strokeWidth={1.9} aria-hidden="true" />
            <div className="system-diagnostics__metric-copy">
              <p className="system-diagnostics__metric-label">兼容记录摘要</p>
              <p className="system-diagnostics__metric-value">
                {diagnostics.indexedFileCount} 条 · {diagnostics.schemaVersion}
              </p>
            </div>
          </article>
        </div>
        <footer className="system-diagnostics__footer">
          <p className="system-diagnostics__message" role="status">
            {exportMessage ||
              `最近检查：${new Date(diagnostics.checkedAt).toLocaleString('zh-CN')}`}
          </p>
          <Button
            variant="outlined"
            isLoading={exporting}
            loadingLabel="正在导出"
            leadingIcon={<Download size={16} strokeWidth={1.9} aria-hidden="true" />}
            onClick={onExport}
          >
            导出诊断包
          </Button>
        </footer>
      </section>
    </Wrapper>
  )
}
