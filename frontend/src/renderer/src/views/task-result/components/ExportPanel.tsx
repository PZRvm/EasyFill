import { FileDown, FileSpreadsheet, FileText } from 'lucide-react'
import styled from 'styled-components'
import type { TaskArtifact } from '@shared/contracts/task'
import type { BackendConnection } from '@shared/contracts/settings'

interface ExportPanelProps {
  artifacts: TaskArtifact[]
  // Excel 形态在说明中回显原始模板名；生成（markdown）形态无目标表，允许缺省。
  originalFileName?: string
  selectedArtifactId: string | null
  onSelect: (artifactId: string) => void
  // 导出形态【阶段 4】：excel 沿用既有文案与图标；markdown 为生成任务的 .md 产物形态。
  kind?: 'excel' | 'markdown'
  /** 本任务是否由 Mock Provider 生成【用户实测反馈 2026-09-06】：非 Mock 生成时
   * markdown 形态不显示 Mock 演示说明（正文来自真实模型输出）；缺省按 mock
   * 保持既有文案。 */
  mockProvider?: boolean
  /** 应用连接模式【阶段 7 步骤 7】：excel 形态的说明条按 backendConnection 分叉——
   * real 模式如实说明导出的是真实已填写文件；mock 模式保留 Mock 演示说明。
   * 缺省按 mock（安全默认：不宣称真实写入能力，与审核页预告条同口径）。 */
  backendConnection?: BackendConnection
}

const Wrapper = styled.div`
  overflow: hidden;
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.lg};
  background: ${({ theme }) => theme.colors.surface.raised};

  .export-panel__header,
  .export-panel__version-title {
    display: flex;
    align-items: center;
  }

  .export-panel__header {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .export-panel__title,
  .export-panel__note,
  .export-panel__mock-note,
  .export-panel__version-file,
  .export-panel__version-time,
  .export-panel__empty {
    margin: 0;
  }

  .export-panel__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .export-panel__note {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .export-panel__list {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.lg};
  }

  .export-panel__version {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: ${({ theme }) => theme.spacing.md};
    align-items: start;
    padding: ${({ theme }) => theme.spacing.md};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    transition:
      border-color ${({ theme }) => theme.motion.fast},
      background ${({ theme }) => theme.motion.fast};
  }

  .export-panel__version:hover {
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .export-panel__version:focus-within {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .export-panel__version--selected {
    border-color: ${({ theme }) => theme.colors.border.focus};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .export-panel__version--selected:hover {
    background: ${({ theme }) => theme.colors.action.secondaryHover};
  }

  .export-panel__version input {
    margin-top: ${({ theme }) => theme.spacing.xs};
  }

  .export-panel__version-title {
    gap: ${({ theme }) => theme.spacing.sm};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .export-panel__version-file,
  .export-panel__version-time {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .export-panel__version-file {
    color: ${({ theme }) => theme.colors.text.link};
  }

  .export-panel__version-time {
    margin-top: 2px;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
  }

  .export-panel__footer {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: 0 ${({ theme }) => theme.spacing.lg} ${({ theme }) => theme.spacing.lg};
  }

  .export-panel__mock-note {
    display: flex;
    align-items: flex-start;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.secondary};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }

  .export-panel__empty {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  @media (prefers-reduced-motion: reduce) {
    .export-panel__version {
      transition: none;
    }
  }
`

// 导出面板只允许在当前任务已登记的产物版本中选择，与底部主操作共用同一选中 ID；
// 生成（markdown）形态切换文案与图标，导出链路复用同一 exportTask 通道。
export function ExportPanel({
  artifacts,
  originalFileName,
  selectedArtifactId,
  onSelect,
  kind = 'excel',
  mockProvider = true,
  backendConnection = 'mock'
}: ExportPanelProps): React.JSX.Element {
  const isMarkdown = kind === 'markdown'
  // 说明条显示口径【阶段 7 步骤 7】：markdown 形态仅在 Mock Provider 生成时展示
  // 演示说明；excel 形态恒有说明条——real 模式为真实填写导出的如实文案，mock
  // 模式保留 Mock 演示说明（演示产物是原件的未填写副本占位）。
  const showMockNote = !isMarkdown || mockProvider
  const VersionIcon = isMarkdown ? FileText : FileSpreadsheet
  const noteText = isMarkdown
    ? 'Mock 说明：导出的正文由 Mock Provider 确定性生成，用于演示生成任务链路，不代表真实模型输出。'
    : backendConnection === 'real'
      ? // real 模式【阶段 7】：确认链路已真实写入 Excel，导出经系统保存对话框落盘
        // 真实已填写文件副本（原始模板不可变），如实描述不再挂"后续阶段接入"过渡语。
        `导出说明：导出经系统保存对话框写入真实已填写文件副本；原始模板 ${
          originalFileName ?? '未命名工作簿'
        } 始终保持不变。`
      : // mock 模式：产物是原始模板的未填写字节副本占位（演示链路），导出仍会真实
        // 写盘该副本——旧文案声称"只登记导出记录、不写本地文件"，与阶段 2 起的
        // 保存对话框真实写盘行为相悖，按如实口径改写。
        'Mock 说明：演示链路生成的结果是原始模板的未填写副本，导出会写入该副本文件，不代表真实填写效果。'

  return (
    <Wrapper>
      <section aria-labelledby="export-panel-title">
        <header className="export-panel__header">
          <div>
            <h2 id="export-panel-title" className="export-panel__title">
              导出产物
            </h2>
            <p className="export-panel__note">
              {isMarkdown
                ? '选择要导出的 Markdown 结果版本；导出经保存对话框确认后写入 .md 文件副本。'
                : `选择要导出的结果版本；原始模板 ${originalFileName ?? '未命名工作簿'} 始终保留。`}
            </p>
          </div>
          <FileDown size={19} strokeWidth={1.9} aria-hidden="true" />
        </header>
        <div className="export-panel__list" role="radiogroup" aria-label="选择导出的结果版本">
          {artifacts.length === 0 ? (
            <p className="export-panel__empty">当前任务没有已登记的结果版本。</p>
          ) : (
            artifacts.map((artifact) => {
              const selected = artifact.artifactId === selectedArtifactId
              return (
                <label
                  className={`export-panel__version${
                    selected ? ' export-panel__version--selected' : ''
                  }`}
                  key={artifact.artifactId}
                >
                  <input
                    type="radio"
                    name="task-result-export-artifact"
                    value={artifact.artifactId}
                    checked={selected}
                    onChange={() => onSelect(artifact.artifactId)}
                    aria-label={`导出版本 v${artifact.version} ${artifact.fileName}`}
                  />
                  <div>
                    <span className="export-panel__version-title">
                      <VersionIcon size={15} strokeWidth={1.9} aria-hidden="true" />
                      版本 v{artifact.version}
                    </span>
                    <p className="export-panel__version-file" title={artifact.fileName}>
                      {artifact.fileName}
                    </p>
                    <time className="export-panel__version-time" dateTime={artifact.createdAt}>
                      生成于 {new Date(artifact.createdAt).toLocaleString('zh-CN')}
                    </time>
                  </div>
                </label>
              )
            })
          )}
        </div>
        {showMockNote ? (
          <div className="export-panel__footer">
            <p className="export-panel__mock-note">
              <FileDown size={14} strokeWidth={2} aria-hidden="true" />
              <span>{noteText}</span>
            </p>
          </div>
        ) : null}
      </section>
    </Wrapper>
  )
}
