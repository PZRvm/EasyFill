import { useEffect, useState } from 'react'
import { FileCheck2, FileSpreadsheet } from 'lucide-react'
import styled from 'styled-components'
import type { EasyFillError } from '@shared/errors'
import type {
  FillTaskState,
  OutputPreview,
  SourceLocation,
  SourceReference
} from '@shared/contracts/task'
import { EmptyState } from '../../../components/EmptyState/EmptyState'
import { ErrorPanel } from '../../../components/ErrorPanel/ErrorPanel'
import { LoadingState } from '../../../components/LoadingState/LoadingState'
import { StatusBadge } from '../../../components/StatusBadge/StatusBadge'
import { easyfillApi } from '../../../services/easyfill-api'

// 结果预览【阶段 8 步骤 5】：
// - "字段明细" Tab 保留报告字段映射（最终值/状态/来源/人工操作），并为每个字段行
//   提供稳定锚点（result-field-<fieldId>），供校验问题面板"定位字段"联动滚动；
// - "Excel 预览" Tab 升级为读真实输出产物文件（window.easyfill.tasks.readOutputPreview，
//   Main 用 exceljs 读回矩阵 DTO），渲染真实矩阵表格（含截断与合并区数量说明）；
//   无输出产物或读取失败时如实展示提示/错误态，并以既有字段映射表作为降级内容。

interface ResultPreviewProps {
  task: FillTaskState
  /** 校验问题面板发起的字段定位请求（nonce 保证重复点击同一字段也会重新定位）。 */
  locateRequest: { fieldId: string; nonce: number } | null
}

