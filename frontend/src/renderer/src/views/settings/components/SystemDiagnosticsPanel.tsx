import { Activity, Database, Download, FolderOpen, HardDrive, ListChecks } from 'lucide-react'
import styled from 'styled-components'
import type { SystemDiagnostics } from '@shared/contracts/system'
import { Button } from '../../../components/Button/Button'
import { formatBytes } from '../../../features/format'

interface SystemDiagnosticsPanelProps {
  diagnostics: SystemDiagnostics
  exporting: boolean
  exportMessage: string
  onExport: () => void
}

const Wrapper = styled.div`
  padding: ${({ theme }) => theme.spacing.lg};
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.md};
  background: ${({ theme }) => theme.colors.surface.raised};

  .system-diagnostics__header,
  .system-diagnostics__metric,
  .system-diagnostics__footer {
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
    grid-template-columns: repeat(4, minmax(0, 1fr));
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

// 诊断面板只渲染 Main 统计的真实存储摘要；计数为当前登录用户的任务与资料条目数。
export function SystemDiagnosticsPanel({
  diagnostics,
  exporting,
  exportMessage,
  onExport
}: SystemDiagnosticsPanelProps): React.JSX.Element {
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
              <p className="system-diagnostics__metric-label">本地存储占用</p>
              <p className="system-diagnostics__metric-value">
                {formatBytes(diagnostics.storageBytes)}
              </p>
            </div>
          </article>
          <article className="system-diagnostics__metric">
            <ListChecks size={17} strokeWidth={1.9} aria-hidden="true" />
            <div className="system-diagnostics__metric-copy">
              <p className="system-diagnostics__metric-label">任务数量</p>
              <p className="system-diagnostics__metric-value">{diagnostics.taskCount} 个任务</p>
            </div>
          </article>
          <article className="system-diagnostics__metric">
            <FolderOpen size={17} strokeWidth={1.9} aria-hidden="true" />
            <div className="system-diagnostics__metric-copy">
              <p className="system-diagnostics__metric-label">资料条目</p>
              <p className="system-diagnostics__metric-value">
                {diagnostics.libraryEntryCount} 个条目
              </p>
            </div>
          </article>
          <article className="system-diagnostics__metric">
            <Database size={17} strokeWidth={1.9} aria-hidden="true" />
            <div className="system-diagnostics__metric-copy">
              <p className="system-diagnostics__metric-label">数据库</p>
              <p className="system-diagnostics__metric-value">
                {formatBytes(diagnostics.databaseSizeBytes)} · {diagnostics.schemaVersion}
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
