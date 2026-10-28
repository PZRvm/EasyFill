// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LibraryConflict, LibraryEntry, LibraryQuery } from '@shared/contracts/library'
import { DEFAULT_PAGE_SIZE, type PagedResult } from '@shared/contracts/pagination'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { StyleProvider } from '../../app/providers/StyleProvider'

const apiMocks = vi.hoisted(() => ({
  addFiles: vi.fn(),
  list: vi.fn(),
  get: vi.fn(),
  update: vi.fn(),
  remove: vi.fn()
}))

vi.mock('../../services/easyfill-api', () => ({
  easyfillApi: {
    library: apiMocks
  }
}))

// handleApiError 保持稳定引用，避免每次渲染生成新函数导致列表重复拉取。
vi.mock('../../app/providers/session-context', () => {
  const handleApiError = (error: unknown): unknown => error
  return {
    useSession: () => ({ handleApiError })
  }
})

import { LibraryView } from './index'

// 以下条目为虚构演示数据（对齐 Mock 服务夹具形态），不指向任何真实材料。
function createEntry(overrides: Partial<LibraryEntry> & { entryId: string }): LibraryEntry {
  return {
    name: '演示资料',
    tags: [],
    fileName: '演示资料.pdf',
    extension: '.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 1024,
    contentHash: 'sha256-demo',
    createdAt: '2026-08-17T00:00:00.000Z',
    updatedAt: '2026-08-17T00:00:00.000Z',
    ...overrides
  }
}

const baseEntries: LibraryEntry[] = [
  createEntry({
    entryId: 'library-entry-1',
    name: '本科成绩单',
    tags: ['成绩', '个人信息'],
    fileName: '本科成绩单.pdf',
    sizeBytes: 348_160,
    contentHash: 'sha256-demo-transcript'
  }),
  createEntry({
    entryId: 'library-entry-2',
    name: '个人简历',
    tags: ['个人信息', '实习'],
    fileName: '个人简历.docx',
    extension: '.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    sizeBytes: 84_120,
    contentHash: 'sha256-demo-resume'
  }),
  createEntry({
    entryId: 'library-entry-3',
    name: '家庭收入明细',
    tags: ['财务'],
    fileName: '家庭收入明细.xlsx',
    extension: '.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    sizeBytes: 23_040,
    contentHash: 'sha256-demo-income'
  }),
  createEntry({
    entryId: 'library-entry-4',
    name: '学生证扫描件',
    tags: ['证件', '个人信息'],
    fileName: '学生证.png',
    extension: '.png',
    mimeType: 'image/png',
    sizeBytes: 1_204_736,
    contentHash: 'sha256-demo-student-id'
  })
]

const applicationEntry = createEntry({
  entryId: 'library-entry-5',
  name: '奖学金申请书',
  fileName: '奖学金申请书.docx',
  extension: '.docx',
  mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  sizeBytes: 65_536,
  contentHash: 'sha256-demo-application'
})

const certificateEntry = createEntry({
  entryId: 'library-entry-6',
  name: '获奖证书 1',
  fileName: '获奖证书-1.png',
  extension: '.png',
  mimeType: 'image/png',
  sizeBytes: 524_288,
  contentHash: 'sha256-demo-certificate-1'
})

const studyPlanEntry = createEntry({
  entryId: 'library-entry-7',
  name: '学习计划书',
  fileName: '学习计划书.pdf',
  sizeBytes: 51_200,
  contentHash: 'sha256-demo-study-plan'
})

// 7 条全量夹具：默认每页 20 条单页放下，切到每页 5 条后形成 2 页（首页 5 + 次页 2）。
const sevenEntries: LibraryEntry[] = [
  ...baseEntries,
  applicationEntry,
  certificateEntry,
  studyPlanEntry
]

const uploadConflict: LibraryConflict = {
  added: [applicationEntry, certificateEntry],
  duplicates: [baseEntries[0]]
}

/**
 * 模拟 Main 的服务端列表：tag 精确匹配 + keyword 名称包含（忽略大小写），
 * 再按 page/pageSize 取当前页。页面测试只验证“请求参数 → 渲染结果”，
 * 筛选语义本身的正确性由 Main 仓储与服务测试覆盖。
 */
