import { useEffect, useMemo, useState } from 'react'
import {
  ArrowLeft,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileType2,
  NotepadText,
  RefreshCw,
  Trash2,
  type LucideIcon
} from 'lucide-react'
import { useNavigate, useParams } from 'react-router-dom'
import styled from 'styled-components'
import type { FileDetail, LocalFileType } from '@shared/contracts/library'
import type { EasyFillError } from '@shared/errors'
import { useSession } from '../../app/providers/session-context'
import { Button } from '../../components/Button/Button'
import { Dialog } from '../../components/Dialog/Dialog'
import { EmptyState } from '../../components/EmptyState/EmptyState'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { FileStatusBadge } from '../../components/FileStatusBadge/FileStatusBadge'
import { LoadingState } from '../../components/LoadingState/LoadingState'
import {
  fileTypeLabels,
  formatFileSize,
  formatSourceLocation,
  formatUpdatedAt
} from '../../features/file-import/file-presenters'
import { easyfillApi } from '../../services/easyfill-api'

const indexLabels: Record<FileDetail['indexStatus'], string> = {
  not_started: '尚未建立索引',
  indexing: '正在建立索引',
  ready: '全文与语义索引已就绪',
  failed: '索引建立失败'
}

// 详情页与资料列表共用同一类 Lucide 文件图标语义。
const fileTypeIcons: Record<LocalFileType, LucideIcon> = {
  word: FileText,
  excel: FileSpreadsheet,
  pdf: FileType2,
  text: NotepadText,
  image: FileImage
}

