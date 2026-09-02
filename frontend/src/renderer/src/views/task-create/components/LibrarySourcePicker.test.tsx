// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LibraryEntry, LibraryQuery } from '@shared/contracts/library'
import { DEFAULT_PAGE_SIZE } from '@shared/contracts/pagination'
import { StyleProvider } from '../../../app/providers/StyleProvider'

const apiMocks = vi.hoisted(() => ({
  library: {
    list: vi.fn()
  }
}))

vi.mock('../../../services/easyfill-api', () => ({ easyfillApi: apiMocks }))
// handleApiError 保持稳定引用，避免每次渲染生成新函数导致列表重复拉取。
vi.mock('../../../app/providers/session-context', () => {
  const handleApiError = (error: unknown): unknown => error
  return {
    useSession: () => ({ handleApiError })
  }
})

import { LibrarySourcePicker } from './LibrarySourcePicker'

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

// 7 条全量夹具：默认每页 20 条单页放下，切到每页 5 条后形成 2 页（首页 5 + 次页 2）。
const sevenEntries: LibraryEntry[] = [
  ...baseEntries,
  createEntry({
    entryId: 'library-entry-5',
    name: '奖学金申请书',
    fileName: '奖学金申请书.docx',
    extension: '.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    sizeBytes: 65_536,
    contentHash: 'sha256-demo-application'
  }),
  createEntry({
    entryId: 'library-entry-6',
    name: '获奖证书 1',
    fileName: '获奖证书-1.png',
    extension: '.png',
    mimeType: 'image/png',
    sizeBytes: 524_288,
    contentHash: 'sha256-demo-certificate-1'
  }),
  createEntry({
    entryId: 'library-entry-7',
    name: '学习计划书',
    fileName: '学习计划书.pdf',
    sizeBytes: 51_200,
    contentHash: 'sha256-demo-study-plan'
  })
]

/**
 * 模拟 Main 的服务端列表：tag 精确匹配 + keyword 名称包含（忽略大小写），
 * 再按 page/pageSize 取当前页。组件测试只验证“请求参数 → 渲染结果”，
 * 筛选语义本身的正确性由 Main 仓储与服务测试覆盖。
 */
