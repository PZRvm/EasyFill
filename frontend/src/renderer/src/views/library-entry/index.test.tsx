// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LibraryEntry } from '@shared/contracts/library'
import { StyleProvider } from '../../app/providers/StyleProvider'

const apiMocks = vi.hoisted(() => ({
  handleApiError: vi.fn((error: unknown) => error),
  library: {
    get: vi.fn(),
    update: vi.fn(),
    remove: vi.fn()
  }
}))

// 页面测试只替换类型化 Renderer Service，不接触文件系统或任意 IPC Channel。
vi.mock('../../services/easyfill-api', () => ({ easyfillApi: apiMocks }))
vi.mock('../../app/providers/session-context', () => ({
  useSession: () => ({ handleApiError: apiMocks.handleApiError })
}))

import { LibraryEntryView } from './index'

// 夹具对齐 Main Mock 的 library-entry-1（固定 ID 供单测与 E2E 复用），仅时间戳独立设置。
const libraryEntry: LibraryEntry = {
  entryId: 'library-entry-1',
  name: '本科成绩单',
  description: '大三学年中文成绩单扫描件',
  tags: ['成绩', '个人信息'],
  fileName: '本科成绩单.pdf',
  extension: '.pdf',
  mimeType: 'application/pdf',
  sizeBytes: 348_160,
  contentHash: 'sha256-library-transcript-v1',
  createdAt: '2026-08-17T00:00:00.000Z',
  updatedAt: '2026-08-17T00:00:00.000Z'
}

function renderEntryView(entryId = 'library-entry-1'): void {
  render(
    <StyleProvider>
      <MemoryRouter initialEntries={[`/library/${entryId}`]}>
        <Routes>
          <Route path="/library/:entryId" element={<LibraryEntryView />} />
          <Route path="/library" element={<p>资料库列表</p>} />
        </Routes>
      </MemoryRouter>
    </StyleProvider>
  )
}

