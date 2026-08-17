import { useEffect, useMemo, useState } from 'react'
import {
  CircleAlert,
  CircleCheck,
  FileImage,
  FilePlus2,
  Files,
  FileSpreadsheet,
  FileText,
  FileType2,
  NotepadText,
  RefreshCw,
  Search,
  Upload,
  type LucideIcon
} from 'lucide-react'
import { Link, useNavigate } from 'react-router-dom'
import styled from 'styled-components'
import type {
  ImportFileResult,
  LocalFile,
  LocalFileType,
  ParseStatus
} from '@shared/contracts/library'
import type { EasyFillError } from '@shared/errors'
import { useAppShellContext } from '../../app/app-shell-context'
import { useSession } from '../../app/providers/session-context'
import { Button } from '../../components/Button/Button'
import { Dialog } from '../../components/Dialog/Dialog'
import { EmptyState } from '../../components/EmptyState/EmptyState'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { FileStatusBadge } from '../../components/FileStatusBadge/FileStatusBadge'
import { LoadingState } from '../../components/LoadingState/LoadingState'
import { SelectField } from '../../components/SelectField/SelectField'
import {
  fileTypeLabels,
  formatFileSize,
  formatUpdatedAt
} from '../../features/file-import/file-presenters'
import { easyfillApi } from '../../services/easyfill-api'

const fileTypeOptions = [
  { label: '全部类型', value: '' },
  { label: 'Word', value: 'word' },
  { label: 'Excel', value: 'excel' },
  { label: 'PDF', value: 'pdf' },
  { label: '文本', value: 'text' },
  { label: '图片', value: 'image' }
] as const

const parseStatusOptions = [
  { label: '全部状态', value: '' },
  { label: '已解析', value: 'parsed' },
  { label: '解析中', value: 'parsing' },
  { label: '等待解析', value: 'queued' },
  { label: '无文本', value: 'empty' },
  { label: '解析失败', value: 'failed' }
] as const

const PAGE_SIZE = 4

// 文件类型统一映射到 Lucide 线性图标，不再使用字母或特殊字符代替图标。
const fileTypeIcons: Record<LocalFileType, LucideIcon> = {
  word: FileText,
  excel: FileSpreadsheet,
  pdf: FileType2,
  text: NotepadText,
  image: FileImage
}

