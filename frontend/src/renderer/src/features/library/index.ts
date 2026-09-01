import { useCallback, useEffect, useMemo, useState } from 'react'
import type { LibraryConflict, LibraryEntry } from '@shared/contracts/library'
import type { EasyFillError } from '@shared/errors'
import { paginate } from '../../components/Pagination/Pagination'
import { useSession } from '../../app/providers/session-context'
import { easyfillApi } from '../../services/easyfill-api'

// 资料库列表页的状态编排：筛选与搜索在派生层完成，标签池始终取自全量列表，
// 避免选中某个标签后下拉选项被当前筛选结果吞掉。上传与删除只追加/清理全量快照。
// 分页同样只发生在派生层：filteredEntries 之后经 paginate 钳制页码并切片，
// 删除当页最后一条等越界场景自动落回最后一个合法页，不改变条目内容与顺序。

export interface LibraryFilterCriteria {
  /** 空字符串表示不按标签筛选；非空时按精确匹配。 */
  tag: string
  /** 名称关键词，包含匹配并忽略大小写，两侧空白不参与匹配。 */
  keyword: string
}

// 纯函数：筛选语义与 Main Mock 服务保持一致（tag 精确 + name 包含、忽略大小写），
// 便于列表页在不重复请求的情况下即时响应筛选与搜索。
export function filterLibraryEntries(
  entries: readonly LibraryEntry[],
  criteria: LibraryFilterCriteria
): LibraryEntry[] {
  const tag = criteria.tag.trim()
  const keyword = criteria.keyword.trim().toLowerCase()
  if (!tag && !keyword) return [...entries]
  return entries.filter((entry) => {
    const tagMatched = !tag || entry.tags.includes(tag)
    const nameMatched = !keyword || entry.name.toLowerCase().includes(keyword)
    return tagMatched && nameMatched
  })
}

// 纯函数：按首次出现顺序汇总标签池，供筛选下拉使用；条目顺序稳定时结果可重复。
export function collectLibraryTags(entries: readonly LibraryEntry[]): string[] {
  const seen = new Set<string>()
  for (const entry of entries) {
    for (const tag of entry.tags) seen.add(tag)
  }
  return [...seen]
}

// 列表页可观测状态与动作清单：视图只消费该接口，不感知拉取与编排细节。
export interface LibraryPageState {
  entries: LibraryEntry[]
  filteredEntries: LibraryEntry[]
  /** 当前页条目切片：与 filteredEntries 同序同项，仅包含当页数据。 */
  pagedEntries: LibraryEntry[]
  /** 当前页码：经 paginate 钳制后的合法值，1 起计。 */
  page: number
  /** 每页条数，默认 20；产品约定一页最多 20 条，选项闭集 [5, 10, 20]。 */
  pageSize: number
  availableTags: string[]
  selectedTag: string
  keyword: string
  hasActiveFilters: boolean
  loading: boolean
  error: EasyFillError | null
  uploading: boolean
  uploadResult: LibraryConflict | null
  pendingDelete: LibraryEntry | null
  deleting: boolean
  /** 变更标签筛选：结果集重排，页码同步重置回第 1 页。 */
  setSelectedTag: (tag: string) => void
  /** 变更搜索关键词：逐字输入期间同样保持第 1 页。 */
  setKeyword: (keyword: string) => void
  /** 直接翻页：目标页由分页组件给出，合法性仍由派生层兜底钳制。 */
  setPage: (page: number) => void
  /** 变更每页条数：旧页码失去语义，同步重置回第 1 页。 */
  setPageSize: (pageSize: number) => void
  uploadFiles: () => Promise<void>
  dismissUploadResult: () => void
  requestDelete: (entry: LibraryEntry) => void
  cancelDelete: () => void
  confirmDelete: () => Promise<void>
  resetFilters: () => void
  reload: () => Promise<void>
}

