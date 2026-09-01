import { ChevronDown, Search } from 'lucide-react'
import styled from 'styled-components'
import { LIBRARY_KEYWORD_MAX_LENGTH } from '@shared/contracts/library'
import { Button } from '../../../components/Button/Button'

interface LibraryToolbarProps {
  availableTags: readonly string[]
  selectedTag: string
  keyword: string
  resultCount: number
  totalCount: number
  hasActiveFilters: boolean
  onSelectTag: (tag: string) => void
  onChangeKeyword: (keyword: string) => void
  onReset: () => void
}

const Wrapper = styled.div`
  /* 筛选工具栏是一张窄条纸面，与任务列表工具栏同一形态。 */
  .library-toolbar__bar {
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

  .library-toolbar__controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.md};
  }

  /* 搜索与下拉沿用输入框 Token：40px 高、钢线描边、纸面白底、4px 圆角。
     与 Pagination 的每页条数下拉为同构样式，修改任一处须同步另一处。 */
  .library-toolbar__field {
    position: relative;
    display: inline-flex;
    align-items: center;
  }

  .library-toolbar__search-icon {
    position: absolute;
    left: ${({ theme }) => theme.spacing.md};
    display: inline-flex;
    color: ${({ theme }) => theme.colors.text.secondary};
    pointer-events: none;
  }

  .library-toolbar__search-input {
    min-width: 220px;
    min-height: 40px;
    /* 垂直内边距保持 0，由 min-height 让单行内容自然垂直居中；
       左侧让位给绝对定位的搜索图标：12px 起点 + 16px 图标 + 8px 间隙。 */
    padding: 0 calc(${({ theme }) => theme.spacing.md} + 16px + ${({ theme }) => theme.spacing.sm});
    color: ${({ theme }) => theme.colors.text.primary};
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .library-toolbar__select-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
  }

  .library-toolbar__select {
    min-width: 150px;
    min-height: 40px;
    padding: 0 ${({ theme }) => theme.spacing.xxxl} 0 ${({ theme }) => theme.spacing.md};
    appearance: none;
    color: ${({ theme }) => theme.colors.text.primary};
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .library-toolbar__chevron {
    position: absolute;
    right: ${({ theme }) => theme.spacing.md};
    display: inline-flex;
    color: ${({ theme }) => theme.colors.text.secondary};
    pointer-events: none;
  }

  .library-toolbar__search-input:focus,
  .library-toolbar__select:focus {
    outline: none;
    border-color: ${({ theme }) => theme.colors.border.focus};
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .library-toolbar__count {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
  }
`

// 工具栏只承载筛选与搜索的受控输入；状态与匹配逻辑全部由 feature 层派生。
export function LibraryToolbar({
  availableTags,
  selectedTag,
  keyword,
  resultCount,
  totalCount,
  hasActiveFilters,
  onSelectTag,
  onChangeKeyword,
  onReset
}: LibraryToolbarProps): React.JSX.Element {
  return (
    <Wrapper as="section" aria-label="资料筛选">
      <div className="library-toolbar__bar">
        <div className="library-toolbar__controls">
          <span className="library-toolbar__field">
            <span className="library-toolbar__search-icon" aria-hidden="true">
              <Search size={16} strokeWidth={2} />
            </span>
            <input
              className="library-toolbar__search-input"
              type="text"
              value={keyword}
              aria-label="搜索资料名称"
              placeholder="搜索资料名称"
              maxLength={LIBRARY_KEYWORD_MAX_LENGTH}
              onChange={(event) => onChangeKeyword(event.target.value)}
            />
          </span>
          <span className="library-toolbar__select-wrap">
            <select
              className="library-toolbar__select"
              value={selectedTag}
              aria-label="按标签筛选"
              onChange={(event) => onSelectTag(event.target.value)}
            >
              <option value="">全部标签</option>
              {availableTags.map((tag) => (
                <option value={tag} key={tag}>
                  {tag}
                </option>
              ))}
            </select>
            <span className="library-toolbar__chevron" aria-hidden="true">
              <ChevronDown size={16} strokeWidth={2} />
            </span>
          </span>
          {hasActiveFilters ? (
            <Button variant="secondary" onClick={onReset}>
              清除筛选
            </Button>
          ) : null}
        </div>
        <p className="library-toolbar__count">
          当前 {resultCount} / 共 {totalCount} 份
        </p>
      </div>
    </Wrapper>
  )
}