function mockLibraryServer(getEntries: () => LibraryEntry[]): void {
  apiMocks.list.mockImplementation(async (query?: LibraryQuery) => {
    const tag = query?.tag ?? ''
    const keyword = (query?.keyword ?? '').toLowerCase()
    const filtered = getEntries().filter((entry) => {
      const tagMatched = !tag || entry.tags.includes(tag)
      const nameMatched = !keyword || entry.name.toLowerCase().includes(keyword)
      return tagMatched && nameMatched
    })
    const page = query?.page ?? 1
    const pageSize = query?.pageSize ?? DEFAULT_PAGE_SIZE
    const items: LibraryEntry[] = []
    for (
      let index = (page - 1) * pageSize;
      index < page * pageSize && index < filtered.length;
      index += 1
    ) {
      items.push(filtered[index])
    }
    return { items, total: filtered.length, page, pageSize }
  })
}

function renderLibraryView(initialEntry = '/library'): void {
  render(
    <StyleProvider>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/library" element={<LibraryView />} />
          {/* 声明式断言目标：编辑入口应把用户带到条目编辑页。 */}
          <Route path="/library/:entryId" element={<p>条目编辑页</p>} />
        </Routes>
      </MemoryRouter>
    </StyleProvider>
  )
}

describe('阶段 1.5 资料库列表页', () => {
  beforeAll(() => {
    // jsdom 未实现原生 dialog API，与既有对话框用例一致地补齐最小桩。
    HTMLDialogElement.prototype.showModal = function showModal(): void {
      this.setAttribute('open', '')
    }
    HTMLDialogElement.prototype.close = function close(): void {
      this.removeAttribute('open')
    }
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mockLibraryServer(() => baseEntries)
  })

  afterEach(() => {
    cleanup()
  })

  it('默认渲染四份资料：名称、标签、类型与大小，并常驻任务边界说明', async () => {
    renderLibraryView()

    const rows = await screen.findAllByRole('article')
    expect(rows).toHaveLength(4)
    expect(screen.getByRole('heading', { name: '资料库' })).toBeInTheDocument()

    const transcriptRow = screen.getByRole('article', { name: '本科成绩单资料' })
    expect(within(transcriptRow).getByText('本科成绩单')).toBeInTheDocument()
    expect(within(transcriptRow).getByText('成绩')).toBeInTheDocument()
    expect(within(transcriptRow).getByText('个人信息')).toBeInTheDocument()
    expect(within(transcriptRow).getByText('PDF')).toBeInTheDocument()
    expect(within(transcriptRow).getByText('340 KB')).toBeInTheDocument()
    expect(within(transcriptRow).getByText('类型')).toBeInTheDocument()
    expect(within(transcriptRow).getByText('大小')).toBeInTheDocument()
    expect(within(transcriptRow).getByText('上传')).toBeInTheDocument()

    // 页面底部固定说明（PRD 3.2 修订）：副本默认只保存在本地，
    // 仅当用户创建任务时主动选择才成为该任务的来源材料。
    expect(
      screen.getByText(
        '资料库在本地保存文件副本与备注；仅当你创建任务时主动选择，副本才会作为该任务的来源材料。'
      )
    ).toBeInTheDocument()
    // 上传入口如实标注副本边界。
    expect(screen.getByText('本地保存副本 · 不解析材料内容')).toBeInTheDocument()
  })

  it('首次读取期间展示加载态骨架屏', () => {
    apiMocks.list.mockReturnValue(new Promise<PagedResult<LibraryEntry>>(() => {}))
    renderLibraryView()

    expect(screen.getByText('正在读取资料列表')).toBeInTheDocument()
    expect(screen.queryByRole('article')).not.toBeInTheDocument()
  })

  it('初始请求携带分页契约默认参数（第 1 页、每页 20 条）', async () => {
    renderLibraryView()
    await screen.findAllByRole('article')

    // 当前页请求与标签池请求都显式携带分页参数（服务端分页无双轨）。
    expect(apiMocks.list).toHaveBeenCalledWith({ page: 1, pageSize: 20 })
  })

  it('标签筛选请求携带 tag 参数并只保留携带所选标签的条目', async () => {
    const user = userEvent.setup()
    renderLibraryView()

    await screen.findAllByRole('article')

    const tagSelect = screen.getByRole('combobox', { name: '按标签筛选' })
    await user.selectOptions(tagSelect, '财务')

    expect(screen.getAllByRole('article')).toHaveLength(1)
    expect(screen.getByRole('article', { name: '家庭收入明细资料' })).toBeInTheDocument()
    expect(screen.queryByRole('article', { name: '本科成绩单资料' })).not.toBeInTheDocument()
    // 筛选变化后的请求：tag + 重置后的第 1 页。
    expect(apiMocks.list).toHaveBeenLastCalledWith({ tag: '财务', page: 1, pageSize: 20 })
    // 工具栏计数只展示服务端筛选总数。
    expect(screen.getByText('当前 1 份')).toBeInTheDocument()
  })

  it('名称搜索按包含匹配即时请求服务端过滤', async () => {
    const user = userEvent.setup()
    renderLibraryView()

    await screen.findAllByRole('article')

    await user.type(screen.getByRole('textbox', { name: '搜索资料名称' }), '简历')

    expect(screen.getAllByRole('article')).toHaveLength(1)
    expect(screen.getByRole('article', { name: '个人简历资料' })).toBeInTheDocument()
    expect(screen.queryByRole('article', { name: '本科成绩单资料' })).not.toBeInTheDocument()
    // 逐字输入的最后一次请求携带完整关键词与第 1 页。
    expect(apiMocks.list).toHaveBeenLastCalledWith({ keyword: '简历', page: 1, pageSize: 20 })
  })

  it('上传反馈区分新增与重复：新增 2 份、重复 1 份并刷新列表', async () => {
    const user = userEvent.setup()
    // 可变服务端数据：上传动作本身把新条目写入服务端（与真实 Main 行为一致）。
    let serverEntries: LibraryEntry[] = [...baseEntries]
    mockLibraryServer(() => serverEntries)
    apiMocks.addFiles.mockImplementation(async () => {
      serverEntries = [certificateEntry, applicationEntry, ...baseEntries]
      return uploadConflict
    })
    renderLibraryView()

    await screen.findAllByRole('article')
    await user.click(screen.getByRole('button', { name: '上传资料' }))

    expect(await screen.findByText(/上传完成：新增 2 份资料/)).toBeInTheDocument()
    expect(screen.getByText(/内容重复，已跳过：本科成绩单/)).toBeInTheDocument()
    expect(screen.getByText(/本地已有相同内容，未重复保存/)).toBeInTheDocument()
    expect(screen.getByText('已保存文件副本与元数据，未读取文件内容。')).toBeInTheDocument()
    expect(apiMocks.addFiles).toHaveBeenCalledTimes(1)
    // 挂载（当前页 + 标签池）与上传后刷新（当前页 + 标签池）各两次列表请求。
    expect(apiMocks.list).toHaveBeenCalledTimes(4)

    // 上传后新条目进入列表。
    expect(await screen.findByRole('article', { name: '获奖证书 1资料' })).toBeInTheDocument()

    // 反馈面板可手动关闭。
    await user.click(screen.getByRole('button', { name: '关闭上传反馈' }))
    expect(screen.queryByText(/上传完成：新增 2 份资料/)).not.toBeInTheDocument()
  })

  it('删除需先确认：取消不调用移除，确认后调用 remove 并刷新列表', async () => {
    const user = userEvent.setup()
    // 删除动作本身从服务端数据移除条目（与真实 Main 行为一致），刷新即反映结果。
    let serverEntries: LibraryEntry[] = [...baseEntries]
    mockLibraryServer(() => serverEntries)
    apiMocks.remove.mockImplementation(async (entryId: string) => {
      serverEntries = serverEntries.filter((entry) => entry.entryId !== entryId)
    })
    renderLibraryView()

    const transcriptRow = await screen.findByRole('article', { name: '本科成绩单资料' })
    await user.click(within(transcriptRow).getByRole('button', { name: '删除' }))

    const dialog = screen.getByRole('dialog', { name: '删除资料' })
    expect(
      within(dialog).getByText('删除后本地副本将一并清理，且不影响任何任务文件。')
    ).toBeInTheDocument()
    expect(within(dialog).getByText(/将删除「本科成绩单」/)).toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(apiMocks.remove).not.toHaveBeenCalled()

    // 重新发起删除并确认：移除后列表刷新，条目消失。
    await user.click(within(transcriptRow).getByRole('button', { name: '删除' }))
    const confirmDialog = screen.getByRole('dialog', { name: '删除资料' })
    await user.click(within(confirmDialog).getByRole('button', { name: '确认删除' }))

    await waitFor(() => {
      expect(apiMocks.remove).toHaveBeenCalledWith('library-entry-1')
    })
    await waitFor(() => {
      expect(screen.queryByRole('article', { name: '本科成绩单资料' })).not.toBeInTheDocument()
    })
    expect(screen.getAllByRole('article')).toHaveLength(3)
  })

  it('筛选无结果时展示空态并支持一键清除筛选', async () => {
    const user = userEvent.setup()
    renderLibraryView()

    await screen.findAllByRole('article')

    await user.type(screen.getByRole('textbox', { name: '搜索资料名称' }), '不存在的资料')

    expect(await screen.findByText('没有符合筛选的资料')).toBeInTheDocument()
    expect(screen.queryByRole('article')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '清除筛选' }))
    expect(await screen.findAllByRole('article')).toHaveLength(4)
    expect(screen.getByText('当前 4 份')).toBeInTheDocument()
  })

  it('资料库为空时引导上传', async () => {
    const user = userEvent.setup()
    mockLibraryServer(() => [])
    apiMocks.addFiles.mockResolvedValue({ added: [], duplicates: [] })
    renderLibraryView()

    expect(await screen.findByText('资料库还是空的')).toBeInTheDocument()
    expect(screen.getByText(/用于任务时，所选材料会上传至服务器处理/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '上传第一份资料' }))
    expect(apiMocks.addFiles).toHaveBeenCalledTimes(1)
  })

  it('页面不提供任何通向任务分析的入口', async () => {
    renderLibraryView()

    await screen.findAllByRole('article')

    // 用拼接方式构造禁用文案，保证本测试文件自身不包含这些字面量，
    // 避免负向断言自身成为全仓文案清点（rg）的误报源。
    const forbiddenActionLabel = `加入${'任务'}`
    const forbiddenAnalyzeLabel = `开始${'分析'}`
    expect(
      screen.queryByText(new RegExp(`${forbiddenAnalyzeLabel}|${forbiddenActionLabel}`))
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /分析|任务/ })).not.toBeInTheDocument()
  })

  it('卡片编辑入口跳转到条目编辑页', async () => {
    const user = userEvent.setup()
    renderLibraryView()

    const transcriptRow = await screen.findByRole('article', { name: '本科成绩单资料' })
    await user.click(within(transcriptRow).getByRole('button', { name: '编辑' }))
    expect(await screen.findByText('条目编辑页')).toBeInTheDocument()
  })
})