function DetailFileIcon({ fileType }: { fileType: LocalFileType }): React.JSX.Element {
  const FileIcon = fileTypeIcons[fileType]
  return <FileIcon size={24} strokeWidth={1.8} aria-hidden="true" />
}

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.xl};

  .library-detail__back {
    width: fit-content;
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.xs};
    padding: 0;
    color: ${({ theme }) => theme.colors.text.link};
    border: 0;
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .library-detail__back:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .library-detail__header {
    display: flex;
    align-items: start;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.xl};
    padding: ${({ theme }) => theme.spacing.xl};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .library-detail__identity {
    display: flex;
    gap: ${({ theme }) => theme.spacing.lg};
    align-items: start;
  }

  .library-detail__file-symbol {
    width: 54px;
    height: 64px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.link};
    border: 1px solid ${({ theme }) => theme.colors.border.focus};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .library-detail__eyebrow,
  .library-detail__title,
  .library-detail__meta,
  .library-detail__index,
  .library-detail__section-note,
  .library-detail__unit-title,
  .library-detail__unit-content,
  .library-detail__unit-source,
  .library-detail__fact-type,
  .library-detail__fact-value,
  .library-detail__fact-note,
  .library-detail__delete-note {
    margin: 0;
  }

  .library-detail__eyebrow {
    color: ${({ theme }) => theme.colors.text.link};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightBold};
    letter-spacing: 0.1em;
  }

  .library-detail__title {
    margin-top: ${({ theme }) => theme.spacing.xs};
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .library-detail__meta {
    margin-top: ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .library-detail__status-row,
  .library-detail__actions {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .library-detail__status-row {
    margin-top: ${({ theme }) => theme.spacing.md};
  }

  .library-detail__index {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .library-detail__grid {
    display: grid;
    grid-template-columns: minmax(0, 1.2fr) minmax(300px, 0.8fr);
    gap: ${({ theme }) => theme.spacing.xl};
    align-items: start;
  }

  .library-detail__section {
    overflow: hidden;
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .library-detail__section-header {
    display: flex;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .library-detail__section-title {
    margin: 0;
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeLg};
  }

  .library-detail__section-note {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .library-detail__list {
    display: grid;
    gap: ${({ theme }) => theme.spacing.md};
    margin: 0;
    padding: ${({ theme }) => theme.spacing.lg};
    list-style: none;
  }

  .library-detail__unit,
  .library-detail__fact {
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
  }

  .library-detail__unit-title,
  .library-detail__fact-type {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .library-detail__unit-content,
  .library-detail__fact-value {
    margin-top: ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }

  .library-detail__unit-source,
  .library-detail__fact-note {
    margin-top: ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .library-detail__fact-value {
    color: ${({ theme }) => theme.colors.text.link};
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeLg};
  }

  .library-detail__empty {
    padding: ${({ theme }) => theme.spacing.lg};
  }

  .library-detail__delete-note {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }

  .library-detail__technical-meta {
    display: flex;
    flex-wrap: wrap;
    gap: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.lg};
    margin-top: ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .library-detail__technical-meta code {
    color: ${({ theme }) => theme.colors.text.primary};
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }

  .library-detail__unit--highlighted {
    border-color: ${({ theme }) => theme.colors.border.focus};
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .library-detail__source-action {
    margin-top: ${({ theme }) => theme.spacing.sm};
    padding: 0;
    color: ${({ theme }) => theme.colors.text.link};
    border: 0;
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .library-detail__feedback {
    margin: 0;
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }
`

// index.tsx 直接承载资料详情页，不直接读取本地文件内容。
export function LibraryDetailView(): React.JSX.Element {
  const navigate = useNavigate()
  const { fileId } = useParams<{ fileId: string }>()
  const { handleApiError } = useSession()
  const [detail, setDetail] = useState<FileDetail | null>(null)
  const [error, setError] = useState<EasyFillError | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshKey, setRefreshKey] = useState(0)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [reparseOpen, setReparseOpen] = useState(false)
  const [reparsing, setReparsing] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [highlightedUnitId, setHighlightedUnitId] = useState('')

  useEffect(() => {
    let active = true

    if (!fileId) {
      // 缺少参数时通过微任务进入统一异步状态更新路径，避免 Effect 内同步级联渲染。
      void Promise.resolve().then(() => {
        if (!active) return
        setError({ code: 'INVALID_FILE_ID', message: '资料地址不完整', retryable: false })
        setLoading(false)
      })
      return () => {
        active = false
      }
    }

    void easyfillApi.library
      .getFileDetail(fileId)
      .then((nextDetail) => {
        if (active) setDetail(nextDetail)
      })
      .catch((nextError: unknown) => {
        if (active) setError(handleApiError(nextError))
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [fileId, handleApiError, refreshKey])

  function refreshDetail(): void {
    setLoading(true)
    setError(null)
    setRefreshKey((current) => current + 1)
  }

  async function handleReparse(): Promise<void> {
    if (!detail) return
    setReparsing(true)
    try {
      await easyfillApi.library.reparseFile(detail.id)
      setReparseOpen(false)
      setFeedback('资料已加入重新解析队列，旧结果会保留到新结果完成。')
      refreshDetail()
    } catch (nextError) {
      setError(handleApiError(nextError))
    } finally {
      setReparsing(false)
    }
  }

  async function handleDelete(): Promise<void> {
    if (!detail) return
    setDeleting(true)
    try {
      await easyfillApi.library.deleteFile(detail.id)
      navigate('/library', { replace: true })
    } catch (nextError) {
      setError(handleApiError(nextError))
      setDeleteOpen(false)
    } finally {
      setDeleting(false)
    }
  }

  const unitsById = useMemo(
    () => new Map((detail?.units ?? []).map((unit) => [unit.id, unit])),
    [detail?.units]
  )

  if (loading) return <LoadingState label="正在读取资料详情与来源索引" />

  if (error || !detail) {
    return (
      <Wrapper>
        <button className="library-detail__back" type="button" onClick={() => navigate('/library')}>
          <ArrowLeft size={16} strokeWidth={2} aria-hidden="true" />
          返回资料库
        </button>
        <ErrorPanel
          error={
            error ?? { code: 'LIBRARY_FILE_NOT_FOUND', message: '未找到指定资料', retryable: false }
          }
          onRetry={error?.retryable ? refreshDetail : undefined}
        />
      </Wrapper>
    )
  }

  function viewSourceUnit(unitId: string): void {
    setHighlightedUnitId(unitId)
    document.getElementById(`document-unit-${unitId}`)?.scrollIntoView({
      behavior: 'smooth',
      block: 'center'
    })
  }

  return (
    <Wrapper>
      <button className="library-detail__back" type="button" onClick={() => navigate('/library')}>
        <ArrowLeft size={16} strokeWidth={2} aria-hidden="true" />
        返回资料库
      </button>

      <header className="library-detail__header">
        <div className="library-detail__identity">
          <span className="library-detail__file-symbol" aria-hidden="true">
            <DetailFileIcon fileType={detail.fileType} />
          </span>
          <div>
            <p className="library-detail__eyebrow">SOURCE DOCUMENT / {detail.id}</p>
            <h1 className="library-detail__title">{detail.name}</h1>
            <p className="library-detail__meta">
              {fileTypeLabels[detail.fileType]} · {formatFileSize(detail.sizeBytes)} · 更新于{' '}
              {formatUpdatedAt(detail.updatedAt)}
            </p>
            <div className="library-detail__technical-meta" aria-label="解析技术信息">
              <span>
                Hash：<code title={detail.hash}>{detail.hash.slice(0, 16)}…</code>
              </span>
              <span>
                解析器：<code>{detail.parseVersion}</code>
              </span>
            </div>
            <div className="library-detail__status-row">
              <FileStatusBadge status={detail.parseStatus} />
              <p className="library-detail__index">{indexLabels[detail.indexStatus]}</p>
            </div>
          </div>
        </div>
        <div className="library-detail__actions">
          <Button
            variant="secondary"
            leadingIcon={<RefreshCw size={16} strokeWidth={2} aria-hidden="true" />}
            onClick={() => setReparseOpen(true)}
          >
            重新解析
          </Button>
          <Button
            variant="danger"
            leadingIcon={<Trash2 size={16} strokeWidth={2} aria-hidden="true" />}
            onClick={() => setDeleteOpen(true)}
          >
            删除资料
          </Button>
        </div>
      </header>

      {feedback ? (
        <p className="library-detail__feedback" role="status">
          {feedback}
        </p>
      ) : null}

      <div className="library-detail__grid">
        <section className="library-detail__section" aria-labelledby="document-units-title">
          <header className="library-detail__section-header">
            <h2 id="document-units-title" className="library-detail__section-title">
              文档结构单元
            </h2>
            <p className="library-detail__section-note">{detail.units.length} 个 DocumentUnit</p>
          </header>
          {detail.units.length > 0 ? (
            <ol className="library-detail__list">
              {detail.units.map((unit) => (
                <li
                  id={`document-unit-${unit.id}`}
                  key={unit.id}
                  className={`library-detail__unit${
                    highlightedUnitId === unit.id ? ' library-detail__unit--highlighted' : ''
                  }`}
                >
                  <p className="library-detail__unit-title">{unit.title ?? unit.unitType}</p>
                  <p className="library-detail__unit-content">{unit.content}</p>
                  <p className="library-detail__unit-source">
                    来源：{formatSourceLocation(unit.source)}
                  </p>
                </li>
              ))}
            </ol>
          ) : (
            <div className="library-detail__empty">
              <EmptyState
                title="暂无结构单元"
                description="该资料尚未完成解析，或没有可抽取文本。"
              />
            </div>
          )}
        </section>

        <section className="library-detail__section" aria-labelledby="facts-title">
          <header className="library-detail__section-header">
            <h2 id="facts-title" className="library-detail__section-title">
              可检索事实
            </h2>
            <p className="library-detail__section-note">{detail.facts.length} 条 Fact</p>
          </header>
          {detail.facts.length > 0 ? (
            <ul className="library-detail__list">
              {detail.facts.map((fact) => (
                <li key={fact.id} className="library-detail__fact">
                  <p className="library-detail__fact-type">{fact.factType}</p>
                  <p className="library-detail__fact-value">{fact.value}</p>
                  <p className="library-detail__fact-note">
                    {fact.confirmedByUser ? '用户已确认' : '待任务使用时复核'} · 来源{' '}
                    {fact.sourceKind}
                  </p>
                  {fact.sourceUnitId && unitsById.has(fact.sourceUnitId) ? (
                    <>
                      <p className="library-detail__fact-note">
                        精确位置：{formatSourceLocation(unitsById.get(fact.sourceUnitId)!.source)}
                      </p>
                      <button
                        className="library-detail__source-action"
                        type="button"
                        onClick={() => viewSourceUnit(fact.sourceUnitId!)}
                      >
                        查看原位置
                      </button>
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <div className="library-detail__empty">
              <EmptyState title="暂无结构化事实" description="解析完成后，可用事实会显示在这里。" />
            </div>
          )}
        </section>
      </div>

      <Dialog
        open={reparseOpen}
        title="确认重新解析"
        description="该操作会重建当前资料的结构单元、事实和索引。"
        onClose={() => setReparseOpen(false)}
        footer={
          <>
            <Button variant="outlined" onClick={() => setReparseOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              isLoading={reparsing}
              loadingLabel="正在加入队列"
              onClick={() => void handleReparse()}
            >
              确认重新解析
            </Button>
          </>
        }
      >
        <p className="library-detail__delete-note">旧解析结果会保留到新版本完整生成。</p>
      </Dialog>

      <Dialog
        open={deleteOpen}
        title="删除本地资料"
        description="删除后，后续任务将不再检索该资料。"
        onClose={() => setDeleteOpen(false)}
        footer={
          <>
            <Button variant="outlined" onClick={() => setDeleteOpen(false)}>
              取消
            </Button>
            <Button
              variant="danger"
              isLoading={deleting}
              loadingLabel="正在删除"
              leadingIcon={<Trash2 size={16} strokeWidth={2} aria-hidden="true" />}
              onClick={() => void handleDelete()}
            >
              确认删除
            </Button>
          </>
        }
      >
        <p className="library-detail__delete-note">
          即将从 Mock 资料库移除“{detail.name}”及其结构单元、事实与索引状态。
        </p>
      </Dialog>
    </Wrapper>
  )
}
