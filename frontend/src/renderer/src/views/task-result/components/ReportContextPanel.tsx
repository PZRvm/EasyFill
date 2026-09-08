import { Cpu, FileStack, GitBranch } from 'lucide-react'
import styled from 'styled-components'
import type { FillReport } from '@shared/contracts/task'

// 报告上下文面板【阶段 8 步骤 5】：纯渲染 spec §4.9 报告契约的上下文三元组——
// 分析版本号、ProviderBinding 四元组（providerId/modelId/adapterVersion/
// capabilityVersion）与来源文件清单（fileName + contentHash 短显前 8 位）。
// 数据全部来自 FillReport（loadAggregate 读回派生时由任务状态注入），本组件
// 不发起任何 IPC、不回退猜测：可选字段缺省时如实标注"未登记"。
interface ReportContextPanelProps {
  report: FillReport
}

/** contentHash 短显长度：前 8 位足够人眼比对，避免完整哈希撑破侧栏。 */
const HASH_SHORT_LENGTH = 8

const Wrapper = styled.div`
  overflow: hidden;
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.lg};
  background: ${({ theme }) => theme.colors.surface.raised};

  .report-context__header {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .report-context__title,
  .report-context__note,
  .report-context__value {
    margin: 0;
  }

  .report-context__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .report-context__body {
    display: grid;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
  }

  .report-context__section {
    display: grid;
    gap: ${({ theme }) => theme.spacing.xs};
  }

  .report-context__section-title {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.xs};
    margin: 0;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .report-context__grid {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: ${({ theme }) => theme.spacing.xs} ${({ theme }) => theme.spacing.md};
    margin: 0;
  }

  .report-context__label {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
  }

  .report-context__value {
    overflow: hidden;
    font-size: ${({ theme }) => theme.typography.sizeXs};
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .report-context__files {
    display: grid;
    gap: ${({ theme }) => theme.spacing.xs};
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .report-context__file {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.sm};
    min-width: 0;
  }

  .report-context__file-name {
    overflow: hidden;
    min-width: 0;
    font-size: ${({ theme }) => theme.typography.sizeXs};
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .report-context__file-hash {
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
  }

  .report-context__empty {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }
`

// 报告上下文展示：版本 / Provider 四元组 / 来源文件清单（哈希短显）。
export function ReportContextPanel({ report }: ReportContextPanelProps): React.JSX.Element {
  const binding = report.providerBinding

  return (
    <Wrapper as="section" aria-labelledby="report-context-title">
      <header className="report-context__header">
        <Cpu size={18} strokeWidth={1.9} aria-hidden="true" />
        <h2 id="report-context-title" className="report-context__title">
          分析上下文
        </h2>
      </header>
      <div className="report-context__body">
        <section className="report-context__section" aria-label="分析版本">
          <h3 className="report-context__section-title">
            <GitBranch size={14} strokeWidth={1.9} aria-hidden="true" />
            分析版本
          </h3>
          <p className="report-context__value">v{report.analysisVersion}</p>
        </section>
        <section className="report-context__section" aria-label="Provider 信息">
          <h3 className="report-context__section-title">
            <Cpu size={14} strokeWidth={1.9} aria-hidden="true" />
            Provider
          </h3>
          <dl className="report-context__grid">
            <dt className="report-context__label">Provider 标识</dt>
            <dd className="report-context__value" title={binding.providerId}>
              {binding.providerId}
            </dd>
            <dt className="report-context__label">模型</dt>
            <dd className="report-context__value" title={binding.modelId}>
              {binding.modelId}
            </dd>
            <dt className="report-context__label">适配器版本</dt>
            <dd className="report-context__value" title={binding.adapterVersion}>
              {binding.adapterVersion}
            </dd>
            <dt className="report-context__label">能力版本</dt>
            <dd className="report-context__value" title={binding.capabilityVersion}>
              {binding.capabilityVersion ?? '未登记'}
            </dd>
          </dl>
        </section>
        <section className="report-context__section" aria-label="来源文件清单">
          <h3 className="report-context__section-title">
            <FileStack size={14} strokeWidth={1.9} aria-hidden="true" />
            来源文件（{report.sourceFiles.length} 份）
          </h3>
          {report.sourceFiles.length === 0 ? (
            <p className="report-context__empty">本版本报告没有登记来源文件。</p>
          ) : (
            <ul className="report-context__files">
              {report.sourceFiles.map((file) => (
                <li className="report-context__file" key={file.sourceId}>
                  <span className="report-context__file-name" title={file.fileName}>
                    {file.fileName}
                  </span>
                  <span
                    className="report-context__file-hash"
                    title={`内容指纹 ${file.contentHash.slice(0, HASH_SHORT_LENGTH)}`}
                  >
                    {file.contentHash.slice(0, HASH_SHORT_LENGTH)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </Wrapper>
  )
}