function LibraryFileIcon({ fileType }: { fileType: LocalFileType }): React.JSX.Element {
  const Icon = fileTypeIcons[fileType]
  return <Icon size={18} strokeWidth={1.9} aria-hidden="true" />
}

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};

  .library-view__header {
    display: grid;
    grid-template-columns: 160px minmax(290px, 1fr) auto;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .library-view__title,
  .library-view__description,
  .library-view__metric-value,
  .library-view__metric-label,
  .library-view__file-name,
  .library-view__file-meta,
  .library-view__error-message,
  .library-view__import-note,
  .library-view__import-name,
  .library-view__import-meta {
    margin: 0;
  }

  .library-view__heading {
    padding-right: ${({ theme }) => theme.spacing.lg};
    border-right: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .library-view__title {
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
    line-height: ${({ theme }) => theme.typography.lineHeightCompact};
  }

  .library-view__description {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .library-view__actions {
    display: flex;
    gap: ${({ theme }) => theme.spacing.sm};
    justify-content: flex-end;
  }

  .library-view__actions .button__control {
    padding-right: ${({ theme }) => theme.spacing.md};
    padding-left: ${({ theme }) => theme.spacing.md};
    white-space: nowrap;
  }

  .library-view__metrics {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .library-view__metric {
    min-width: 0;
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .library-view__metric-icon {
    width: 40px;
    height: 40px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .library-view__metric-icon svg,
  .library-view__file-symbol svg {
    display: block;
  }

  .library-view__metric-icon--processing {
    color: ${({ theme }) => theme.colors.text.warning};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.statusSurface.inferred};
  }

  .library-view__metric-icon--parsed {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    border-radius: ${({ theme }) => theme.radii.xl};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .library-view__metric-icon--failed {
    color: ${({ theme }) => theme.colors.text.danger};
    border-radius: ${({ theme }) => theme.radii.xl};
    background: ${({ theme }) => theme.colors.statusSurface.conflict};
  }

  .library-view__metric-value {
    color: ${({ theme }) => theme.colors.text.primary};
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeLg};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .library-view__metric-label {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    line-height: ${({ theme }) => theme.typography.lineHeightCompact};
    white-space: nowrap;
  }

  .library-view__panel {
    overflow: hidden;
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .library-view__filters {
    display: grid;
    grid-template-columns: minmax(280px, 1fr) repeat(3, minmax(120px, 154px));
    gap: ${({ theme }) => theme.spacing.sm};
    align-items: center;
  }

  .library-view__search-label {
    min-width: 0;
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: center;
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .library-view__visually-hidden,
  .library-view__filters .select-field__label {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }

  .library-view__search-icon {
    padding-left: ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.secondary};
  }

  .library-view__search-icon svg {
    display: block;
  }

  .library-view__search {
    min-width: 0;
    height: 42px;
    padding: 0 ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.primary};
    border: 0;
    background: ${({ theme }) => theme.colors.transparent};
  }

  .library-view__search:focus,
  .library-view__search-label:focus-within {
    outline: none;
  }

  .library-view__search-label:focus-within {
    border-color: ${({ theme }) => theme.colors.border.focus};
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .library-view__filters .select-field__control {
    height: 42px;
    min-height: 42px;
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .library-view__table-wrap {
    overflow-x: auto;
  }

  .library-view__table {
    width: 100%;
    min-width: 820px;
    border-collapse: collapse;
  }

  .library-view__table th,
  .library-view__table td {
    padding: ${({ theme }) => theme.spacing.md} ${({ theme }) => theme.spacing.lg};
    text-align: left;
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .library-view__table th {
    color: ${({ theme }) => theme.colors.text.secondary};
    background: ${({ theme }) => theme.colors.surface.raised};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  /* 操作列使用统一的居中对齐，避免单按钮和多按钮行产生位置跳动。 */
  .library-view__table th:last-child,
  .library-view__table td:last-child {
    width: 176px;
    text-align: center;
  }

  .library-view__table tr:last-child td {
    border-bottom: 0;
  }

  .library-view__table tbody tr:hover {
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .library-view__table tbody .library-view__row--failed {
    background: ${({ theme }) => theme.colors.surface.danger};
  }

  .library-view__file {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .library-view__file-symbol {
    width: 32px;
    height: 36px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.link};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .library-view__file-name {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .library-view__file-meta {
    margin-top: 2px;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .library-view__fact-count {
    display: inline-flex;
    min-width: 44px;
    justify-content: center;
    padding: ${({ theme }) => theme.spacing.xs} ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .library-view__row-actions {
    display: flex;
    gap: ${({ theme }) => theme.spacing.sm};
    justify-content: center;
  }

  .library-view__row-action {
    padding: 0;
    color: ${({ theme }) => theme.colors.text.link};
    border: 0;
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    text-decoration: none;
  }

  .library-view__row-action--danger {
    color: ${({ theme }) => theme.colors.text.danger};
  }

  .library-view__row-action:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .library-view__panel-state {
    padding: ${({ theme }) => theme.spacing.xl};
  }

  .library-view__panel-footer {
    min-height: 52px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: 0 ${({ theme }) => theme.spacing.lg};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .library-view__page {
    width: 32px;
    height: 32px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.inverse};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.action.primary};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .library-view__pagination {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.xs};
  }

  .library-view__page-button {
    min-width: 32px;
    height: 32px;
    display: grid;
    place-items: center;
    padding: 0 ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.secondary};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .library-view__page-button:disabled {
    color: ${({ theme }) => theme.colors.text.disabled};
  }

  .library-view__error-message {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .library-view__import-content {
    display: grid;
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .library-view__import-note {
    padding: ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }

  .library-view__import-list {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .library-view__import-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.md};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
  }

  .library-view__import-name {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .library-view__import-meta {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .library-view__import-result {
    display: grid;
    justify-items: end;
    gap: ${({ theme }) => theme.spacing.xs};
  }

  .library-view__import-outcome {
    color: ${({ theme }) => theme.colors.text.link};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .library-view__feedback {
    margin: 0;
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  @media (max-width: 1050px) {
    .library-view__header {
      grid-template-columns: minmax(180px, 0.8fr) minmax(320px, 1.4fr);
    }

    .library-view__actions {
      grid-column: 1 / -1;
    }
  }
`

// index.tsx 直接承载资料库页，文件数据始终来自 Main Service。
export function LibraryView(): React.JSX.Element {
  const navigate = useNavigate()
  const { handleApiError } = useSession()
  const { aiTaskAvailable } = useAppShellContext()
  const [files, setFiles] = useState<LocalFile[]>([])
  const [filteredFiles, setFilteredFiles] = useState<LocalFile[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<EasyFillError | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const [query, setQuery] = useState('')
  const [fileType, setFileType] = useState<LocalFileType | ''>('')
  const [parseStatus, setParseStatus] = useState<ParseStatus | ''>('')
  const [groupName, setGroupName] = useState('')
  const [currentPage, setCurrentPage] = useState(1)
  const [importOpen, setImportOpen] = useState(false)
  const [importGroupName, setImportGroupName] = useState('')
  const [importing, setImporting] = useState(false)
  const [importedFiles, setImportedFiles] = useState<ImportFileResult[]>([])
  const [importError, setImportError] = useState<EasyFillError | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<LocalFile | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [reparseTarget, setReparseTarget] = useState<LocalFile | null>(null)
  const [reparsing, setReparsing] = useState(false)
  const [feedback, setFeedback] = useState('')

  useEffect(() => {
    let active = true

    // 总量和筛选结果并行读取；查询由 Main Mock 执行，因此可覆盖文件内容与 Fact。
    void Promise.all([
      easyfillApi.library.listFiles(),
      easyfillApi.library.listFiles({
        query: query.trim() || undefined,
        fileType: fileType || undefined,
        parseStatus: parseStatus || undefined,
        groupName: groupName || undefined
      })
    ])
      .then(([allFiles, nextFilteredFiles]) => {
        if (active) {
          setFiles(allFiles)
          setFilteredFiles(nextFilteredFiles)
        }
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
  }, [fileType, groupName, handleApiError, parseStatus, query, refreshKey])

  const groups = useMemo(
    () => Array.from(new Set(files.flatMap((file) => (file.groupName ? [file.groupName] : [])))),
    [files]
  )

  const pageCount = Math.max(1, Math.ceil(filteredFiles.length / PAGE_SIZE))
  const safePage = Math.min(currentPage, pageCount)
  const paginatedFiles = filteredFiles.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE)

  const metrics = useMemo(
    () => ({
      total: files.length,
      parsed: files.filter((file) => file.parseStatus === 'parsed').length,
      processing: files.filter(
        (file) => file.parseStatus === 'parsing' || file.parseStatus === 'queued'
      ).length,
      failed: files.filter((file) => file.parseStatus === 'failed').length
    }),
    [files]
  )

  function refreshLibrary(): void {
    setLoading(true)
    setError(null)
    setRefreshKey((current) => current + 1)
  }

  async function handleImport(): Promise<void> {
    setImporting(true)
    setImportError(null)
    try {
      const nextImportedFiles = await easyfillApi.library.importFiles({
        groupName: importGroupName || undefined
      })
      setImportedFiles(nextImportedFiles)
      setFeedback('导入结果已更新，重复资料不会重新解析。')
      refreshLibrary()
    } catch (nextError) {
      setImportError(handleApiError(nextError))
    } finally {
      setImporting(false)
    }
  }

  async function handleDelete(): Promise<void> {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      await easyfillApi.library.deleteFile(deleteTarget.id)
      setDeleteTarget(null)
      refreshLibrary()
    } catch (nextError) {
      setError(handleApiError(nextError))
      setDeleteTarget(null)
    } finally {
      setDeleting(false)
    }
  }

  async function handleReparse(): Promise<void> {
    if (!reparseTarget) return
    setReparsing(true)
    try {
      // 单次确认只提交一次重解析任务，避免后续真实解析器重复重建索引。
      await easyfillApi.library.reparseFile(reparseTarget.id)
      setFeedback(`“${reparseTarget.name}”已加入重新解析队列。`)
      setReparseTarget(null)
      refreshLibrary()
    } catch (nextError) {
      setError(handleApiError(nextError))
    } finally {
      setReparsing(false)
    }
  }

  const groupOptions = [
    { label: '全部资料组', value: '' },
    ...groups.map((group) => ({ label: group, value: group }))
  ]
  const importGroupOptions = [
    { label: '未分组', value: '' },
    ...groups.map((group) => ({ label: group, value: group }))
  ]

  return (
    <Wrapper>
      <header className="library-view__header">
        <div className="library-view__heading">
          <h1 className="library-view__title">资料库</h1>
          <p className="library-view__description">管理所有本地上传和解析的参考文档</p>
        </div>

        <section className="library-view__metrics" aria-label="资料库统计">
          <article className="library-view__metric">
            <span className="library-view__metric-icon" aria-hidden="true">
              <Files size={16} strokeWidth={2} />
            </span>
            <div>
              <p className="library-view__metric-value">{metrics.total}</p>
              <p className="library-view__metric-label">全部</p>
            </div>
          </article>
          <article className="library-view__metric">
            <span
              className="library-view__metric-icon library-view__metric-icon--parsed"
              aria-hidden="true"
            >
              <CircleCheck size={17} strokeWidth={2.2} />
            </span>
            <div>
              <p className="library-view__metric-value">{metrics.parsed}</p>
              <p className="library-view__metric-label">已解析</p>
            </div>
          </article>
          <article className="library-view__metric">
            <span
              className="library-view__metric-icon library-view__metric-icon--processing"
              aria-hidden="true"
            >
              <RefreshCw size={16} strokeWidth={2.2} />
            </span>
            <div>
              <p className="library-view__metric-value">{metrics.processing}</p>
              <p className="library-view__metric-label">处理中</p>
            </div>
          </article>
          <article className="library-view__metric">
            <span
              className="library-view__metric-icon library-view__metric-icon--failed"
              aria-hidden="true"
            >
              <CircleAlert size={17} strokeWidth={2.2} />
            </span>
            <div>
              <p className="library-view__metric-value">{metrics.failed}</p>
              <p className="library-view__metric-label">失败</p>
            </div>
          </article>
        </section>

        <div className="library-view__actions">
          <Button
            variant="outlined"
            leadingIcon={<Upload size={16} strokeWidth={2} aria-hidden="true" />}
            onClick={() => {
              setImportedFiles([])
              setImportError(null)
              setImportOpen(true)
            }}
          >
            导入资料
          </Button>
          <Button
            variant="primary"
            disabled={!aiTaskAvailable}
            title={aiTaskAvailable ? undefined : 'AI 服务恢复后才能创建填表任务'}
            leadingIcon={<FilePlus2 size={16} strokeWidth={2} aria-hidden="true" />}
            onClick={() => navigate('/tasks/new')}
          >
            新建填表任务
          </Button>
        </div>
      </header>

      {error ? <ErrorPanel error={error} onRetry={refreshLibrary} /> : null}

      <div className="library-view__filters" aria-label="资料筛选">
        <label className="library-view__search-label">
          <span className="library-view__visually-hidden">搜索资料</span>
          <span className="library-view__search-icon" aria-hidden="true">
            <Search size={18} strokeWidth={2} />
          </span>
          <input
            className="library-view__search"
            type="search"
            value={query}
            placeholder="搜索文件名、内容或标签…"
            onChange={(event) => {
              setQuery(event.target.value)
              setCurrentPage(1)
            }}
          />
        </label>
        <SelectField
          label="文件类型"
          value={fileType}
          options={fileTypeOptions}
          onChange={(event) => {
            setFileType(event.target.value as LocalFileType | '')
            setCurrentPage(1)
          }}
        />
        <SelectField
          label="解析状态"
          value={parseStatus}
          options={parseStatusOptions}
          onChange={(event) => {
            setParseStatus(event.target.value as ParseStatus | '')
            setCurrentPage(1)
          }}
        />
        <SelectField
          label="资料组"
          value={groupName}
          options={groupOptions}
          onChange={(event) => {
            setGroupName(event.target.value)
            setCurrentPage(1)
          }}
        />
      </div>

      <section className="library-view__panel" aria-label="资料列表">
        {loading ? (
          <div className="library-view__panel-state">
            <LoadingState label="正在读取本地资料索引" />
          </div>
        ) : null}

        {!loading && filteredFiles.length === 0 ? (
          <div className="library-view__panel-state">
            <EmptyState
              title={files.length === 0 ? '还没有本地资料' : '没有匹配的资料'}
              description={
                files.length === 0
                  ? '导入 PDF、Word、Excel、文本或图片，建立第一批可追溯事实。'
                  : '调整关键词、类型、状态或资料组后再试。'
              }
              action={
                files.length === 0 ? (
                  <Button variant="primary" onClick={() => setImportOpen(true)}>
                    导入第一份资料
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : null}

        {!loading && filteredFiles.length > 0 ? (
          <div className="library-view__table-wrap">
            <table className="library-view__table">
              <thead>
                <tr>
                  <th scope="col">资料</th>
                  <th scope="col">解析状态</th>
                  <th scope="col">资料组</th>
                  <th scope="col">事实</th>
                  <th scope="col">更新时间</th>
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {paginatedFiles.map((file) => (
                  <tr
                    key={file.id}
                    className={file.parseStatus === 'failed' ? 'library-view__row--failed' : ''}
                  >
                    <td>
                      <div className="library-view__file">
                        <span className="library-view__file-symbol" aria-hidden="true">
                          <LibraryFileIcon fileType={file.fileType} />
                        </span>
                        <div>
                          <p className="library-view__file-name">{file.name}</p>
                          <p className="library-view__file-meta">
                            {fileTypeLabels[file.fileType]} · {formatFileSize(file.sizeBytes)}
                          </p>
                          {file.errorMessage ? (
                            <p className="library-view__error-message">{file.errorMessage}</p>
                          ) : null}
                        </div>
                      </div>
                    </td>
                    <td>
                      <FileStatusBadge status={file.parseStatus} />
                    </td>
                    <td>{file.groupName ?? '未分组'}</td>
                    <td>
                      <span className="library-view__fact-count">{file.factCount} 条</span>
                    </td>
                    <td>{formatUpdatedAt(file.updatedAt)}</td>
                    <td>
                      <div className="library-view__row-actions">
                        {/* 详情入口统一放在操作列，文件名称仅承担资料标识职责。 */}
                        <Link
                          className="library-view__row-action"
                          to={`/library/${file.id}`}
                          aria-label={`查看${file.name}详情`}
                        >
                          详情
                        </Link>
                        {file.parseStatus === 'failed' || file.parseStatus === 'empty' ? (
                          <button
                            className="library-view__row-action"
                            type="button"
                            onClick={() => setReparseTarget(file)}
                          >
                            重新解析
                          </button>
                        ) : null}
                        <button
                          className="library-view__row-action library-view__row-action--danger"
                          type="button"
                          onClick={() => setDeleteTarget(file)}
                        >
                          删除
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}

        {!loading && filteredFiles.length > 0 ? (
          <footer className="library-view__panel-footer">
            <span>
              显示 {(safePage - 1) * PAGE_SIZE + 1}—
              {Math.min(safePage * PAGE_SIZE, filteredFiles.length)}，共 {filteredFiles.length}{' '}
              份资料
            </span>
            <nav className="library-view__pagination" aria-label="资料分页">
              <button
                className="library-view__page-button"
                type="button"
                disabled={safePage === 1}
                onClick={() => setCurrentPage((page) => Math.max(1, page - 1))}
              >
                上一页
              </button>
              {Array.from({ length: pageCount }, (_, index) => index + 1).map((page) =>
                page === safePage ? (
                  <span className="library-view__page" aria-label={`当前第 ${page} 页`} key={page}>
                    {page}
                  </span>
                ) : (
                  <button
                    className="library-view__page-button"
                    type="button"
                    key={page}
                    aria-label={`前往第 ${page} 页`}
                    onClick={() => setCurrentPage(page)}
                  >
                    {page}
                  </button>
                )
              )}
              <button
                className="library-view__page-button"
                type="button"
                disabled={safePage === pageCount}
                onClick={() => setCurrentPage((page) => Math.min(pageCount, page + 1))}
              >
                下一页
              </button>
            </nav>
          </footer>
        ) : null}
      </section>

      <Dialog
        open={importOpen}
        title="导入本地资料"
        description="阶段 1 使用确定性 Mock 选择结果，不读取真实文件。"
        onClose={() => setImportOpen(false)}
        footer={
          <>
            <Button variant="outlined" onClick={() => setImportOpen(false)}>
              关闭
            </Button>
            <Button
              variant="primary"
              isLoading={importing}
              loadingLabel="正在加入资料库"
              onClick={() => void handleImport()}
            >
              选择演示资料
            </Button>
          </>
        }
      >
        <div className="library-view__import-content">
          <p className="library-view__import-note">
            支持 PDF、Word、Excel、TXT 与图片。重复文件会按 Hash 复用；图片没有文字时会标记为“已处理
            · 无文本”。
          </p>
          <SelectField
            label="资料组（可选）"
            value={importGroupName}
            options={importGroupOptions}
            onChange={(event) => setImportGroupName(event.target.value)}
          />
          {importError ? (
            <ErrorPanel error={importError} onRetry={() => void handleImport()} />
          ) : null}
          {importedFiles.length > 0 ? (
            <ul className="library-view__import-list" aria-label="导入结果">
              {importedFiles.map((result) => (
                <li key={result.file.id} className="library-view__import-item">
                  <div>
                    <p className="library-view__import-name">{result.file.name}</p>
                    <p className="library-view__import-meta">
                      {fileTypeLabels[result.file.fileType]} ·{' '}
                      {formatFileSize(result.file.sizeBytes)}
                    </p>
                    <p className="library-view__import-meta">{result.message}</p>
                  </div>
                  <div className="library-view__import-result">
                    <span className="library-view__import-outcome">
                      {result.outcome === 'reused' ? '已复用解析' : '新增资料'}
                    </span>
                    <FileStatusBadge status={result.file.parseStatus} />
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </Dialog>

      <Dialog
        open={reparseTarget !== null}
        title="确认重新解析"
        description="重新解析会重建该资料的结构单元、事实和索引，不影响其他资料。"
        onClose={() => setReparseTarget(null)}
        footer={
          <>
            <Button variant="outlined" onClick={() => setReparseTarget(null)}>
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
        <p>即将重新解析“{reparseTarget?.name}”。旧结果会保留到新解析完成。</p>
      </Dialog>

      <Dialog
        open={deleteTarget !== null}
        title="删除本地资料"
        description="该操作只影响当前 Mock 资料库，不会删除真实文件。"
        onClose={() => setDeleteTarget(null)}
        footer={
          <>
            <Button variant="outlined" onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button
              variant="danger"
              isLoading={deleting}
              loadingLabel="正在删除"
              onClick={() => void handleDelete()}
            >
              确认删除
            </Button>
          </>
        }
      >
        <p className="library-view__import-note">
          将从本地资料库移除“{deleteTarget?.name}”及其 Mock 解析结果。后续任务将不再检索这份资料。
        </p>
      </Dialog>

      {feedback ? (
        <p className="library-view__feedback" role="status">
          {feedback}
        </p>
      ) : null}
    </Wrapper>
  )
}