describe('资料条目编辑页', () => {
  beforeAll(() => {
    // jsdom 未实现原生 dialog 的模态 API，测试用 open 属性模拟打开与关闭。
    HTMLDialogElement.prototype.showModal = function showModal(): void {
      this.setAttribute('open', '')
    }
    HTMLDialogElement.prototype.close = function close(): void {
      this.removeAttribute('open')
    }
  })

  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.library.get.mockResolvedValue(libraryEntry)
    apiMocks.library.update.mockResolvedValue(libraryEntry)
  })

  afterEach(() => cleanup())

  it('加载渲染名称、描述、标签与只读文件信息，且无任何任务分析入口', async () => {
    renderEntryView()

    expect(await screen.findByRole('button', { name: '保存修改' })).toBeInTheDocument()
    expect(screen.getByLabelText(/名称/)).toHaveValue('本科成绩单')
    expect(screen.getByLabelText('描述')).toHaveValue('大三学年中文成绩单扫描件')
    expect(screen.getByRole('button', { name: '移除标签 成绩' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '移除标签 个人信息' })).toBeInTheDocument()
    // 只读信息区展示系统记录并明确标注不可修改。
    expect(screen.getByText('本科成绩单.pdf')).toBeInTheDocument()
    expect(screen.getByText('.pdf · application/pdf')).toBeInTheDocument()
    expect(screen.getByText('340 KB')).toBeInTheDocument()
    expect(screen.getByText('sha256-library-transcript-v1')).toBeInTheDocument()
    expect(screen.getByText('上传时间')).toBeInTheDocument()
    expect(screen.getByText('系统记录，不可修改。')).toBeInTheDocument()
    // 数据边界说明常驻页面（PRD 3.2 修订：仅显式选择才成为任务来源材料），
    // 且页面无分析/任务入口。
    expect(
      screen.getByText(
        '资料库在本地保存文件副本与备注；仅当你创建任务时主动选择，副本才会作为该任务的来源材料。'
      )
    ).toBeInTheDocument()
    // 用拼接方式构造禁用文案，保证本测试文件自身不包含这些字面量，
    // 避免负向断言自身成为全仓文案清点（rg）的误报源。
    const forbiddenPattern = `开始${'分析'}|加入${'任务'}`
    expect(screen.queryByText(new RegExp(forbiddenPattern))).not.toBeInTheDocument()
    expect(apiMocks.library.update).not.toHaveBeenCalled()
  })

  it('编辑名称并新增标签后保存，调用 library.update 并展示成功反馈与更新数据', async () => {
    const user = userEvent.setup()
    apiMocks.library.update.mockResolvedValue({
      ...libraryEntry,
      name: '本科成绩单（最新）',
      tags: ['成绩', '个人信息', '奖学金'],
      updatedAt: '2026-08-18T00:00:00.000Z'
    })
    renderEntryView()

    const nameInput = await screen.findByLabelText(/名称/)
    await user.clear(nameInput)
    await user.type(nameInput, '本科成绩单（最新）')
    await user.type(screen.getByLabelText('标签'), '奖学金')
    await user.click(screen.getByRole('button', { name: '添加' }))
    expect(screen.getByRole('button', { name: '移除标签 奖学金' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '保存修改' }))

    await waitFor(() => {
      expect(apiMocks.library.update).toHaveBeenCalledWith({
        entryId: 'library-entry-1',
        name: '本科成绩单（最新）',
        description: '大三学年中文成绩单扫描件',
        tags: ['成绩', '个人信息', '奖学金']
      })
    })
    expect(await screen.findByText('修改已保存')).toBeInTheDocument()
    // 表单以服务返回的权威数据回填，页面展示更新后的名称与标签。
    expect(screen.getByLabelText(/名称/)).toHaveValue('本科成绩单（最新）')
    expect(screen.getByRole('button', { name: '移除标签 奖学金' })).toBeInTheDocument()
  })

  it('移除标签后保存全量替换标签集合', async () => {
    const user = userEvent.setup()
    apiMocks.library.update.mockResolvedValue({
      ...libraryEntry,
      tags: ['成绩']
    })
    renderEntryView()

    await screen.findByRole('button', { name: '保存修改' })
    await user.click(screen.getByRole('button', { name: '移除标签 个人信息' }))
    await user.click(screen.getByRole('button', { name: '保存修改' }))

    await waitFor(() => {
      expect(apiMocks.library.update).toHaveBeenCalledWith({
        entryId: 'library-entry-1',
        name: '本科成绩单',
        description: '大三学年中文成绩单扫描件',
        tags: ['成绩']
      })
    })
  })

  it('含空格或超长的标签只显示行内错误，不进入标签集合也不触发保存', async () => {
    const user = userEvent.setup()
    renderEntryView()

    await screen.findByRole('button', { name: '保存修改' })
    const tagInput = screen.getByLabelText('标签')

    // 含空格：回车提交被行内拦截。
    await user.type(tagInput, '奖 学金')
    await user.type(tagInput, '{Enter}')
    expect(await screen.findByText('标签不能包含空格或控制字符')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '移除标签 奖 学金' })).not.toBeInTheDocument()

    // 超长（超过 24 字符）：点击“添加”同样被行内拦截。
    await user.clear(tagInput)
    await user.type(tagInput, 'a'.repeat(25))
    await user.click(screen.getByRole('button', { name: '添加' }))
    expect(await screen.findByText('标签最长 24 个字符')).toBeInTheDocument()

    // 重复标签也被拒绝，标签集合保持不变。
    await user.clear(tagInput)
    await user.type(tagInput, '成绩')
    await user.click(screen.getByRole('button', { name: '添加' }))
    expect(await screen.findByText('标签已存在')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /移除标签/ })).toHaveLength(2)
    expect(apiMocks.library.update).not.toHaveBeenCalled()
  })

  it('名称为空时保存被行内拦截且不调用 update', async () => {
    const user = userEvent.setup()
    renderEntryView()

    const nameInput = await screen.findByLabelText(/名称/)
    await user.clear(nameInput)
    await user.click(screen.getByRole('button', { name: '保存修改' }))

    expect(await screen.findByText('名称不能为空')).toBeInTheDocument()
    expect(apiMocks.library.update).not.toHaveBeenCalled()
  })

  it('保存被 IPC 边界拒绝（LIBRARY_TAG_INVALID）时展示统一错误面板', async () => {
    const user = userEvent.setup()
    apiMocks.library.update.mockRejectedValueOnce({
      code: 'LIBRARY_TAG_INVALID',
      message: '标签“成绩”不合法：不能为空、含空格或超过 24 个字符',
      retryable: false
    })
    renderEntryView()

    await screen.findByRole('button', { name: '保存修改' })
    await user.click(screen.getByRole('button', { name: '保存修改' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('LIBRARY_TAG_INVALID')
    expect(alert).toHaveTextContent('标签“成绩”不合法')
    expect(screen.queryByText('修改已保存')).not.toBeInTheDocument()
  })

  it('条目不存在（含旧 fileId 访问）渲染“条目不存在”且不抛错，可返回列表', async () => {
    const user = userEvent.setup()
    apiMocks.library.get.mockRejectedValue({
      code: 'LIBRARY_ENTRY_NOT_FOUND',
      message: '未找到指定资料条目',
      retryable: false
    })
    renderEntryView('legacy-file')

    expect(await screen.findByText('条目不存在')).toBeInTheDocument()
    expect(screen.getByText('未找到指定资料条目')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '保存修改' })).not.toBeInTheDocument()
    expect(apiMocks.library.update).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: '返回资料库列表' }))
    expect(await screen.findByText('资料库列表')).toBeInTheDocument()
  })

  it('只读文件信息不提供任何输入控件', async () => {
    renderEntryView()

    await screen.findByRole('button', { name: '保存修改' })
    // 页面仅 名称、标签 两个输入框与 描述 一个文本域。
    expect(screen.getAllByRole('textbox')).toHaveLength(3)
    // 文件名、类型、大小、Hash 均为纯文本，不存在可编辑控件。
    expect(
      screen.queryByRole('textbox', { name: /文件名|文件类型|内容校验值/ })
    ).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue('本科成绩单.pdf')).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue('sha256-library-transcript-v1')).not.toBeInTheDocument()
  })

  it('删除条目需二次确认，确认后调用 library.remove 并返回列表', async () => {
    const user = userEvent.setup()
    renderEntryView()

    await screen.findByRole('button', { name: '保存修改' })
    await user.click(screen.getByRole('button', { name: '删除此条目' }))

    expect(screen.getByText('删除资料条目')).toBeInTheDocument()
    expect(screen.getByText(/确定要删除/)).toBeInTheDocument()
    expect(apiMocks.library.remove).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: '确认删除' }))
    await waitFor(() => {
      expect(apiMocks.library.remove).toHaveBeenCalledWith('library-entry-1')
    })
    expect(await screen.findByText('资料库列表')).toBeInTheDocument()
  })
})
