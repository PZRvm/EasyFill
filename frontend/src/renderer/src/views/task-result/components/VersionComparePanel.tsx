import { useEffect, useState } from 'react'
import { GitCompareArrows, X } from 'lucide-react'
import styled from 'styled-components'
import type {
  TaskArtifact,
  TaskArtifactContent,
  TaskType,
  TaskVersionDetail
} from '@shared/contracts/task'
import type { EasyFillError } from '@shared/errors'
import { Button } from '../../../components/Button/Button'
import { ErrorPanel } from '../../../components/ErrorPanel/ErrorPanel'
import { LoadingState } from '../../../components/LoadingState/LoadingState'
import { easyfillApi } from '../../../services/easyfill-api'
import { diffFieldDecisions, summarizeFieldDiff } from '../version-diff'
import type { FieldDiffRow } from '../version-diff'

// 两版本对比面板【阶段 8 步骤 6，只读】：入口固定为"当前版本 vs 任一历史版本"
//（历史区块每行"与当前版本对比"），两侧版本详情都经 tasks.getVersionDetail 拉取
//（同一只读通道，当前版本同样走版本查询保持单一数据源）。形态按任务类型分叉：
// - 填表任务：字段级 diff 表（label / 当前版本终值 / 历史版本终值 / 变化标记，
//   仅列差异行 + 差异计数），计算收敛在 version-diff 纯函数；
// - 生成任务：两版本 markdown 产物正文并排查看（正文经 readArtifactContent 读取，
//   行级朴素一致性标注——按行号对齐，同下标行文本一致不标注、不一致高亮，
//   不做 LCS/单词级算法 diff；两侧共处同一滚动容器实现并排滚动）。
// 全程只调用只读 IPC（getVersionDetail / readArtifactContent），零写路径。

interface VersionComparePanelProps {
  taskId: string
  taskType: TaskType
  /** 当前（活动）版本号：对比的 A 侧。 */
  currentVersion: number
  /** 历史版本号：对比的 B 侧。 */
  targetVersion: number
  onClose: () => void
}

/** 行级朴素一致性行：行号 + A/B 两侧文本 + 是否一致（由渲染层高亮）。 */
interface MarkdownCompareLine {
  lineNumber: number
  textA: string
  textB: string
  equal: boolean
}

const Wrapper = styled.div`
  overflow: hidden;
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.lg};
  background: ${({ theme }) => theme.colors.surface.raised};

  .version-compare__header,
  .version-compare__heading,
  .version-compare__meta {
    display: flex;
    align-items: center;
  }

  .version-compare__header {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .version-compare__heading {
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .version-compare__title,
  .version-compare__note,
  .version-compare__count,
  .version-compare__empty,
  .version-compare__markdown-note {
    margin: 0;
  }

  .version-compare__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .version-compare__note {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .version-compare__close {
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.xs};
  }

  .version-compare__body {
    display: grid;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
  }

  .version-compare__count {
    flex-wrap: wrap;
    gap: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.lg};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
  }

  .version-compare__count--total {
    color: ${({ theme }) => theme.colors.text.primary};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .version-compare__empty {
    padding: ${({ theme }) => theme.spacing.lg};
    color: ${({ theme }) => theme.colors.text.secondary};
    border: 1px dashed ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    text-align: center;
  }

  .version-compare__table-wrap {
    overflow-x: auto;
  }

  .version-compare__table {
    width: 100%;
    min-width: 680px;
    border-collapse: collapse;
  }

  .version-compare__table th,
  .version-compare__table td {
    max-width: 300px;
    overflow: hidden;
    padding: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.md};
    text-align: left;
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .version-compare__table thead th {
    color: ${({ theme }) => theme.colors.text.secondary};
    border-top: 0;
    background: ${({ theme }) => theme.colors.surface.default};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .version-compare__value--missing {
    color: ${({ theme }) => theme.colors.text.secondary};
  }

  /* 差异行的变化标记列：新增用确认色、移除用危险色，值/状态变化保持主文本色。 */
  .version-compare__change--added {
    color: ${({ theme }) => theme.colors.text.link};
  }

  .version-compare__change--removed {
    color: ${({ theme }) => theme.colors.text.danger};
  }

  /* 生成形态：两版本正文并排（同一滚动容器，天然并排滚动）。 */
  .version-compare__markdown-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: ${({ theme }) => theme.spacing.md};
  }

  .version-compare__markdown-pane {
    overflow: hidden;
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .version-compare__markdown-pane-title {
    overflow: hidden;
    margin: 0;
    padding: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.primary};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
    background: ${({ theme }) => theme.colors.surface.raised};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .version-compare__markdown-lines {
    display: grid;
    max-height: 640px;
    overflow: auto;
    padding: ${({ theme }) => theme.spacing.sm} 0;
    font-family: ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace;
    font-size: ${({ theme }) => theme.typography.sizeXs};
    line-height: 1.9;
  }

  .version-compare__markdown-line {
    display: grid;
    grid-template-columns: 3.5em minmax(0, 1fr);
    gap: ${({ theme }) => theme.spacing.sm};
    padding: 0 ${({ theme }) => theme.spacing.md};
  }

  .version-compare__markdown-line-no {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-variant-numeric: tabular-nums;
    text-align: right;
    user-select: none;
  }

  /* 行级朴素一致性标注：按行号对齐后文本不一致的行两侧同时高亮（warning 底色）。 */
  .version-compare__markdown-line--changed .version-compare__markdown-text {
    background: ${({ theme }) => theme.colors.surface.warning};
  }

  .version-compare__markdown-text {
    overflow-wrap: break-word;
    white-space: pre-wrap;
  }

  @media (max-width: 1080px) {
    .version-compare__markdown-grid {
      grid-template-columns: 1fr;
    }
  }
`

