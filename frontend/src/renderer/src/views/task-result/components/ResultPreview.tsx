import { useState } from 'react'
import { FileCheck2, FileSpreadsheet } from 'lucide-react'
import styled from 'styled-components'
import type { FillTaskState, SourceLocation, SourceReference } from '@shared/contracts/task'
import { EmptyState } from '../../../components/EmptyState/EmptyState'
import { StatusBadge } from '../../../components/StatusBadge/StatusBadge'

interface ResultPreviewProps {
  task: FillTaskState
}

const Wrapper = styled.div`
  overflow: hidden;
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.lg};
  background: ${({ theme }) => theme.colors.surface.raised};

  .result-preview__header,
  .result-preview__field,
  .result-preview__field-heading {
    display: flex;
    align-items: center;
  }

  .result-preview__header {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .result-preview__title,
  .result-preview__note,
  .result-preview__field-label,
  .result-preview__field-position,
  .result-preview__field-value {
    margin: 0;
  }

  .result-preview__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .result-preview__note {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .result-preview__list {
    display: grid;
  }

  .result-preview__tabs {
    display: flex;
    gap: ${({ theme }) => theme.spacing.xs};
    padding: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .result-preview__tab {
    padding: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.secondary};
    border: 0;
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .result-preview__tab--active {
    color: ${({ theme }) => theme.colors.text.link};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .result-preview__field {
    min-height: 72px;
    display: grid;
    grid-template-columns: minmax(180px, 0.8fr) minmax(220px, 1.4fr) 110px;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.md} ${({ theme }) => theme.spacing.lg};
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .result-preview__field:first-child {
    border-top: 0;
  }

  .result-preview__field-heading {
    min-width: 0;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .result-preview__field-icon {
    width: 34px;
    height: 34px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .result-preview__field-label,
  .result-preview__field-value {
    overflow: hidden;
    font-size: ${({ theme }) => theme.typography.sizeSm};
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .result-preview__field-label {
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .result-preview__field-position {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .result-preview__field-value--empty {
    color: ${({ theme }) => theme.colors.text.secondary};
  }

  .result-preview__audit {
    grid-column: 1 / -1;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .result-preview__audit summary {
    width: fit-content;
    color: ${({ theme }) => theme.colors.text.link};
    cursor: pointer;
  }

  .result-preview__audit-list {
    display: grid;
    gap: ${({ theme }) => theme.spacing.xs};
    margin: ${({ theme }) => theme.spacing.sm} 0 0;
    padding-left: ${({ theme }) => theme.spacing.lg};
  }

  .result-preview__sheet-wrap {
    overflow-x: auto;
    padding: ${({ theme }) => theme.spacing.lg};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .result-preview__sheet {
    width: 100%;
    min-width: 620px;
    border-collapse: collapse;
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .result-preview__sheet th,
  .result-preview__sheet td {
    padding: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.md};
    text-align: left;
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .result-preview__sheet th {
    color: ${({ theme }) => theme.colors.text.secondary};
    background: ${({ theme }) => theme.colors.surface.default};
  }
`

function getFieldPosition(task: FillTaskState, fieldId: string): string {
  const field = task.formSchema?.fields.find((item) => item.id === fieldId)
  return field ? `${field.sheet}!${field.targetRange}` : '位置待确认'
}

// 审计行使用紧凑来源格式，只呈现公开 DTO 中的文件名和可读位置。
function formatSourceLocation(location: SourceLocation | undefined): string {
  if (!location) return ''
  const parts: string[] = []
  if (location.page !== undefined) parts.push(`第 ${location.page} 页`)
  if (location.sheet && location.range) parts.push(`${location.sheet}!${location.range}`)
  else if (location.sheet) parts.push(`工作表“${location.sheet}”`)
  else if (location.range) parts.push(`区域 ${location.range}`)
  if (location.section) parts.push(`章节“${location.section}”`)
  if (location.paragraph !== undefined) parts.push(`段落 ${location.paragraph}`)
  if (location.lineStart !== undefined && location.lineEnd !== undefined) {
    parts.push(`第 ${location.lineStart}–${location.lineEnd} 行`)
  } else if (location.lineStart !== undefined) {
    parts.push(`第 ${location.lineStart} 行`)
  }
  return parts.join(' · ')
}

function formatSourceReference(source: SourceReference): string {
  const location = formatSourceLocation(source.location)
  return location ? `${source.fileName} · ${location}` : source.fileName
}

function formatSources(sources: SourceReference[]): string {
  if (sources.length === 0) return '无外部来源'
  return sources.map(formatSourceReference).join('；')
}

