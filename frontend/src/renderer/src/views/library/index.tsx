import { Info, Upload } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import styled from 'styled-components'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { Button } from '../../components/Button/Button'
import { Pagination } from '../../components/Pagination/Pagination'
import { useLibraryPageState } from '../../features/library'
import { DeleteEntryDialog } from './components/DeleteEntryDialog'
import { LibraryCardList } from './components/LibraryCardList'
import { LibraryToolbar } from './components/LibraryToolbar'
import { UploadResultPanel } from './components/UploadResultPanel'

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};

  .library-page__header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.xl};
  }

  .library-page__title,
  .library-page__description {
    margin: 0;
  }

  .library-page__title {
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .library-page__description {
    max-width: 70ch;
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  /* 上传入口右侧对齐，副文案如实标注副本边界：保存副本但不读取内容。 */
  .library-page__upload-area {
    display: grid;
    justify-items: end;
    gap: ${({ theme }) => theme.spacing.xs};
    flex: 0 0 auto;
  }

  .library-page__upload-note {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  /* 页面底部固定边界说明（PRD 3.2 修订）：副本仅在用户创建任务时主动选择
     才会成为该任务的来源材料，除此之外不进入任何任务。 */
  .library-page__footnote {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.md} ${({ theme }) => theme.spacing.lg};
    color: ${({ theme }) => theme.colors.text.secondary};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .library-page__footnote p {
    margin: 0;
  }
`

// 资料库列表页（P10）：上传、筛选、搜索、删除确认均通过 library 域白名单 API 完成；
// 页面不提供任何通向任务分析的入口，边界说明常驻页脚。
export function LibraryView(): React.JSX.Element {
  const libraryState = useLibraryPageState()
  // 卡片"编辑"进入条目编辑页；与删除确认一样由页面统一编排路由。
  const navigate = useNavigate()

  return (
    <Wrapper>
      <header className="library-page__header">
        <div>
          <h1 className="library-page__title">资料库</h1>
          <p className="library-page__description">
            统一管理本地资料副本与备注；资料不会被任何任务自动使用，需要时仍在任务内单独选择。
          </p>
        </div>
        <div className="library-page__upload-area">
          <Button
            variant="primary"
            isLoading={libraryState.uploading}
            loadingLabel="正在上传"
            leadingIcon={<Upload size={16} strokeWidth={2} aria-hidden="true" />}
            onClick={() => void libraryState.uploadFiles()}
          >
            上传资料
          </Button>
          <p className="library-page__upload-note">上传保存副本 · 不读取文件内容</p>
        </div>
      </header>

      {libraryState.uploadResult ? (
        <UploadResultPanel
          result={libraryState.uploadResult}
          onDismiss={libraryState.dismissUploadResult}
        />
      ) : null}

      {libraryState.error ? (
        <ErrorPanel error={libraryState.error} onRetry={libraryState.reload} />
      ) : null}

      <LibraryToolbar
        availableTags={libraryState.availableTags}
        selectedTag={libraryState.selectedTag}
        keyword={libraryState.keyword}
        resultCount={libraryState.total}
        hasActiveFilters={libraryState.hasActiveFilters}
        onSelectTag={libraryState.setSelectedTag}
        onChangeKeyword={libraryState.setKeyword}
        onReset={libraryState.resetFilters}
      />

      {/* 卡片列表只消费当前页；空态区分"库为空"（无筛选且服务端 total 为 0）与
          "筛选无结果"——服务端筛选后页面只掌握筛选总数，是否启用筛选用标志表达。 */}
      <LibraryCardList
        entries={libraryState.entries}
        libraryIsEmpty={libraryState.total === 0 && !libraryState.hasActiveFilters}
        loading={libraryState.loading}
        uploading={libraryState.uploading}
        onOpenEntry={(entry) => navigate(`/library/${encodeURIComponent(entry.entryId)}`)}
        onRequestDelete={libraryState.requestDelete}
        onUpload={() => void libraryState.uploadFiles()}
      />

      {/* 分页栏紧随卡片列表、位于页脚边界说明之上，视觉上是列表的自然延伸。
          库本身为空（含首次读取骨架屏阶段）时不渲染，避免与空态/骨架屏叠加；
          分页对筛选后的结果集计数（服务端 total），翻页与每页条数意图全部交回
          feature 层编排。 */}
      {/* 与任务列表语义一致：筛选后结果集为空时不渲染分页栏，只保留空态。 */}
      {libraryState.total > 0 ? (
        <Pagination
          page={libraryState.page}
          pageSize={libraryState.pageSize}
          total={libraryState.total}
          onPageChange={libraryState.setPage}
          onPageSizeChange={libraryState.setPageSize}
        />
      ) : null}

      <footer className="library-page__footnote">
        <Info size={14} strokeWidth={2} aria-hidden="true" />
        <p>
          资料库在本地保存文件副本与备注；仅当你创建任务时主动选择，副本才会作为该任务的来源材料。
        </p>
      </footer>

      <DeleteEntryDialog
        entry={libraryState.pendingDelete}
        deleting={libraryState.deleting}
        onCancel={libraryState.cancelDelete}
        onConfirm={() => void libraryState.confirmDelete()}
      />
    </Wrapper>
  )
}