/** 差异行 → 变化标记列文案（值/状态/新增/移除四类，与 version-diff 口径一一对应）。 */
function describeChange(row: FieldDiffRow): string {
  switch (row.change) {
    case 'value':
      return '值变化'
    case 'status':
      return `状态变化：${row.statusA} → ${row.statusB}`
    case 'value+status':
      return `值变化 · 状态变化：${row.statusA} → ${row.statusB}`
    case 'only-in-a':
      // A=当前版本：仅当前版本存在 = 相对历史版本新增的字段。
      return '新增字段'
    case 'only-in-b':
      // B=历史版本：仅历史版本存在 = 当前版本已移除的字段。
      return '移除字段'
  }
}

/** 终值展示：缺省键=版本内无此字段；空串=保持为空（与结果页字段明细口径一致）。 */
function displayValue(value: string | undefined): string {
  if (value === undefined) return '（无此字段）'
  return value || '保持为空'
}

/** 取某版本产物清单中的 markdown 主产物（最新一行）；无则返回 null。 */
function latestMarkdownArtifact(detail: TaskVersionDetail): TaskArtifact | null {
  return detail.artifacts.filter((artifact) => artifact.artifactType === 'markdown').at(-1) ?? null
}

/** 两段正文 → 行号对齐的朴素一致性行（多余行数一侧以空串补齐）。 */
function buildMarkdownLines(
  contentA: TaskArtifactContent,
  contentB: TaskArtifactContent
): MarkdownCompareLine[] {
  const linesA = contentA.text.split('\n')
  const linesB = contentB.text.split('\n')
  const total = Math.max(linesA.length, linesB.length)
  const rows: MarkdownCompareLine[] = []
  for (let index = 0; index < total; index += 1) {
    const textA = linesA[index] ?? ''
    const textB = linesB[index] ?? ''
    rows.push({ lineNumber: index + 1, textA, textB, equal: textA === textB })
  }
  return rows
}