function mockLibraryServer(getEntries: () => LibraryEntry[]): void {
  apiMocks.library.list.mockImplementation(async (query?: LibraryQuery) => {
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

function renderPicker(onClose = vi.fn(), onConfirm = vi.fn()): ReturnType<typeof render> {
  return render(
    <StyleProvider>
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route
            path="/"
            element={<LibrarySourcePicker onClose={onClose} onConfirm={onConfirm} />}
          />
          {/* 声明式断言目标：空库引导应把用户带到资料库列表页。 */}
          <Route path="/library" element={<p>资料库页</p>} />
        </Routes>
      </MemoryRouter>
    </StyleProvider>
  )
}

describe('任务创建页资料库来源选择器', () => {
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

  afterEach(() => cleanup())

  it('渲染条目卡片与筛选控件，当前页与标签池请求都携带分页默认参数', async () => {
    renderPicker()

    const dialog = await screen.findByRole('dialog', { name: '从资料库选择来源材料' })
    expect(
      within(dialog).getByText(
        '勾选资料条目加入本任务；系统会把副本复制进任务，资料库原件不受影响。'
      )
    ).toBeInTheDocument()

    // 卡片信息形态对齐资料库卡片：名称、文件名、标签、类型、大小（上传时间不按
    // 本机时区断言具体值，由 dateTime 属性证明携带了原始时间）。
    const transcriptCard = within(dialog)
      .getByRole('checkbox', { name: '选择 本科成绩单' })
      .closest('label') as HTMLLabelElement
    expect(within(transcriptCard).getByText('本科成绩单')).toBeInTheDocument()
    expect(within(transcriptCard).getByText('本科成绩单.pdf')).toBeInTheDocument()
    expect(within(transcriptCard).getByText('成绩')).toBeInTheDocument()
    expect(within(transcriptCard).getByText('个人信息')).toBeInTheDocument()
    expect(within(transcriptCard).getByText('PDF')).toBeInTheDocument()
    expect(within(transcriptCard).getByText('340 KB')).toBeInTheDocument()
    expect(transcriptCard.querySelector('time')?.getAttribute('dateTime')).toBe(
      '2026-08-17T00:00:00.000Z'
    )

    expect(within(dialog).getByRole('textbox', { name: '搜索资料名称' })).toBeInTheDocument()
    expect(within(dialog).getByRole('combobox', { name: '按标签筛选' })).toBeInTheDocument()
    expect(within(dialog).getByText('第 1 / 1 页 · 共 4 条')).toBeInTheDocument()
    expect(within(dialog).getByText('已选 0 / 20 份')).toBeInTheDocument()

    // 挂载时的当前页请求与标签池请求都显式携带分页默认参数。
    expect(apiMocks.library.list).toHaveBeenCalledWith({ page: 1, pageSize: 20 })
  })

  it('名称搜索与标签筛选按服务端过滤请求，且筛选变化重置回第 1 页', async () => {
    const user = userEvent.setup()
    // 12 条 / 每页 5 条：筛选前翻到第 2 页，筛选后应回到第 1 页。
    const bulkEntries: LibraryEntry[] = Array.from({ length: 12 }, (_, index) =>
      createEntry({
        entryId: `library-entry-bulk-${index + 1}`,
        name: `批量演示资料 ${index + 1}`,
        tags: index < 6 ? ['个人信息'] : [],
        fileName: `批量演示资料-${index + 1}.pdf`,
        contentHash: `sha256-demo-bulk-${index + 1}`
      })
    )
    mockLibraryServer(() => bulkEntries)
    renderPicker()

    await screen.findByRole('checkbox', { name: '选择 批量演示资料 1' })
    await user.selectOptions(screen.getByRole('combobox', { name: '每页显示条数' }), '5')
    await user.click(screen.getByRole('button', { name: '下一页' }))
    expect(screen.getByText('第 2 / 3 页 · 共 12 条')).toBeInTheDocument()

    await user.selectOptions(screen.getByRole('combobox', { name: '按标签筛选' }), '个人信息')
    expect(screen.getByText('第 1 / 2 页 · 共 6 条')).toBeInTheDocument()
    expect(apiMocks.library.list).toHaveBeenLastCalledWith({
      tag: '个人信息',
      page: 1,
      pageSize: 5
    })

    await user.type(screen.getByRole('textbox', { name: '搜索资料名称' }), '3')
    expect(screen.getByText('第 1 / 1 页 · 共 1 条')).toBeInTheDocument()
    // 关键词请求在标签筛选仍然生效时叠加携带 tag 字段。
    expect(apiMocks.library.list).toHaveBeenLastCalledWith({
      tag: '个人信息',
      keyword: '3',
      page: 1,
      pageSize: 5
    })
  })

  it('翻页请求携带目标页码，卡片随新页数据刷新', async () => {
    const user = userEvent.setup()
    mockLibraryServer(() => sevenEntries)
    renderPicker()

    await screen.findByRole('checkbox', { name: '选择 学习计划书' })
    await user.selectOptions(screen.getByRole('combobox', { name: '每页显示条数' }), '5')
    expect(apiMocks.library.list).toHaveBeenLastCalledWith({ page: 1, pageSize: 5 })

    await user.click(screen.getByRole('button', { name: '下一页' }))
    expect(screen.getByText('第 2 / 2 页 · 共 7 条')).toBeInTheDocument()
    expect(apiMocks.library.list).toHaveBeenLastCalledWith({ page: 2, pageSize: 5 })
    // 每页 5 条时第 2 页只剩第 6、7 条资料（获奖证书 1、学习计划书）。
    expect(screen.getByRole('checkbox', { name: '选择 获奖证书 1' })).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: '选择 本科成绩单' })).not.toBeInTheDocument()
  })

  it('多选跨页保持已选集合，确认时整体上送 entryId 列表', async () => {
    const user = userEvent.setup()
    const onConfirm = vi.fn()
    const onClose = vi.fn()
    mockLibraryServer(() => sevenEntries)
    renderPicker(onClose, onConfirm)

    await screen.findByRole('checkbox', { name: '选择 本科成绩单' })
    const confirmButton = screen.getByRole('button', { name: '确认添加 0 份' })
    expect(confirmButton).toBeDisabled()

    await user.click(screen.getByRole('checkbox', { name: '选择 本科成绩单' }))
    expect(screen.getByText('已选 1 / 20 份')).toBeInTheDocument()

    await user.selectOptions(screen.getByRole('combobox', { name: '每页显示条数' }), '5')
    await user.click(screen.getByRole('button', { name: '下一页' }))
    await user.click(screen.getByRole('checkbox', { name: '选择 获奖证书 1' }))
    expect(screen.getByText('已选 2 / 20 份')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '确认添加 2 份' })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: '确认添加 2 份' }))
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onConfirm).toHaveBeenCalledWith(['library-entry-1', 'library-entry-6'])
    expect(onClose).not.toHaveBeenCalled()
  })

  it('取消按钮只关闭选择器，不上送任何条目', async () => {
    const user = userEvent.setup()
    const onConfirm = vi.fn()
    const onClose = vi.fn()
    renderPicker(onClose, onConfirm)

    await screen.findByRole('checkbox', { name: '选择 本科成绩单' })
    await user.click(screen.getByRole('checkbox', { name: '选择 本科成绩单' }))
    await user.click(screen.getByRole('button', { name: '取消' }))

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('空库时展示引导文案并经应用内导航跳转资料库页', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    mockLibraryServer(() => [])
    renderPicker(onClose)

    expect(await screen.findByText('资料库还是空的')).toBeInTheDocument()
    expect(screen.getByText(/先到资料库上传常用材料，再回到这里选择加入任务/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '去资料库上传' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(await screen.findByText('资料库页')).toBeInTheDocument()
  })

  it('筛选无结果时提示清除筛选并恢复全量列表', async () => {
    const user = userEvent.setup()
    renderPicker()

    await screen.findByRole('checkbox', { name: '选择 本科成绩单' })
    await user.type(screen.getByRole('textbox', { name: '搜索资料名称' }), '不存在的资料')

    expect(await screen.findByText('没有符合筛选的资料')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '清除筛选' }))
    expect(await screen.findByRole('checkbox', { name: '选择 本科成绩单' })).toBeInTheDocument()
  })

  it('首次读取展示加载骨架，列表失败经错误面板重试后恢复', async () => {
    const user = userEvent.setup()
    apiMocks.library.list.mockReturnValueOnce(new Promise(() => {}))
    renderPicker()

    expect(screen.getByText('正在读取资料列表')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()

    // 重新挂载一个失败场景：当前页请求失败、标签池静默、重试后成功。
    cleanup()
    apiMocks.library.list.mockReset()
    const listError = {
      code: 'INTERNAL_ERROR',
      message: '资料列表读取失败',
      retryable: true
    }
    apiMocks.library.list.mockRejectedValueOnce(listError).mockImplementation(async () => ({
      items: baseEntries,
      total: baseEntries.length,
      page: 1,
      pageSize: DEFAULT_PAGE_SIZE
    }))
    renderPicker()

    expect(await screen.findByText('资料列表读取失败')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '重试' }))

    expect(await screen.findByRole('checkbox', { name: '选择 本科成绩单' })).toBeInTheDocument()
    await waitFor(() => {
      expect(apiMocks.library.list).toHaveBeenCalledTimes(3)
    })
  })
})
