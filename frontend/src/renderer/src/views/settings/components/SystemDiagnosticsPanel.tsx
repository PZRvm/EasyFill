import { Database, Download, SearchCheck } from 'lucide-react'
import styled from 'styled-components'
import type { SystemDiagnostics } from '@shared/contracts/system'
import { Button } from '../../../components/Button/Button'

interface SystemDiagnosticsPanelProps {
  diagnostics: SystemDiagnostics
  exporting: boolean
  exportMessage: string
  onExport: () => void
}

const Wrapper = styled.div`
  padding: ${({ theme }) => theme.spacing.lg};
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.lg};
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

  .system-diagnostics__grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: ${({ theme }) => theme.spacing.md};
    margin-top: ${({ theme }) => theme.spacing.lg};
  }

  .system-diagnostics__metric {
    align-items: flex-start;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.md};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .system-diagnostics__metric-value {
    margin-top: ${({ theme }) => theme.spacing.xs};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .system-diagnostics__footer {
    margin-top: ${({ theme }) => theme.spacing.lg};
  }
`

function formatBytes(value: number): string {
  return `${(value / 1024 / 1024).toFixed(1)} MB`
}

// 诊断卡片只展示脱敏摘要，导出动作由 Main 生成受控诊断包。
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
              本地数据与诊断
            </h2>
            <p className="system-diagnostics__note">诊断包不会包含密码、Token 或 Provider 密钥。</p>
          </div>
          <Database size={20} strokeWidth={1.9} aria-hidden="true" />
        </header>
        <div className="system-diagnostics__grid">
          <article className="system-diagnostics__metric">
            <Database size={17} strokeWidth={1.9} aria-hidden="true" />
            <div>
              <p className="system-diagnostics__metric-label">数据库大小</p>
              <p className="system-diagnostics__metric-value">
                {formatBytes(diagnostics.databaseSizeBytes)}
              </p>
            </div>
          </article>
          <article className="system-diagnostics__metric">
            <SearchCheck size={17} strokeWidth={1.9} aria-hidden="true" />
            <div>
              <p className="system-diagnostics__metric-label">索引状态</p>
              <p className="system-diagnostics__metric-value">
                {diagnostics.indexStatus === 'ready' ? '索引就绪' : '状态受限'}
              </p>
            </div>
          </article>
          <article className="system-diagnostics__metric">
            <SearchCheck size={17} strokeWidth={1.9} aria-hidden="true" />
            <div>
              <p className="system-diagnostics__metric-label">已索引资料</p>
              <p className="system-diagnostics__metric-value">
                {diagnostics.indexedFileCount} 份 · {diagnostics.schemaVersion}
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