export function VersionComparePanel({
  taskId,
  taskType,
  currentVersion,
  targetVersion,
  onClose
}: VersionComparePanelProps): React.JSX.Element {
  const [currentDetail, setCurrentDetail] = useState<TaskVersionDetail | null>(null)
  const [targetDetail, setTargetDetail] = useState<TaskVersionDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<EasyFillError | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  // 生成形态的两版本正文（readArtifactContent 只读通道）。
  const [contentA, setContentA] = useState<TaskArtifactContent | null>(null)
  const [contentB, setContentB] = useState<TaskArtifactContent | null>(null)

  useEffect(() => {
    let active = true
    async function loadBothDetails(): Promise<void> {
      setLoading(true)
      try {
        // 两侧版本都走 getVersionDetail（当前版本同样按版本号读取，保持单一数据源；
        // 该通道只读，不产生新版本行）。
        const [current, target] = await Promise.all([
          easyfillApi.tasks.getVersionDetail(taskId, currentVersion),
          easyfillApi.tasks.getVersionDetail(taskId, targetVersion)
        ])
        if (!active) return
        setCurrentDetail(current)
        setTargetDetail(target)
        setError(null)
      } catch (caughtError) {
        if (!active) return
        setCurrentDetail(null)
        setTargetDetail(null)
        setError(caughtError as EasyFillError)
      } finally {
        if (active) setLoading(false)
      }
    }

    void loadBothDetails()
    return () => {
      active = false
    }
  }, [currentVersion, reloadKey, targetVersion, taskId])

  const markdownA = currentDetail ? latestMarkdownArtifact(currentDetail) : null
  const markdownB = targetDetail ? latestMarkdownArtifact(targetDetail) : null

  // 生成形态：两侧详情就绪后并取两版本 markdown 正文（artifactId 以字符串入依赖，
  // 避免详情对象引用变化触发重复读取）。
  useEffect(() => {
    if (taskType !== 'generate') return
    const artifactIdA = markdownA?.artifactId
    const artifactIdB = markdownB?.artifactId
    if (!artifactIdA || !artifactIdB) return
    let active = true
    // ID 以参数传入保持非空收窄（与结果页 loadArtifactContent 同一模式）。
    async function loadMarkdownContents(idA: string, idB: string): Promise<void> {
      try {
        const [textA, textB] = await Promise.all([
          easyfillApi.tasks.readArtifactContent(taskId, idA),
          easyfillApi.tasks.readArtifactContent(taskId, idB)
        ])
        if (!active) return
        setContentA(textA)
        setContentB(textB)
      } catch (caughtError) {
        if (!active) return
        setContentA(null)
        setContentB(null)
        setError(caughtError as EasyFillError)
      }
    }

    void loadMarkdownContents(artifactIdA, artifactIdB)
    return () => {
      active = false
    }
  }, [markdownA?.artifactId, markdownB?.artifactId, taskId, taskType])

  const diffRows =
    currentDetail && targetDetail && taskType === 'form_fill'
      ? diffFieldDecisions(currentDetail.decisions, targetDetail.decisions)
      : []
  const diffSummary = summarizeFieldDiff(diffRows)
  const markdownLines = contentA && contentB ? buildMarkdownLines(contentA, contentB) : []

  return (
    <Wrapper as="section" aria-labelledby="version-compare-title">
      <header className="version-compare__header">
        <div>
          <div className="version-compare__heading">
            <GitCompareArrows size={18} strokeWidth={1.9} aria-hidden="true" />
            <h2 id="version-compare-title" className="version-compare__title">
              版本对比
            </h2>
          </div>
          <p className="version-compare__note">
            {`当前版本 v${currentVersion} 与历史版本 v${targetVersion} · 只读对比，不修改任何版本。`}
          </p>
        </div>
        <Button
          variant="outlined"
          className="version-compare__close"
          leadingIcon={<X size={16} strokeWidth={2} aria-hidden="true" />}
          onClick={onClose}
        >
          关闭对比
        </Button>
      </header>

      {loading ? (
        <LoadingState label="正在读取两版本数据" />
      ) : error || !currentDetail || !targetDetail ? (
        <ErrorPanel
          error={
            error ?? { code: 'TASK_READ_FAILED', message: '版本详情读取失败', retryable: true }
          }
          onRetry={() => setReloadKey((current) => current + 1)}
        />
      ) : taskType === 'form_fill' ? (
        <div className="version-compare__body">
          {/* 审查 B4：历史侧决策被重跑清除时（零决策）差异表的"新增字段"全部
              源自记录缺失而非真实新增——先说明口径再看差异。 */}
          {targetDetail &&
          currentDetail &&
          targetDetail.decisions.length === 0 &&
          currentDetail.decisions.length > 0 ? (
            <p className="version-compare__empty" role="status">
              {`历史版本 v${targetVersion} 的字段决策记录已随重新执行清除，无法逐字段对比——下方"新增字段"仅表示当前版本有记录，不代表真实新增；该版本的产物与提示词可经"查看该版本"访问。`}
            </p>
          ) : null}
          <p className="version-compare__count" role="status">
            <span className="version-compare__count--total">共 {diffRows.length} 处差异</span>
            <span>值变化 {diffSummary.valueChanges}</span>
            <span>状态变化 {diffSummary.statusChanges}</span>
            <span>新增字段 {diffSummary.addedFields}</span>
            <span>移除字段 {diffSummary.removedFields}</span>
          </p>
          {diffRows.length === 0 ? (
            <p className="version-compare__empty">
              两个版本的字段最终值与状态完全一致，没有差异行。
            </p>
          ) : (
            <div className="version-compare__table-wrap">
              <table className="version-compare__table" aria-label="两版本字段差异表">
                <thead>
                  <tr>
                    <th scope="col">字段</th>
                    <th scope="col">{`当前版本 v${currentVersion} 最终值`}</th>
                    <th scope="col">{`历史版本 v${targetVersion} 最终值`}</th>
                    <th scope="col">变化</th>
                  </tr>
                </thead>
                <tbody>
                  {diffRows.map((row) => (
                    <tr key={row.fieldId}>
                      <td title={row.label}>{row.label}</td>
                      <td
                        className={
                          row.valueA === undefined ? 'version-compare__value--missing' : ''
                        }
                        title={row.valueA}
                      >
                        {displayValue(row.valueA)}
                      </td>
                      <td
                        className={
                          row.valueB === undefined ? 'version-compare__value--missing' : ''
                        }
                        title={row.valueB}
                      >
                        {displayValue(row.valueB)}
                      </td>
                      <td
                        className={`version-compare__change${
                          row.change === 'only-in-a'
                            ? ' version-compare__change--added'
                            : row.change === 'only-in-b'
                              ? ' version-compare__change--removed'
                              : ''
                        }`}
                      >
                        {describeChange(row)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : (
        <div className="version-compare__body">
          {markdownA && markdownB ? (
            markdownLines.length > 0 ? (
              <>
                {(contentA?.truncated || contentB?.truncated) === true ? (
                  <p className="version-compare__count" role="status">
                    至少一侧正文超过读取上限（1MB），对比基于截断内容，导出 .md 可获得完整文件。
                  </p>
                ) : null}
                <div className="version-compare__markdown-grid">
                  <div className="version-compare__markdown-pane">
                    <h3
                      className="version-compare__markdown-pane-title"
                      title={markdownA.fileName}
                    >{`当前版本 v${currentVersion} · ${markdownA.fileName}`}</h3>
                    <div className="version-compare__markdown-lines" aria-label="当前版本正文">
                      {markdownLines.map((line) => (
                        <div
                          key={`compare-line-a-${line.lineNumber}`}
                          className={`version-compare__markdown-line${
                            line.equal ? '' : ' version-compare__markdown-line--changed'
                          }`}
                        >
                          <span className="version-compare__markdown-line-no">
                            {line.lineNumber}
                          </span>
                          <span className="version-compare__markdown-text">{line.textA}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="version-compare__markdown-pane">
                    <h3
                      className="version-compare__markdown-pane-title"
                      title={markdownB.fileName}
                    >{`历史版本 v${targetVersion} · ${markdownB.fileName}`}</h3>
                    <div className="version-compare__markdown-lines" aria-label="历史版本正文">
                      {markdownLines.map((line) => (
                        <div
                          key={`compare-line-b-${line.lineNumber}`}
                          className={`version-compare__markdown-line${
                            line.equal ? '' : ' version-compare__markdown-line--changed'
                          }`}
                        >
                          <span className="version-compare__markdown-line-no">
                            {line.lineNumber}
                          </span>
                          <span className="version-compare__markdown-text">{line.textB}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </>
            ) : (
              <p className="version-compare__empty">正在读取两版本 Markdown 正文…</p>
            )
          ) : (
            // 如实降级：版本详情已就绪但该版本没有 markdown 产物（理论上生成任务每版本
            // 恰好一行，防御历史数据异常），不伪造对比内容。
            <p className="version-compare__empty">
              {markdownA ? '' : `当前版本 v${currentVersion} 没有 Markdown 产物，`}
              {markdownB ? '' : `历史版本 v${targetVersion} 没有 Markdown 产物。`}
              无法进行并排对比。
            </p>
          )}
        </div>
      )}
    </Wrapper>
  )
}
