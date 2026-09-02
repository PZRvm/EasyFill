import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ChevronDown,
  File,
  FileImage,
  FileSpreadsheet,
  FileText,
  LibraryBig,
  Search
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import styled from 'styled-components'
import { LIBRARY_KEYWORD_MAX_LENGTH } from '@shared/contracts/library'
import type { LibraryEntry, LibraryQuery } from '@shared/contracts/library'
import { DEFAULT_PAGE_SIZE, type PageSize } from '@shared/contracts/pagination'
import { LIBRARY_SOURCE_MAX_ENTRIES } from '@shared/contracts/task'
import type { EasyFillError } from '@shared/errors'
import { useSession } from '../../../app/providers/session-context'
import { Button } from '../../../components/Button/Button'
import { Dialog } from '../../../components/Dialog/Dialog'
import { EmptyState } from '../../../components/EmptyState/EmptyState'
import { ErrorPanel } from '../../../components/ErrorPanel/ErrorPanel'
import { Pagination } from '../../../components/Pagination/Pagination'
import { formatBytes, formatTaskTimestamp } from '../../../features/format'
import { easyfillApi } from '../../../services/easyfill-api'

// 任务创建页私有的资料库来源选择器【3.2 追加】：以 Dialog 形态消费既有 library.list
// 服务端分页契约，让用户多选资料条目后由页面把 entryId 列表交给
// tasks.addSourceFilesFromLibrary 复制为任务来源材料。
//
// 与 views/library 的卡片/工具栏存在有意的形态重复（计划风险表已登记为已知重复）：
// 本组件是页面私有选择器，不跨目录引用 library 页组件；标签池汇总同样在本组件内
// 重新实现，待出现第三个消费方时再抽共享。
//
// 进程边界：组件只持有 LibraryEntry 元数据（契约本身无路径字段），确认时只上送
// entryId 列表，复制、重 Hash 与去重全部发生在 Main。

// 按扩展名映射文件类型图标：与 LibraryCardList 保持同一映射口径。
function getFileIcon(extension: string): LucideIcon {
  if (extension === '.xlsx') return FileSpreadsheet
  if (['.png', '.jpg', '.jpeg'].includes(extension)) return FileImage
  if (['.pdf', '.docx', '.doc', '.txt'].includes(extension)) return FileText
  return File
}

function getExtensionLabel(extension: string): string {
  return extension.replace(/^\./, '').toUpperCase()
}

// 标签池汇总（按首次出现顺序去重）：与 features/library 的 collectLibraryTags 逻辑一致，
// 为不触碰 library 页文件集而就地重实现；条目顺序稳定时结果可重复。
function collectTags(entries: readonly LibraryEntry[]): string[] {
  const seen = new Set<string>()
  for (const entry of entries) {
    for (const tag of entry.tags) seen.add(tag)
  }
  return [...seen]
}