/** 预览矩阵列数上限与 Main 端契约一致（截断提示文案使用）。 */
const PREVIEW_COLUMN_LIMIT = 40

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
  .result-preview__field-value,
  .result-preview__meta,
  .result-preview__fallback-title,
  .result-preview__sheet-name {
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

  /* 校验问题定位的高亮行：被定位的字段行以焦点色边框短暂强调（保留至下次定位）。 */
  .result-preview__field--located {
    border-left: 3px solid ${({ theme }) => theme.colors.border.focus};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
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

  /* 真实输出矩阵表：表头列字母与行号列使用等宽小字号，单元格内容原样呈现。 */
  .result-preview__matrix-wrap {
    overflow-x: auto;
    padding: ${({ theme }) => theme.spacing.lg};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .result-preview__matrix {
    width: 100%;
    min-width: 620px;
    border-collapse: collapse;
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .result-preview__matrix th,
  .result-preview__matrix td {
    max-width: 220px;
    overflow: hidden;
    padding: ${({ theme }) => theme.spacing.xs} ${({ theme }) => theme.spacing.sm};
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .result-preview__matrix th {
    color: ${({ theme }) => theme.colors.text.secondary};
    background: ${({ theme }) => theme.colors.surface.default};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    font-variant-numeric: tabular-nums;
  }

  .result-preview__matrix-meta {
    display: flex;
    flex-wrap: wrap;
    gap: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.md} ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .result-preview__meta {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
  }

  .result-preview__meta--truncated {
    color: ${({ theme }) => theme.colors.text.warning};
  }

  /* 读取失败/无产物时的降级块：错误面板下方呈现既有字段映射表作为替代内容。 */
  .result-preview__fallback {
    display: grid;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
  }

  .result-preview__fallback-title {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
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

/** 1 起始列号 → Excel 列字母（1→A、26→Z、27→AA），矩阵表头与目标表口径一致。 */
function columnLetter(column: number): string {
  let remaining = column
  let letters = ''
  while (remaining > 0) {
    const remainder = (remaining - 1) % 26
    letters = String.fromCharCode(65 + remainder) + letters
    remaining = Math.floor((remaining - 1) / 26)
  }
  return letters
}

// 结果预览封装字段位置、最终值、状态与真实输出矩阵展示，不参与任务状态判断。
export function ResultPreview({ task, locateRequest }: ResultPreviewProps): React.JSX.Element {
  const fields = task.report?.fields ?? []
  const [activeTab, setActiveTab] = useState<'fields' | 'excel'>('fields')
  // 真实输出矩阵的读取状态：仅在 Excel 预览 Tab 激活后按需加载（首览不预取）。
  // 恢复路径 = 切离再切回 Tab 重新读取（FILE_UNREADABLE 按契约不可重试，错误面板
  // 不提供重试按钮）。
  const [preview, setPreview] = useState<OutputPreview | null>(null)
  const [previewError, setPreviewError] = useState<EasyFillError | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  // 定位请求的已处理 nonce：用于渲染期识别"新请求"（见下方渲染期状态调整）。
  const [locatedNonce, setLocatedNonce] = useState<number | null>(null)

  // 预览对象：结果版本语义 = 最新 output_excel 产物行（与页面"当前结果版本"一致）；
  // report/original_excel 行不参与预览。effect 依赖 artifactId 字符串而非产物对象
  // 引用——导出后的任务快照刷新会重建产物对象，按 ID 比较避免无谓的重复读取。
  const previewArtifact =
    task.artifacts?.filter((artifact) => artifact.artifactType === 'output_excel').at(-1) ?? null
  const previewArtifactId = previewArtifact?.artifactId ?? null

  // 定位请求落地【渲染期状态调整，React 官方"prop 变化时调整 state"模式】：收到新
  // nonce 的定位请求时立即切回字段明细 Tab；高亮字段直接从请求派生（不落独立状态，
  // 避免两份状态漂移）。渲染期 setState 会被 React 立即重渲染吸收，不产生额外提交。
  const locatedFieldId = locateRequest?.fieldId ?? null
  if (locateRequest && locateRequest.nonce !== locatedNonce) {
    setLocatedNonce(locateRequest.nonce)
    setActiveTab('fields')
  }

  // 高亮行滚动：等 Tab 切换重渲染完成后按锚点滚动（jsdom 未实现 scrollIntoView，
  // 可选调用安全降级；行内已有 --located 高亮与锚点可断言）。
  useEffect(() => {
    if (!locatedFieldId || activeTab !== 'fields') return
    document
      .getElementById(`result-field-${locatedFieldId}`)
      ?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
  }, [activeTab, locatedFieldId])

  // Excel 预览按需加载：仅在 Tab 激活且有输出产物时读取（Tab 切离再切回即重新
  // 读取，为文件被移回后的自然恢复路径）；失败如实进入错误态，由降级内容承接展示。
  useEffect(() => {
    if (activeTab !== 'excel' || !previewArtifactId) return
    const taskId = task.taskId
    const artifactId = previewArtifactId
    let active = true
    async function loadOutputPreview(): Promise<void> {
      setPreviewLoading(true)
      try {
        const data = await easyfillApi.tasks.readOutputPreview(taskId, artifactId)
        if (!active) return
        setPreview(data)
        setPreviewError(null)
      } catch (caughtError) {
        if (!active) return
        setPreview(null)
        setPreviewError(caughtError as EasyFillError)
      } finally {
        if (active) setPreviewLoading(false)
      }
    }
    void loadOutputPreview()
    return () => {
      active = false
    }
  }, [activeTab, previewArtifactId, task.taskId])

  // 既有字段映射表：Excel 预览不可用（无产物/读取失败）时的降级内容。
  function renderFieldMappingTable(): React.JSX.Element {
    return (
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
    )
  }

  // Excel 预览 Tab 内容分派：加载中 / 错误降级 / 无产物降级 / 真实矩阵。
  function renderExcelPreview(): React.JSX.Element {
    if (!previewArtifact) {
      return (
        <div className="result-preview__fallback" role="tabpanel">
          <p className="result-preview__fallback-title">
            当前任务没有可预览的输出文件产物，以下为报告中的字段映射信息。
          </p>
          <div className="result-preview__sheet-wrap">{renderFieldMappingTable()}</div>
        </div>
      )
    }
    if (previewLoading) {
      return <LoadingState label="正在读取输出文件" />
    }
    if (previewError) {
      return (
        <div className="result-preview__fallback" role="tabpanel">
          {/* FILE_UNREADABLE 按契约不可重试（ErrorPanel 只在 retryable 时提供按钮）：
              恢复路径 = 切离再切回 Excel Tab 重新读取。 */}
          <ErrorPanel error={previewError} />
          <p className="result-preview__fallback-title">
            输出文件暂时无法读取，以下降级为报告中的字段映射信息。
          </p>
          <div className="result-preview__sheet-wrap">{renderFieldMappingTable()}</div>
        </div>
      )
    }
    if (!preview) {
      // 逻辑不可达（preview 与 previewError 同批状态成对设置）：按加载态承接，
      // 不渲染来路不明的矩阵。
      return <LoadingState label="正在读取输出文件" />
    }
    return (
      <div role="tabpanel">
        <div className="result-preview__matrix-meta">
          <p className="result-preview__meta">文件：{preview.fileName}</p>
          <p className="result-preview__meta">
            工作表：<span className="result-preview__sheet-name">{preview.sheetName}</span>
          </p>
          <p className="result-preview__meta">合并区域 {preview.mergedRegionCount} 个</p>
          {preview.truncated ? (
            <p className="result-preview__meta result-preview__meta--truncated" role="status">
              预览已截断：仅显示前 {preview.rows.length} 行 × {PREVIEW_COLUMN_LIMIT}{' '}
              列，导出可获得完整文件。
            </p>
          ) : null}
        </div>
        <div className="result-preview__matrix-wrap">
          <table className="result-preview__matrix" aria-label="输出文件预览矩阵">
            <thead>
              <tr>
                <th scope="col" aria-label="行号" />
                {preview.rows[0]?.map((_, columnIndex) => (
                  <th scope="col" key={`matrix-column-${columnIndex}`}>
                    {columnLetter(columnIndex + 1)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {preview.rows.map((row, rowIndex) => (
                <tr key={`matrix-row-${rowIndex}`}>
                  <th scope="row">{rowIndex + 1}</th>
                  {row.map((cell, columnIndex) => (
                    <td key={`matrix-cell-${rowIndex}-${columnIndex}`} title={cell}>
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    )
  }

  return (
    <Wrapper>
      <section aria-labelledby="result-preview-title">
        <header className="result-preview__header">
          <div>
            <h2 id="result-preview-title" className="result-preview__title">
              结果预览
            </h2>
            {/* 说明条为模式无关的如实口径【阶段 8 步骤 5】：Excel 预览读取真实输出
                产物文件（Main 读回矩阵），字段明细仍基于报告字段映射数据。 */}
            <p className="result-preview__note">
              Excel 预览读取真实输出产物文件；字段明细基于报告中的字段映射数据。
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
        {/* 空态文案同为模式无关口径：字段明细缺失与连接模式无关（real/mock 均可能）；
            空态只约束字段明细 Tab——Excel 预览读的是输出文件字节，与字段明细无关。 */}
        {activeTab === 'fields' ? (
          fields.length === 0 ? (
            <EmptyState title="暂无字段预览" description="报告已生成，但没有字段明细。" />
          ) : (
            <div className="result-preview__list">
              {fields.map((field) => {
                const located = field.fieldId === locatedFieldId
                return (
                  <div
                    className={`result-preview__field${
                      located ? ' result-preview__field--located' : ''
                    }`}
                    id={`result-field-${field.fieldId}`}
                    key={field.fieldId}
                  >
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
                    <details className="result-preview__audit" open={located || undefined}>
                      <summary>查看候选、来源与修改记录</summary>
                      <ul className="result-preview__audit-list">
                        {field.candidates.map((candidate, index) => (
                          <li key={`${field.fieldId}-candidate-${index}`}>
                            候选：{candidate.value || '空值'}；来源：
                            {formatSources(candidate.sources)}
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
                )
              })}
            </div>
          )
        ) : (
          renderExcelPreview()
        )}
      </section>
    </Wrapper>
  )
}