// 结果预览封装字段位置、最终值和状态展示，不参与任务状态判断。
export function ResultPreview({ task }: ResultPreviewProps): React.JSX.Element {
  const fields = task.report?.fields ?? []
  const [activeTab, setActiveTab] = useState<'fields' | 'excel'>('fields')

  return (
    <Wrapper>
      <section aria-labelledby="result-preview-title">
        <header className="result-preview__header">
          <div>
            <h2 id="result-preview-title" className="result-preview__title">
              结果预览
            </h2>
            {/* 说明条为模式无关的如实口径【阶段 7 步骤 7】：预览表格渲染的是报告中的
                字段映射数据，不直接读取导出的 Excel 文件（旧文案的"Mock 预览"限定
                在 real 模式下失实——报告同样来自真实分析）。 */}
            <p className="result-preview__note">
              预览基于报告中的字段映射数据，不直接读取导出的 Excel 文件。
            </p>
          </div>
          <FileSpreadsheet size={20} strokeWidth={1.9} aria-hidden="true" />
        </header>
        <div className="result-preview__tabs" role="tablist" aria-label="结果预览方式">
          <button
            className={`result-preview__tab${
              activeTab === 'fields' ? ' result-preview__tab--active' : ''
            }`}
            type="button"
            role="tab"
            aria-selected={activeTab === 'fields'}
            onClick={() => setActiveTab('fields')}
          >
            字段明细
          </button>
          <button
            className={`result-preview__tab${
              activeTab === 'excel' ? ' result-preview__tab--active' : ''
            }`}
            type="button"
            role="tab"
            aria-selected={activeTab === 'excel'}
            onClick={() => setActiveTab('excel')}
          >
            Excel 预览
          </button>
        </div>
        {/* 空态文案同为模式无关口径：字段明细缺失与连接模式无关（real/mock 均可能）。 */}
        {fields.length === 0 ? (
          <EmptyState title="暂无字段预览" description="报告已生成，但没有字段明细。" />
        ) : activeTab === 'fields' ? (
          <div className="result-preview__list">
            {fields.map((field) => (
              <div className="result-preview__field" key={field.fieldId}>
                <div className="result-preview__field-heading">
                  <span className="result-preview__field-icon" aria-hidden="true">
                    <FileCheck2 size={16} strokeWidth={1.9} />
                  </span>
                  <div>
                    <p className="result-preview__field-label">{field.label}</p>
                    <p className="result-preview__field-position">
                      {getFieldPosition(task, field.fieldId)}
                    </p>
                  </div>
                </div>
                <p
                  className={`result-preview__field-value${
                    field.finalValue ? '' : ' result-preview__field-value--empty'
                  }`}
                  title={field.finalValue}
                >
                  {field.finalValue || '保持为空'}
                </p>
                <StatusBadge status={field.status} />
                <details className="result-preview__audit">
                  <summary>查看候选、来源与修改记录</summary>
                  <ul className="result-preview__audit-list">
                    {field.candidates.map((candidate, index) => (
                      <li key={`${field.fieldId}-candidate-${index}`}>
                        候选：{candidate.value || '空值'}；来源：{formatSources(candidate.sources)}
                      </li>
                    ))}
                    <li>最终来源：{formatSources(field.sources ?? [])}</li>
                    <li>
                      最终处理：
                      {field.userModified
                        ? '用户手动修改'
                        : field.selectedAlternativeIndex !== undefined
                          ? `采用冲突备选 ${field.selectedAlternativeIndex + 1}`
                          : field.selectedCandidateIndex !== undefined
                            ? `采用候选 ${field.selectedCandidateIndex + 1}`
                            : '沿用自动确认值'}
                    </li>
                  </ul>
                </details>
              </div>
            ))}
          </div>
        ) : (
          <div className="result-preview__sheet-wrap" role="tabpanel">
            <table className="result-preview__sheet">
              <thead>
                <tr>
                  <th scope="col">Sheet / 单元格</th>
                  <th scope="col">字段</th>
                  <th scope="col">写入结果</th>
                  <th scope="col">状态</th>
                </tr>
              </thead>
              <tbody>
                {fields.map((field) => (
                  <tr key={`${field.fieldId}-excel-preview`}>
                    <td>{getFieldPosition(task, field.fieldId)}</td>
                    <td>{field.label}</td>
                    <td>{field.finalValue || '保持为空'}</td>
                    <td>
                      <StatusBadge status={field.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </Wrapper>
  )
}
