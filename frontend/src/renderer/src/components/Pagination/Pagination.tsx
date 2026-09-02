import { ChevronDown, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from 'lucide-react'
import styled from 'styled-components'

// paginate 计算结果：startIndex 与 endIndex 构成左闭右开区间，可直接用于数组切片。
export interface PaginateResult {
  page: number // 钳制后的合法页码
  pageCount: number // 总页数，total 为 0 时仍保持 1
  startIndex: number // 当前页起始下标（包含）
  endIndex: number // 当前页结束下标（不包含）
}

// 分页切片纯函数：不改变条目内容与顺序，只负责页码钳制与区间计算。
// 接入方在删除数据或切换筛选后重新调用，即可把越界页码钳制回合法范围。
// 契约冻结 paginate 与组件同模块导出（feature 层直接复用），此处有意豁免
// react-refresh 的“仅导出组件”约束——该约束只影响开发期热更新粒度，不影响正确性。
// eslint-disable-next-line react-refresh/only-export-components
export function paginate(total: number, page: number, pageSize: number): PaginateResult {
  // 防御：pageSize <= 0 会导致除零或负步长，统一按每页 1 条处理。
  const safePageSize = Number.isFinite(pageSize) && pageSize > 0 ? Math.floor(pageSize) : 1
  // 防御：负数总量按 0 处理，空数据仍停留在第 1 页且切片区间为空。
  const safeTotal = Number.isFinite(total) && total > 0 ? Math.floor(total) : 0
  const pageCount = Math.max(1, Math.ceil(safeTotal / safePageSize))
  // 页码越界（小于 1 或超过末页）时钳制到 [1, pageCount]。
  const safePage = Number.isFinite(page) ? Math.min(Math.max(1, Math.floor(page)), pageCount) : 1
  const startIndex = (safePage - 1) * safePageSize

  return {
    page: safePage,
    pageCount,
    startIndex,
    endIndex: Math.min(startIndex + safePageSize, safeTotal)
  }
}

export interface PaginationProps {
  page: number // 当前页，1 起
  pageSize: number // 每页条数
  total: number // 全量条数（非本页条数）
  pageSizeOptions?: readonly number[] // 默认 [5, 10, 20]
  // 是否渲染每页条数下拉（默认渲染）；固定每页条数的消费方（如资料库页）传 false。
  pageSizeSelector?: boolean
  // 是否保留"纸面白窄条 + 描边"外框（默认保留）；无边框模式用于深色/同底容器内。
  framed?: boolean
  onPageChange: (page: number) => void
  // 每页条数变化回调；未提供时下拉不渲染（无论 pageSizeSelector 取值）。
  onPageSizeChange?: (pageSize: number) => void
}

// 每页条数选项闭集：产品约定一页最多 20 条，选项固定为 5 / 10 / 20。
const DEFAULT_PAGE_SIZE_OPTIONS: readonly number[] = [5, 10, 20]

const Wrapper = styled.div`
  /* 分页栏与列表筛选工具栏同一形态：纸面白窄条 + 薄雾描边，平面分层、不加投影。 */
  .pagination__bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  /* 无每页条数下拉时仅剩翻页簇：整体靠右对齐。 */
  .pagination__bar--controls-only {
    justify-content: flex-end;
  }

  /* 无外框模式：去掉描边、底色与内边距，融入所在容器背景（间距由容器 gap 提供）。 */
  .pagination__bar--borderless {
    padding: 0;
    border: none;
    background: transparent;
  }

  /* 每页条数下拉沿用输入框 Token：40px 高、钢线描边、纸面白底，箭头自绘替代原生样式。
     与 LibraryToolbar 的筛选下拉为同构样式，修改任一处须同步另一处（第三个消费者出现时抽共享组件）。 */
  .pagination__select-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
  }

  .pagination__select {
    min-height: 40px;
    padding: 0 ${({ theme }) => theme.spacing.xxxl} 0 ${({ theme }) => theme.spacing.md};
    appearance: none;
    color: ${({ theme }) => theme.colors.text.primary};
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .pagination__chevron {
    position: absolute;
    right: ${({ theme }) => theme.spacing.md};
    display: inline-flex;
    color: ${({ theme }) => theme.colors.text.secondary};
    pointer-events: none;
  }

  .pagination__select:focus {
    outline: none;
    border-color: ${({ theme }) => theme.colors.border.focus};
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  /* 右侧翻页簇：四个图标按钮与当前页信息同行排布。 */
  .pagination__controls {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  /* 翻页按钮：36px 方形描边图标按钮，悬停描边转品牌蓝，按下下沉 1px。 */
  .pagination__nav-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 36px;
    height: 36px;
    padding: 0;
    color: ${({ theme }) => theme.colors.text.primary};
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
    transition:
      background ${({ theme }) => theme.motion.fast},
      border-color ${({ theme }) => theme.motion.fast},
      transform ${({ theme }) => theme.motion.fast};
  }

  .pagination__nav-btn:hover:not(:disabled) {
    border-color: ${({ theme }) => theme.colors.border.focus};
  }

  .pagination__nav-btn:focus-visible {
    outline: none;
    border-color: ${({ theme }) => theme.colors.border.focus};
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .pagination__nav-btn:active:not(:disabled) {
    transform: translateY(1px);
  }

  /* 禁用态遵循全局规则：中性面底 + 雾灰图标 + not-allowed，不只降透明度。 */
  .pagination__nav-btn:disabled {
    color: ${({ theme }) => theme.colors.text.disabled};
    border-color: ${({ theme }) => theme.colors.transparent};
    background: ${({ theme }) => theme.colors.action.disabled};
    cursor: not-allowed;
  }

  /* 当前页信息：等宽数字保证翻页刷新时计数不跳动。 */
  .pagination__page-status {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  @media (prefers-reduced-motion: reduce) {
    .pagination__nav-btn {
      transition: none;
    }
  }
`

// Pagination 是纯受控分页栏：展示经 paginate 钳制后的页码，只上报翻页与每页条数意图；
// 页码状态由接入方持有，pageSize 变化后重置回第 1 页同样由接入方负责。
export function Pagination({
  page,
  pageSize,
  total,
  pageSizeOptions = DEFAULT_PAGE_SIZE_OPTIONS,
  pageSizeSelector = true,
  framed = true,
  onPageChange,
  onPageSizeChange
}: PaginationProps): React.JSX.Element {
  const { page: safePage, pageCount } = paginate(total, page, pageSize)
  const showSelector = pageSizeSelector && Boolean(onPageSizeChange)
  const barClassName = [
    'pagination__bar',
    showSelector ? '' : 'pagination__bar--controls-only',
    framed ? '' : 'pagination__bar--borderless'
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <Wrapper as="nav" aria-label="分页">
      <div className={barClassName}>
        {showSelector ? (
          <span className="pagination__select-wrap">
            <select
              className="pagination__select"
              aria-label="每页显示条数"
              value={String(pageSize)}
              onChange={(event) => onPageSizeChange?.(Number(event.target.value))}
            >
              {pageSizeOptions.map((size) => (
                <option value={String(size)} key={size}>
                  每页 {size} 条
                </option>
              ))}
            </select>
            <span className="pagination__chevron" aria-hidden="true">
              <ChevronDown size={16} strokeWidth={2} />
            </span>
          </span>
        ) : null}
        <div className="pagination__controls">
          <button
            type="button"
            className="pagination__nav-btn"
            aria-label="第一页"
            disabled={safePage <= 1}
            onClick={() => onPageChange(1)}
          >
            <ChevronsLeft size={16} strokeWidth={2} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="pagination__nav-btn"
            aria-label="上一页"
            disabled={safePage <= 1}
            onClick={() => onPageChange(safePage - 1)}
          >
            <ChevronLeft size={16} strokeWidth={2} aria-hidden="true" />
          </button>
          <span className="pagination__page-status" aria-current="page">
            第 {safePage} / {pageCount} 页 · 共 {total} 条
          </span>
          <button
            type="button"
            className="pagination__nav-btn"
            aria-label="下一页"
            disabled={safePage >= pageCount}
            onClick={() => onPageChange(safePage + 1)}
          >
            <ChevronRight size={16} strokeWidth={2} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="pagination__nav-btn"
            aria-label="最后一页"
            disabled={safePage >= pageCount}
            onClick={() => onPageChange(pageCount)}
          >
            <ChevronsRight size={16} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      </div>
    </Wrapper>
  )
}