describe('资料库列表服务端分页', () => {
  beforeAll(() => {
    // jsdom 未实现原生 dialog API，与既有删除用例一致地补齐最小桩。
    HTMLDialogElement.prototype.showModal = function showModal(): void {
      this.setAttribute('open', '')
    }
    HTMLDialogElement.prototype.close = function close(): void {
      this.removeAttribute('open')
    }
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mockLibraryServer(() => sevenEntries)
  })

  afterEach(() => {
    cleanup()
  })

  it('每页条数切到 5 后显示 2 页，首页仅展示 5 张卡片', async () => {
    const user = userEvent.setup()
    renderLibraryView()

    await screen.findAllByRole('article')
    // 默认每页 20 条：7 条资料单页放下。
    expect(screen.getByText('第 1 / 1 页 · 共 7 条')).toBeInTheDocument()

    await user.selectOptions(screen.getByRole('combobox', { name: '每页显示条数' }), '5')

    expect(screen.getByText('第 1 / 2 页 · 共 7 条')).toBeInTheDocument()
    expect(screen.getAllByRole('article')).toHaveLength(5)
    // 首页翻页入口状态与页码一致：向前禁用、向后可用。
    expect(screen.getByRole('button', { name: '第一页' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '上一页' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '下一页' })).toBeEnabled()
    // 每页条数变化后的请求携带新分页参数并重置第 1 页。
    expect(apiMocks.list).toHaveBeenCalledWith({ page: 1, pageSize: 5 })
  })

  it('翻到第 2 页后修改标签筛选回到第 1 页', async () => {
    const user = userEvent.setup()
    // 构造 7 条虚构条目，其中 6 条携带同一标签：筛选后仍有 2 页，第 2 页依旧合法，
    // 以此区分"筛选变化显式重置回第 1 页"与"页码越界被动钳制回第 1 页"。
    const tagEntries: LibraryEntry[] = Array.from({ length: 7 }, (_, index) =>
      createEntry({
        entryId: `library-entry-tag-${index + 1}`,
        name: `标签演示资料 ${index + 1}`,
        tags: index === 0 ? [] : ['个人信息'],
        fileName: `标签演示资料-${index + 1}.pdf`,
        contentHash: `sha256-demo-tag-${index + 1}`
      })
    )
    mockLibraryServer(() => tagEntries)
    renderLibraryView()

    await screen.findAllByRole('article')
    await user.selectOptions(screen.getByRole('combobox', { name: '每页显示条数' }), '5')
    await user.click(screen.getByRole('button', { name: '下一页' }))
    expect(screen.getByText('第 2 / 2 页 · 共 7 条')).toBeInTheDocument()

    await user.selectOptions(screen.getByRole('combobox', { name: '按标签筛选' }), '个人信息')

    // 筛选后 6 条仍分 2 页，本可停留在第 2 页；重置语义应把页码带回第 1 页。
    expect(screen.getByText('第 1 / 2 页 · 共 6 条')).toBeInTheDocument()
    expect(screen.getAllByRole('article')).toHaveLength(5)
    // 筛选变化后的请求：tag + 重置后的第 1 页 + 当前每页条数。
    expect(apiMocks.list).toHaveBeenLastCalledWith({ tag: '个人信息', page: 1, pageSize: 5 })
  })

  it('删除当页唯一条目后按服务端 total 钳制回合法页', async () => {
    const user = userEvent.setup()
    // 6 条 / 每页 5 条：第 2 页仅剩"获奖证书 1"，删除后 5 条收缩为 1 页。
    // 删除动作本身从服务端数据移除条目，刷新第 2 页得到空页后按 total 钳制。
    let serverEntries: LibraryEntry[] = [...baseEntries, applicationEntry, certificateEntry]
    mockLibraryServer(() => serverEntries)
    apiMocks.remove.mockImplementation(async (entryId: string) => {
      serverEntries = serverEntries.filter((entry) => entry.entryId !== entryId)
    })
    renderLibraryView()

    await screen.findAllByRole('article')
    await user.selectOptions(screen.getByRole('combobox', { name: '每页显示条数' }), '5')
    await user.click(screen.getByRole('button', { name: '下一页' }))

    expect(screen.getByText('第 2 / 2 页 · 共 6 条')).toBeInTheDocument()
    expect(screen.getAllByRole('article')).toHaveLength(1)
    const certificateRow = screen.getByRole('article', { name: '获奖证书 1资料' })

    await user.click(within(certificateRow).getByRole('button', { name: '删除' }))
    const dialog = screen.getByRole('dialog', { name: '删除资料' })
    await user.click(within(dialog).getByRole('button', { name: '确认删除' }))

    await waitFor(() => {
      expect(apiMocks.remove).toHaveBeenCalledWith('library-entry-6')
    })
    // 钳制回退会经历“空页 + 加载态”中转：先等待最终页的 5 张卡片渲染完成，
    // 再断言页码信息（分页栏在中转态就可能显示回退后的页码，先断言文本会误判中转态）。
    expect(await screen.findAllByRole('article')).toHaveLength(5)
    expect(screen.getByText('第 1 / 1 页 · 共 5 条')).toBeInTheDocument()
  })

  it('切换每页条数后重置回第 1 页', async () => {
    const user = userEvent.setup()
    // 构造 12 条虚构条目：每页 5 条停在第 2 页时切到每页 10 条仍有 2 页，
    // 第 2 页依旧合法，以此区分"切换 pageSize 显式重置"与"越界被动钳制"。
    const bulkEntries: LibraryEntry[] = Array.from({ length: 12 }, (_, index) =>
      createEntry({
        entryId: `library-entry-bulk-${index + 1}`,
        name: `批量演示资料 ${index + 1}`,
        fileName: `批量演示资料-${index + 1}.pdf`,
        contentHash: `sha256-demo-bulk-${index + 1}`
      })
    )
    mockLibraryServer(() => bulkEntries)
    renderLibraryView()

    await screen.findAllByRole('article')
    await user.selectOptions(screen.getByRole('combobox', { name: '每页显示条数' }), '5')
    await user.click(screen.getByRole('button', { name: '下一页' }))
    expect(screen.getByText('第 2 / 3 页 · 共 12 条')).toBeInTheDocument()

    await user.selectOptions(screen.getByRole('combobox', { name: '每页显示条数' }), '10')

    // 每页 10 条时 12 条仍是 2 页；重置语义应回到第 1 页并展示前 10 条。
    expect(screen.getByText('第 1 / 2 页 · 共 12 条')).toBeInTheDocument()
    expect(screen.getAllByRole('article')).toHaveLength(10)
  })

  it('筛选无结果时不渲染分页栏，只保留空态', async () => {
    const user = userEvent.setup()
    // 库非空但关键词筛掉全部条目：分页栏应隐藏，避免“第 1 / 1 页 · 共 0 条”与空态叠加。
    renderLibraryView()
    await screen.findByRole('article', { name: '本科成绩单资料' })
    await user.type(screen.getByLabelText('搜索资料名称'), '不存在的关键词')
    await expect(screen.findByText('没有符合筛选的资料')).resolves.toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: '分页' })).not.toBeInTheDocument()
  })
})