export interface LibrarySourcePickerProps {
  /** 关闭选择器（取消、右上角关闭或引导跳转前都会触发）。 */
  onClose: () => void
  /** 确认添加：上送所选条目 entryId 列表，复制与去重由页面 handler 编排。 */
  onConfirm: (entryIds: string[]) => void
}

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.md};

  /* 对话框主体内容容器：Dialog body 本身是纯块级滚动区（无 gap），搜索行、
     列表、分页栏与说明文字的纵向间隔由本容器统一提供。 */
  .library-picker__body {
    display: grid;
    gap: ${({ theme }) => theme.spacing.md};
  }

  /* 分页栏作用域覆盖：对话框 body 与分页栏同为纸面白底，共享组件的薄雾描边
     （subtle）在白底上不可见；此处改用钢线描边（与输入框同一 Token）。
     选择器叠加两层类名保证特异性高于 Pagination 自身规则。 */
  .library-picker__body .library-picker__pagination .pagination__bar {
    border-color: ${({ theme }) => theme.colors.border.default};
  }

  /* 筛选行：搜索框 + 标签下拉 + 已选计数，样式口径与 LibraryToolbar 同构。 */
  .library-picker__filters {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .library-picker__search-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
    flex: 1 1 180px;
  }

  .library-picker__search-icon {
    position: absolute;
    left: ${({ theme }) => theme.spacing.md};
    display: inline-flex;
    color: ${({ theme }) => theme.colors.text.secondary};
    pointer-events: none;
  }

  /* 搜索框沿用输入框 Token：40px 高、钢线描边、纸面白底，左内边距为前导图标让位。 */
  .library-picker__search {
    width: 100%;
    min-height: 40px;
    box-sizing: border-box;
    padding: 0 calc(${({ theme }) => theme.spacing.md} + 16px + ${({ theme }) => theme.spacing.sm});
    color: ${({ theme }) => theme.colors.text.primary};
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .library-picker__tag-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
  }

  .library-picker__tag-select {
    min-width: 140px;
    min-height: 40px;
    padding: 0 ${({ theme }) => theme.spacing.xxxl} 0 ${({ theme }) => theme.spacing.md};
    appearance: none;
    color: ${({ theme }) => theme.colors.text.primary};
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .library-picker__chevron {
    position: absolute;
    right: ${({ theme }) => theme.spacing.md};
    display: inline-flex;
    color: ${({ theme }) => theme.colors.text.secondary};
    pointer-events: none;
  }

  .library-picker__search:focus,
  .library-picker__tag-select:focus {
    outline: none;
    border-color: ${({ theme }) => theme.colors.border.focus};
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  /* 已选计数与单次上限提示：等宽数字保证选择变化时计数不跳动。 */
  .library-picker__selection {
    margin: 0;
    margin-left: auto;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .library-picker__selection--active {
    color: ${({ theme }) => theme.colors.text.link};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  /* 列表区：单列紧凑卡片，超出对话框可视高度时由 Dialog body 滚动承接。 */
  .library-picker__list {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    margin: 0;
    padding: 0;
    list-style: none;
  }

  /* 可选卡片：整卡即 label（点击任意位置切换勾选），选中态用品牌蓝描边 + 浅蓝底
     表达，与系统内"选中 = 品牌蓝描边 + 浅蓝底"的既有语义一致。 */
  .library-picker__card {
    display: grid;
    grid-template-columns: auto auto minmax(0, 1fr);
    align-items: start;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.md};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
    cursor: pointer;
    transition:
      border-color ${({ theme }) => theme.motion.fast},
      background ${({ theme }) => theme.motion.fast};
  }

  .library-picker__card:hover {
    border-color: ${({ theme }) => theme.colors.border.default};
  }

  .library-picker__card--selected {
    border-color: ${({ theme }) => theme.colors.border.focus};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  /* 达到单次上限后未选中的条目不可再勾选：如实禁用而非静默忽略。 */
  .library-picker__card--capped {
    cursor: not-allowed;
  }

  .library-picker__card--capped .library-picker__name,
  .library-picker__card--capped .library-picker__file,
  .library-picker__card--capped .library-picker__meta {
    color: ${({ theme }) => theme.colors.text.disabled};
  }

  .library-picker__check {
    width: 18px;
    height: 18px;
    margin: 9px 0 0;
    accent-color: ${({ theme }) => theme.colors.action.primary};
  }

  .library-picker__check:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .library-picker__file-icon {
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

  .library-picker__identity {
    min-width: 0;
    display: grid;
    gap: ${({ theme }) => theme.spacing.xs};
  }

  .library-picker__name,
  .library-picker__file {
    margin: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .library-picker__name {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .library-picker__file {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  /* 标签 chips：中性灰分类信息，与资料库卡片同一形态。 */
  .library-picker__tags {
    display: flex;
    flex-wrap: wrap;
    gap: ${({ theme }) => theme.spacing.xs};
  }

  .library-picker__tag {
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

  /* 类型 / 大小 / 上传三段元信息单行排布：信息项与资料库卡片对齐，
     布局压缩为单行以适配对话框宽度。 */
  .library-picker__meta {
    display: flex;
    flex-wrap: wrap;
    gap: ${({ theme }) => theme.spacing.xs} ${({ theme }) => theme.spacing.md};
    margin: 0;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
  }

  .library-picker__meta-value {
    color: ${({ theme }) => theme.colors.text.primary};
  }

  .library-picker__footer-note {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }

  /* 首次加载骨架：与资料库列表同款的脉冲占位，reduced-motion 下停用动画。 */
  .library-picker__skeleton {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .library-picker__skeleton-label {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }

  .library-picker__skeleton-card {
    height: 104px;
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
    animation: library-picker-pulse 1.2s ease-in-out infinite alternate;
  }

  @keyframes library-picker-pulse {
    from {
      opacity: 0.48;
    }

    to {
      opacity: 1;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .library-picker__card {
      transition: none;
    }

    .library-picker__skeleton-card {
      animation: none;
    }
  }
`

// 选择器以"挂载即打开"的方式消费：每次打开由页面条件渲染新实例，
// 筛选、页码与已选集合自然回到初始状态，也保证每次打开拿到最新资料列表。
export function LibrarySourcePicker({
  onClose,
  onConfirm
}: LibrarySourcePickerProps): React.JSX.Element {
  const navigate = useNavigate()
  const { handleApiError } = useSession()
  const [entries, setEntries] = useState<LibraryEntry[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<EasyFillError | null>(null)
  const [availableTags, setAvailableTags] = useState<string[]>([])
  const [selectedTag, setSelectedTag] = useState('')
  const [keyword, setKeyword] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<PageSize>(DEFAULT_PAGE_SIZE)
  // 已选条目集合按 entryId 记录（跨页、跨筛选保持），确认时整体上送。
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set())
  // 错误重拉信号：自增一次即按当前筛选重新请求当前页（保留用户已输入的条件）。
  const [reloadToken, setReloadToken] = useState(0)
  // 请求序号：快速连续筛选/翻页时丢弃过期响应，只应用最新一次请求的结果。
  const requestSeq = useRef(0)
  const hasActiveFilters = selectedTag !== '' || keyword.trim() !== ''
  // 库本身是否为空（无筛选且服务端 total 为 0）：区分空库引导与筛选无结果两种空态。
  const libraryIsEmpty = total === 0 && !hasActiveFilters
  const atSelectionCap = selectedIds.size >= LIBRARY_SOURCE_MAX_ENTRIES

  // 组装列表查询：tag 与去空白后为空的 keyword 省略（契约拒绝空值字段）。
  const buildQuery = useCallback(
    (): LibraryQuery => ({
      ...(selectedTag !== '' ? { tag: selectedTag } : {}),
      ...(keyword.trim() !== '' ? { keyword: keyword.trim() } : {}),
      page,
      pageSize
    }),
    [keyword, page, pageSize, selectedTag]
  )

  // 列表拉取：筛选 / 页码 / 每页条数 / 重拉信号变化即重新请求当前页；首次加载走
  // 骨架屏，后续翻页沿用旧数据直至新页返回（与资料库页行为一致）。
  useEffect(() => {
    // 序号丢弃过期响应 + active 拦截卸载后 setState（与 use-task-draft 的双保护一致）。
    let active = true
    const seq = requestSeq.current + 1
    requestSeq.current = seq
    void easyfillApi.library
      .list(buildQuery())
      .then((result) => {
        if (!active || seq !== requestSeq.current) return
        setEntries(result.items)
        setTotal(result.total)
        setError(null)
        // 末页越界钳制：筛选收缩后当前页被取空时按服务端 total 回退到最后合法页。
        const lastPage = Math.max(1, Math.ceil(result.total / pageSize))
        if (result.items.length === 0 && result.total > 0 && lastPage !== page) {
          setLoading(true)
          setPage(lastPage)
          return
        }
        setLoading(false)
      })
      .catch((caughtError: unknown) => {
        if (!active || seq !== requestSeq.current) return
        setError(handleApiError(caughtError))
        setLoading(false)
      })
    return () => {
      active = false
    }
  }, [buildQuery, handleApiError, page, pageSize, reloadToken])

  // 标签池刷新（挂载时一次）：无筛选第 1 页（每页取契约最大 20）汇总可选标签；
  // 失败静默保持空选项——标签下拉是辅助筛选，不阻断主流程。
  useEffect(() => {
    let active = true
    void easyfillApi.library
      .list({ page: 1, pageSize: DEFAULT_PAGE_SIZE })
      .then((result) => {
        if (active) setAvailableTags(collectTags(result.items))
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [])

  // 标签筛选变化意味着结果集整体重排：无论旧页码是否仍合法，统一回到第 1 页。
  function changeSelectedTag(tag: string): void {
    setSelectedTag(tag)
    setPage(1)
  }

  // 搜索关键词逐字变化同理回第 1 页；快速输入由请求序号丢弃过期响应。
  function changeKeyword(nextKeyword: string): void {
    setKeyword(nextKeyword)
    setPage(1)
  }

  // 每页条数变化后旧页码失去语义，重置第 1 页。
  function changePageSize(nextPageSize: number): void {
    setPageSize(nextPageSize as PageSize)
    setPage(1)
  }

  // 清除筛选是结果集变化的特例，同样回到第 1 页。
  function clearFilters(): void {
    setKeyword('')
    setSelectedTag('')
    setPage(1)
  }

  // 切换条目勾选：整卡可点（label 原生行为），这里只维护 entryId 集合；
  // 达到单次上限后忽略新增勾选（上限项在视图层已禁用，此处是第二道防线）。
  function toggleEntry(entryId: string): void {
    setSelectedIds((current) => {
      const next = new Set(current)
      if (next.has(entryId)) {
        next.delete(entryId)
      } else if (next.size < LIBRARY_SOURCE_MAX_ENTRIES) {
        next.add(entryId)
      }
      return next
    })
  }

  // 空库引导跳转资料库页：应用内路由导航（不新开系统窗口），先关闭选择器再离开本页。
  function goUploadToLibrary(): void {
    onClose()
    navigate('/library')
  }

  return (
    <Wrapper>
      <Dialog
        open
        title="从资料库选择来源材料"
        description="勾选资料条目加入本任务；系统会把副本复制进任务，资料库原件不受影响。"
        onClose={onClose}
        footer={
          <>
            <Button variant="secondary" onClick={onClose}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={selectedIds.size === 0}
              leadingIcon={<LibraryBig size={16} strokeWidth={2} aria-hidden="true" />}
              onClick={() => onConfirm([...selectedIds])}
            >
              确认添加 {selectedIds.size} 份
            </Button>
          </>
        }
      >
        {error ? (
          <ErrorPanel
            error={error}
            onRetry={() => {
              // 重试回到加载态，按当前筛选与页码重新拉取（不丢弃用户输入）。
              setLoading(true)
              setReloadToken((token) => token + 1)
            }}
          />
        ) : loading ? (
          <div className="library-picker__skeleton" role="status" aria-live="polite">
            <span className="library-picker__skeleton-label">正在读取资料列表</span>
            {Array.from({ length: 3 }, (_, index) => (
              <span className="library-picker__skeleton-card" aria-hidden="true" key={index} />
            ))}
          </div>
        ) : entries.length === 0 ? (
          <EmptyState
            title={libraryIsEmpty ? '资料库还是空的' : '没有符合筛选的资料'}
            description={
              libraryIsEmpty
                ? '先到资料库上传常用材料，再回到这里选择加入任务；上传只保存副本，不会读取文件内容。'
                : '换一个标签或搜索关键词，或清除筛选恢复全量列表。'
            }
            action={
              libraryIsEmpty ? (
                <Button
                  variant="primary"
                  leadingIcon={<LibraryBig size={16} strokeWidth={2} aria-hidden="true" />}
                  onClick={goUploadToLibrary}
                >
                  去资料库上传
                </Button>
              ) : (
                <Button variant="secondary" onClick={clearFilters}>
                  清除筛选
                </Button>
              )
            }
          />
        ) : (
          <div className="library-picker__body">
            <div className="library-picker__filters">
              <span className="library-picker__search-wrap">
                <span className="library-picker__search-icon" aria-hidden="true">
                  <Search size={16} strokeWidth={2} />
                </span>
                <input
                  className="library-picker__search"
                  type="text"
                  value={keyword}
                  aria-label="搜索资料名称"
                  placeholder="搜索资料名称"
                  maxLength={LIBRARY_KEYWORD_MAX_LENGTH}
                  onChange={(event) => changeKeyword(event.target.value)}
                />
              </span>
              <span className="library-picker__tag-wrap">
                <select
                  className="library-picker__tag-select"
                  value={selectedTag}
                  aria-label="按标签筛选"
                  onChange={(event) => changeSelectedTag(event.target.value)}
                >
                  <option value="">全部标签</option>
                  {availableTags.map((tag) => (
                    <option value={tag} key={tag}>
                      {tag}
                    </option>
                  ))}
                </select>
                <span className="library-picker__chevron" aria-hidden="true">
                  <ChevronDown size={16} strokeWidth={2} />
                </span>
              </span>
              <p
                className={`library-picker__selection${
                  selectedIds.size > 0 ? ' library-picker__selection--active' : ''
                }`}
                aria-live="polite"
              >
                已选 {selectedIds.size} / {LIBRARY_SOURCE_MAX_ENTRIES} 份
              </p>
            </div>

            <ul className="library-picker__list">
              {entries.map((entry) => {
                const FileIcon = getFileIcon(entry.extension)
                const checked = selectedIds.has(entry.entryId)
                const capped = atSelectionCap && !checked
                return (
                  <li key={entry.entryId}>
                    {/* 整卡即 label：点击卡片任意位置切换勾选，键盘焦点落在 checkbox。 */}
                    <label
                      className={`library-picker__card${checked ? ' library-picker__card--selected' : ''}${
                        capped ? ' library-picker__card--capped' : ''
                      }`}
                    >
                      <input
                        className="library-picker__check"
                        type="checkbox"
                        checked={checked}
                        disabled={capped}
                        aria-label={`选择 ${entry.name}`}
                        onChange={() => toggleEntry(entry.entryId)}
                      />
                      <span className="library-picker__file-icon" aria-hidden="true">
                        <FileIcon size={18} strokeWidth={1.9} />
                      </span>
                      <span className="library-picker__identity">
                        <span className="library-picker__name" title={entry.name}>
                          {entry.name}
                        </span>
                        <span className="library-picker__file" title={entry.fileName}>
                          {entry.fileName}
                        </span>
                        <span className="library-picker__tags">
                          {entry.tags.length > 0 ? (
                            entry.tags.map((tag) => (
                              <span className="library-picker__tag" key={tag}>
                                {tag}
                              </span>
                            ))
                          ) : (
                            <span className="library-picker__tag">暂无标签</span>
                          )}
                        </span>
                        <span className="library-picker__meta">
                          <span>
                            类型{' '}
                            <span className="library-picker__meta-value">
                              {getExtensionLabel(entry.extension)}
                            </span>
                          </span>
                          <span>
                            大小{' '}
                            <span className="library-picker__meta-value">
                              {formatBytes(entry.sizeBytes)}
                            </span>
                          </span>
                          <span>
                            上传{' '}
                            <span className="library-picker__meta-value">
                              <time dateTime={entry.createdAt}>
                                {formatTaskTimestamp(entry.createdAt)}
                              </time>
                            </span>
                          </span>
                        </span>
                      </span>
                    </label>
                  </li>
                )
              })}
            </ul>

            {/* 分页栏复用列表共享组件：结果集为空时不渲染（上方已由空态接管）；
                外层容器承载对话框内的描边覆盖（见 Wrapper 内样式说明）。 */}
            {total > 0 ? (
              <div className="library-picker__pagination">
                <Pagination
                  page={page}
                  pageSize={pageSize}
                  total={total}
                  onPageChange={setPage}
                  onPageSizeChange={changePageSize}
                />
              </div>
            ) : null}

            <p className="library-picker__footer-note">
              加入任务的是资料副本：重新计算内容校验值并按内容去重，与资料库条目互不影响。
            </p>
          </div>
        )}
      </Dialog>
    </Wrapper>
  )
}
