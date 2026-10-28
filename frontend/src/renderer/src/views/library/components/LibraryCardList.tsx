import { File, FileImage, FileSpreadsheet, FileText, PencilLine, Trash2 } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import styled from 'styled-components'
import type { LibraryEntry } from '@shared/contracts/library'
import { Button } from '../../../components/Button/Button'
import { EmptyState } from '../../../components/EmptyState/EmptyState'
import { formatBytes, formatTaskTimestamp } from '../../../features/format'

interface LibraryCardListProps {
  /** 当前页条目：服务端已按筛选与分页返回，组件不再自行过滤或切片。 */
  entries: readonly LibraryEntry[]
  /** 库本身是否为空（无筛选且服务端 total 为 0）：区分两种空态的判据。 */
  libraryIsEmpty: boolean
  loading: boolean
  uploading: boolean
  onOpenEntry: (entry: LibraryEntry) => void
  onRequestDelete: (entry: LibraryEntry) => void
  onUpload: () => void
}

// 按扩展名映射文件类型图标：文档/表格/图片各归其形，未知类型回落到通用文件。
function getFileIcon(extension: string): LucideIcon {
  if (extension === '.xlsx') return FileSpreadsheet
  if (['.png', '.jpg', '.jpeg'].includes(extension)) return FileImage
  if (['.pdf', '.docx', '.doc', '.txt'].includes(extension)) return FileText
  return File
}

function getExtensionLabel(extension: string): string {
  return extension.replace(/^\./, '').toUpperCase()
}

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};

  /* 网格卡片列表：列数随窗口宽度自适应，卡片之间保留 16px 间隙，不使用共享表头。 */
  .library-list__grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
    gap: ${({ theme }) => theme.spacing.lg};
    align-items: stretch;
  }

  /* 资料卡片：白纸面 + 1px 薄雾描边的静止平面形态，不加投影与悬停反馈。 */
  .library-list__card {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .library-list__identity {
    min-width: 0;
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .library-list__file-icon {
    width: 36px;
    height: 36px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.link};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .library-list__identity-copy {
    min-width: 0;
  }

  .library-list__name,
  .library-list__file {
    margin: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .library-list__name {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .library-list__file {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  /* 标签是分类信息而非状态，使用中性灰标签，不占用状态四色语义。 */
  .library-list__tags {
    display: flex;
    flex-wrap: wrap;
    gap: ${({ theme }) => theme.spacing.xs};
  }

  .library-list__tag {
    display: inline-flex;
    align-items: center;
    min-height: 22px;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 0 ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .library-list__tags-empty {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  /* 类型 / 大小 / 上传三行元信息随卡片携带微标签，替代共享列头。 */
  .library-list__meta {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    margin: 0;
  }

  .library-list__meta-row {
    display: grid;
    grid-template-columns: 40px minmax(0, 1fr);
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .library-list__cell-label {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .library-list__cell-value {
    margin: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
  }

  /* 操作区锚定卡片底部，保持同排卡片动作对齐；删除前必须经过确认对话框。 */
  .library-list__actions {
    display: flex;
    justify-content: flex-end;
    gap: ${({ theme }) => theme.spacing.sm};
    margin-top: auto;
    padding-top: ${({ theme }) => theme.spacing.sm};
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .library-list__skeleton {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .library-list__skeleton-label {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }

  .library-list__skeleton-card {
    height: 208px;
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.default};
    animation: library-list-pulse 1.2s ease-in-out infinite alternate;
  }

  @keyframes library-list-pulse {
    from {
      opacity: 0.48;
    }

    to {
      opacity: 1;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .library-list__skeleton-card {
      animation: none;
    }
  }
`

function LibraryListSkeleton(): React.JSX.Element {
  return (
    <div className="library-list__skeleton" role="status" aria-live="polite">
      <span className="library-list__skeleton-label">正在读取资料列表</span>
      {Array.from({ length: 4 }, (_, index) => (
        <span className="library-list__skeleton-card" aria-hidden="true" key={index} />
      ))}
    </div>
  )
}

// 卡片列表只负责密集展示与删除入口分流；筛选、分页、刷新与确认流程由页面编排。
export function LibraryCardList({
  entries,
  libraryIsEmpty,
  loading,
  uploading,
  onOpenEntry,
  onRequestDelete,
  onUpload
}: LibraryCardListProps): React.JSX.Element {
  if (loading) return <LibraryListSkeleton />

  if (entries.length === 0) {
    // 空态区分两种：库本身为空引导上传；有筛选时提示清除条件（入口在工具栏，避免重复动作）。
    return (
      <EmptyState
        title={libraryIsEmpty ? '资料库还是空的' : '没有符合筛选的资料'}
        description={
          libraryIsEmpty
            ? '把常用材料添加到本地资料库，统一维护名称、备注和标签。用于任务时，所选材料会上传至服务器处理。'
            : '换一个标签或搜索关键词，或使用工具栏的清除筛选按钮恢复全量列表。'
        }
        action={
          libraryIsEmpty ? (
            <Button variant="primary" disabled={uploading} onClick={onUpload}>
              上传第一份资料
            </Button>
          ) : undefined
        }
      />
    )
  }

  return (
    <Wrapper as="section" aria-label="资料列表">
      <div className="library-list__grid">
        {entries.map((entry) => {
          const FileIcon = getFileIcon(entry.extension)
          return (
            <article
              className="library-list__card"
              aria-label={`${entry.name}资料`}
              key={entry.entryId}
            >
              <div className="library-list__identity">
                <span className="library-list__file-icon" aria-hidden="true">
                  <FileIcon size={18} strokeWidth={1.9} />
                </span>
                <div className="library-list__identity-copy">
                  <p className="library-list__name" title={entry.name}>
                    {entry.name}
                  </p>
                  <p className="library-list__file" title={entry.fileName}>
                    {entry.fileName}
                  </p>
                </div>
              </div>
              <div className="library-list__tags">
                {entry.tags.length > 0 ? (
                  entry.tags.map((tag) => (
                    <span className="library-list__tag" key={tag}>
                      {tag}
                    </span>
                  ))
                ) : (
                  <p className="library-list__tags-empty">暂无标签</p>
                )}
              </div>
              <dl className="library-list__meta">
                <div className="library-list__meta-row">
                  <dt className="library-list__cell-label">类型</dt>
                  <dd className="library-list__cell-value">{getExtensionLabel(entry.extension)}</dd>
                </div>
                <div className="library-list__meta-row">
                  <dt className="library-list__cell-label">大小</dt>
                  <dd className="library-list__cell-value">{formatBytes(entry.sizeBytes)}</dd>
                </div>
                <div className="library-list__meta-row">
                  <dt className="library-list__cell-label">上传</dt>
                  <dd className="library-list__cell-value">
                    <time dateTime={entry.createdAt}>{formatTaskTimestamp(entry.createdAt)}</time>
                  </dd>
                </div>
              </dl>
              <div className="library-list__actions">
                <Button
                  variant="outlined"
                  leadingIcon={<PencilLine size={15} strokeWidth={2} aria-hidden="true" />}
                  onClick={() => onOpenEntry(entry)}
                >
                  编辑
                </Button>
                <Button
                  variant="danger"
                  leadingIcon={<Trash2 size={15} strokeWidth={2} aria-hidden="true" />}
                  onClick={() => onRequestDelete(entry)}
                >
                  删除
                </Button>
              </div>
            </article>
          )
        })}
      </div>
    </Wrapper>
  )
}