export function useLibraryPageState(): LibraryPageState {
  const { handleApiError } = useSession()
  // entries 始终是全量快照；loading 只在首次读取时驱动骨架屏，后续刷新不打断列表。
  const [entries, setEntries] = useState<LibraryEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<EasyFillError | null>(null)
  const [selectedTag, setSelectedTag] = useState('')
  const [keyword, setKeyword] = useState('')
  // 分页状态：page 1 起计，pageSize 默认 20；页码合法性统一由派生层钳制兜底。
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [uploading, setUploading] = useState(false)
  const [uploadResult, setUploadResult] = useState<LibraryConflict | null>(null)
  const [pendingDelete, setPendingDelete] = useState<LibraryEntry | null>(null)
  const [deleting, setDeleting] = useState(false)

  // 首次读取沿用任务列表的内联 Promise 链：setState 只发生在异步回调中，
  // 不在 effect 体内同步执行，卸载后通过 active 标记丢弃过期响应。
  useEffect(() => {
    let active = true
    void easyfillApi.library
      .list()
      .then((nextEntries) => {
        if (active) setEntries(nextEntries)
      })
      .catch((caughtError: unknown) => {
        if (active) setError(handleApiError(caughtError))
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [handleApiError])

  // loadEntries 供上传、删除与重试等用户动作后的刷新复用。
  const loadEntries = useCallback(async (): Promise<void> => {
    try {
      setEntries(await easyfillApi.library.list())
      setError(null)
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setLoading(false)
    }
  }, [handleApiError])

  const availableTags = useMemo(() => collectLibraryTags(entries), [entries])
  const filteredEntries = useMemo(
    () => filterLibraryEntries(entries, { tag: selectedTag, keyword }),
    [entries, selectedTag, keyword]
  )
  const hasActiveFilters = selectedTag !== '' || keyword.trim() !== ''

  // 分页派生：以筛选结果总数计算总页数并钳制当前页码，再按左闭右开区间切片。
  // 页码越界（如删除当页最后一条）时这里兜底钳制到最后一个合法页，
  // 展示层永远拿到合法页码；内部状态的一致性由删除路径显式维护（见 confirmDelete）。
  const pagination = useMemo(
    () => paginate(filteredEntries.length, page, pageSize),
    [filteredEntries.length, page, pageSize]
  )
  const pagedEntries = useMemo(
    () => filteredEntries.slice(pagination.startIndex, pagination.endIndex),
    [filteredEntries, pagination.startIndex, pagination.endIndex]
  )

  // 上传无 Renderer 入参：文件选择由 Main 掌控，返回值如实体现在反馈面板中。
  async function uploadFiles(): Promise<void> {
    setUploading(true)
    setError(null)
    try {
      const result = await easyfillApi.library.addFiles()
      setUploadResult(result)
      await loadEntries()
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setUploading(false)
    }
  }

  function dismissUploadResult(): void {
    setUploadResult(null)
  }

  function requestDelete(entry: LibraryEntry): void {
    setPendingDelete(entry)
  }

  function cancelDelete(): void {
    setPendingDelete(null)
  }

  async function confirmDelete(): Promise<void> {
    if (!pendingDelete || deleting) return
    setDeleting(true)
    try {
      await easyfillApi.library.remove(pendingDelete.entryId)
      setPendingDelete(null)
      // 删除会使结果集缩短一位：先用 paginate 把内部页码钳制到删除后的
      // 最后一个合法页再刷新列表，保证内部状态不残留已消失的旧页码——
      // 否则删除缩页后再上传扩页，列表会带着旧页码突然跳回已离开的页面。
      // 展示层另有派生钳制兜底，两条路径结果一致。
      setPage(paginate(Math.max(0, filteredEntries.length - 1), page, pageSize).page)
      await loadEntries()
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setDeleting(false)
    }
  }

  // 标签筛选变化意味着结果集整体重排：无论旧页码是否仍合法，统一回到第 1 页，
  // 保证用户始终从新结果的第一页开始浏览。
  function changeSelectedTag(tag: string): void {
    setSelectedTag(tag)
    setPage(1)
  }

  // 搜索关键词逐字变化同理回第 1 页；这是产品冻结的接入语义，不保留旧页码。
  function changeKeyword(nextKeyword: string): void {
    setKeyword(nextKeyword)
    setPage(1)
  }

  // 每页条数变化后旧页码失去语义（第 2 页的"位置"随页大小改变），重置第 1 页。
  function changePageSize(nextPageSize: number): void {
    setPageSize(nextPageSize)
    setPage(1)
  }

  function resetFilters(): void {
    setSelectedTag('')
    setKeyword('')
    // 清除筛选是结果集变化的特例，同样回到第 1 页。
    setPage(1)
  }

  return {
    entries,
    filteredEntries,
    pagedEntries,
    page: pagination.page,
    pageSize,
    availableTags,
    selectedTag,
    keyword,
    hasActiveFilters,
    loading,
    error,
    uploading,
    uploadResult,
    pendingDelete,
    deleting,
    setSelectedTag: changeSelectedTag,
    setKeyword: changeKeyword,
    setPage,
    setPageSize: changePageSize,
    uploadFiles,
    dismissUploadResult,
    requestDelete,
    cancelDelete,
    confirmDelete,
    resetFilters,
    reload: loadEntries
  }
}
