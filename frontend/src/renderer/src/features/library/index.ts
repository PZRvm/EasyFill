import { useCallback, useEffect, useRef, useState } from 'react'
import type { LibraryConflict, LibraryEntry, LibraryQuery } from '@shared/contracts/library'
import { DEFAULT_PAGE_SIZE, type PageSize } from '@shared/contracts/pagination'
import type { EasyFillError } from '@shared/errors'
import { useSession } from '../../app/providers/session-context'
import { easyfillApi } from '../../services/easyfill-api'

// 资料库列表页的状态编排（步骤 8 服务端分页与筛选）：tag/keyword 筛选与 LIMIT/OFFSET
// 分页全部由 Main 执行，feature 层只持有 { selectedTag, keyword, page, pageSize } 页面
// 状态并在变化时重新请求；不再保留全量快照或本地过滤切片（双轨退役）。
//
// 标签池是唯一的全量衍生信息：每次数据变更（挂载、上传、删除）后额外发一次无筛选
// 第 1 页请求（pageSize 取契约最大值 20）汇总标签选项，避免筛选后下拉选项被当前
// 筛选结果吞掉；本地单用户规模下条目数通常在一页以内，超出时池随数据变更刷新。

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
  /** 当前页条目：服务端已按 tag/keyword 筛选并分页返回。 */
  entries: LibraryEntry[]
  /** 筛选后总数（服务端 total）：分页计数与空态判据。 */
  total: number
  /** 当前页码：1 起计；末页被删空时由编排层按 total 钳制回最后合法页。 */
  page: number
  /** 每页条数，默认 20；产品约定一页最多 20 条，选项闭集 [5, 10, 20]。 */
  pageSize: PageSize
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
  /** 直接翻页：目标页由分页组件给出，越界场景由响应侧钳制兜底。 */
  setPage: (page: number) => void
  /** 变更每页条数：旧页码失去语义，同步重置回第 1 页。 */
  setPageSize: (pageSize: number) => void
  uploadFiles: () => Promise<void>
  dismissUploadResult: () => void
  requestDelete: (entry: LibraryEntry) => void
  cancelDelete: () => void
  confirmDelete: () => Promise<void>
  resetFilters: () => void
  /** 数据变更后的统一重拉（错误面板重试等）：刷新当前页与标签池。 */
  reload: () => void
}

export function useLibraryPageState(): LibraryPageState {
  const { handleApiError } = useSession()
  // 服务端分页状态：entries 只是当前页切片，total 是筛选后总数（均来自 Main）。
  const [entries, setEntries] = useState<LibraryEntry[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<EasyFillError | null>(null)
  const [selectedTag, setSelectedTag] = useState('')
  const [keyword, setKeyword] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<PageSize>(DEFAULT_PAGE_SIZE)
  const [uploading, setUploading] = useState(false)
  const [uploadResult, setUploadResult] = useState<LibraryConflict | null>(null)
  const [pendingDelete, setPendingDelete] = useState<LibraryEntry | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [availableTags, setAvailableTags] = useState<string[]>([])
  // 数据变更（上传、删除、错误重试）后的重拉信号：自增一次即刷新当前页与标签池。
  const [reloadToken, setReloadToken] = useState(0)
  // 请求序号：逐字搜索等快速连续变化时丢弃过期响应，只应用最新一次请求的结果。
  const requestSeq = useRef(0)

  // 组装列表查询：tag 为空串不携带（契约的标签 Schema 拒绝空值，"全部标签"
  // 用省略字段表达）；keyword 去两侧空白后为空同样省略。
  const buildQuery = useCallback(
    (): LibraryQuery => ({
      ...(selectedTag !== '' ? { tag: selectedTag } : {}),
      ...(keyword.trim() !== '' ? { keyword: keyword.trim() } : {}),
      page,
      pageSize
    }),
    [keyword, page, pageSize, selectedTag]
  )

  /**
   * 列表拉取（内联在 effect 中，setState 只出现在异步回调里——React 编译器规则
   * 禁止在 effect 体内同步调用 setState）：筛选 / 页码 / 每页条数 / 重拉信号任一
   * 变化即重新请求当前页。首次加载由初始 loading=true 驱动骨架屏，后续翻页与筛选
   * 沿用旧数据直至新页返回，不做中途骨架屏闪烁。
   */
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
        // 末页越界钳制（删除当页最后一条等）：当前页被取空但筛选结果仍有数据时，
        // 按服务端 total 回退到最后一个合法页（触发一次重拉）；重拉期间回到
        // 加载态，避免空页误闪“没有符合筛选的资料”。
        const lastPage = Math.max(1, Math.ceil(result.total / pageSize))
        if (result.items.length === 0 && lastPage !== page) {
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

  // 标签池刷新（挂载与数据变更后）：无筛选第 1 页（每页取契约最大 20）汇总可选
  // 标签；失败静默保持上一次选项。
  useEffect(() => {
    let active = true
    void easyfillApi.library
      .list({ page: 1, pageSize: DEFAULT_PAGE_SIZE })
      .then((result) => {
        if (!active) return
        setAvailableTags(collectLibraryTags(result.items))
      })
      .catch(() => {
        // 标签池是辅助信息：拉取失败不弹错误面板。
      })
    return () => {
      active = false
    }
  }, [reloadToken])

  // 数据变更后的统一重拉：上传、删除与错误面板重试都走这里（当前页 + 标签池）。
  function refresh(): void {
    setReloadToken((token) => token + 1)
  }

  // 上传无 Renderer 入参：文件选择由 Main 掌控，返回值如实体现在反馈面板中；
  // 上传可能引入新标签，重拉信号同时刷新当前页与标签池。
  async function uploadFiles(): Promise<void> {
    setUploading(true)
    setError(null)
    try {
      const result = await easyfillApi.library.addFiles()
      setUploadResult(result)
      refresh()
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
      // 删除后经重拉信号刷新当前页：若当页被取空，列表 effect 会按服务端
      // total 钳制回最后一个合法页（末页删除回退），标签池同步刷新。
      refresh()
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

  // 搜索关键词逐字变化同理回第 1 页（保持既有即时筛选行为：本地 IPC 往返代价低，
  // 不引入防抖；快速输入由请求序号丢弃过期响应）。
  function changeKeyword(nextKeyword: string): void {
    setKeyword(nextKeyword)
    setPage(1)
  }

  // 每页条数变化后旧页码失去语义（第 2 页的"位置"随页大小改变），重置第 1 页。
  function changePageSize(nextPageSize: number): void {
    // 页大小选项来自 Pagination 的闭集下拉（5/10/20），与分页契约一致。
    setPageSize(nextPageSize as PageSize)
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
    total,
    page,
    pageSize,
    availableTags,
    selectedTag,
    keyword,
    hasActiveFilters: selectedTag !== '' || keyword.trim() !== '',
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
    reload: refresh
  }
}
