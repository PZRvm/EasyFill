// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskFile } from '@shared/contracts/task'
import { StyleProvider } from '../../app/providers/StyleProvider'

import { SourceFileRow } from './SourceFileRow'

// 以下夹具为虚构演示数据（对齐 TaskFile 契约形态），不指向任何真实文件。

/** 基线来源文件：来自资料库的副本（libraryOrigin 由 Main 组装态计算）。 */
function createLibrarySourceFile(overrides: Partial<TaskFile> = {}): TaskFile {
  return {
    id: 'task-file-source-1',
    taskId: 'task-demo',
    role: 'source',
    sourceId: 'source-1',
    libraryOrigin: { entryId: 'library-entry-1', entryName: '本科成绩单', deleted: false },
    fileName: '本科成绩单.pdf',
    extension: '.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 348_160,
    contentHash: 'sha256-demo-transcript',
    status: 'ready',
    estimatedInputUnits: 3_200,
    ...overrides
  }
}

function renderRow(file: TaskFile, onRemove?: (file: TaskFile) => void): void {
  render(
    <StyleProvider>
      <MemoryRouter initialEntries={['/tasks/new']}>
        <Routes>
          <Route path="/tasks/new" element={<SourceFileRow file={file} onRemove={onRemove} />} />
          {/* 声明式断言目标：回链徽标应经应用内导航进入条目详情页。 */}
          <Route path="/library/:entryId" element={<p>资料条目详情页</p>} />
        </Routes>
      </MemoryRouter>
    </StyleProvider>
  )
}

// ===== 资料库回链与删除韧性三态【阶段 4 步骤 10，PRD §5.15 / §13】=====
describe('SourceFileRow 资料库回链与删除韧性', () => {
  afterEach(() => cleanup())

  it('正常回链：展示"来自资料库"徽标与条目名，点击经应用内导航进入条目详情页', async () => {
    const user = userEvent.setup()
    renderRow(createLibrarySourceFile())

    // 徽标同时承担可访问名：来自资料库 + 条目名（显式 aria-label）。
    const badge = screen.getByRole('button', { name: '来自资料库 本科成绩单，查看条目详情' })
    expect(badge).toBeInTheDocument()
    expect(screen.getByText('本科成绩单.pdf')).toBeInTheDocument()
    // 大小走共享 formatBytes 进位规则（348160B → 向上取整 340KB）。
    expect(screen.getByText('340 KB')).toBeInTheDocument()
    expect(screen.getByText('准备完成')).toBeInTheDocument()

    await user.click(badge)
    // 应用内导航（路由内跳转，不新开窗口）：落地 /library/:entryId。
    expect(await screen.findByText('资料条目详情页')).toBeInTheDocument()
  })

  it('条目已删：提示条逐字对齐 §13 文案，不出现任何跳转元素', () => {
    renderRow(
      createLibrarySourceFile({
        libraryOrigin: { entryId: 'library-entry-1', entryName: '本科成绩单', deleted: true }
      })
    )

    expect(
      screen.getByText('该文件的原资料库条目已删除，任务中的副本不受影响。')
    ).toBeInTheDocument()
    // 已删态无跳转：不渲染回链徽标，也不提供其他链接语义元素。
    expect(screen.queryByRole('button', { name: /来自资料库/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    // 副本语义：文件行本身照常展示，状态与移除能力不受影响。
    expect(screen.getByText('本科成绩单.pdf')).toBeInTheDocument()
    expect(screen.getByText('准备完成')).toBeInTheDocument()
  })

  it('副本缺失：渲染 FILE_MISSING 错误态（错误信息 + 引导），页面不抛异常', () => {
    // toHaveThrown 守卫渲染过程：契约保证 failed 必带 error，异常路径必须被组件吸收。
    expect(() =>
      renderRow(
        createLibrarySourceFile({
          status: 'failed',
          error: {
            code: 'FILE_MISSING',
            message: '任务文件副本缺失，请移除后重新选择文件',
            retryable: false
          }
        })
      )
    ).not.toThrow()

    expect(screen.getByRole('alert')).toHaveTextContent('任务文件副本缺失，请移除后重新选择文件')
    expect(screen.getByText('请移除后重新选择文件。')).toBeInTheDocument()
    expect(screen.getByText('读取失败')).toBeInTheDocument()
    // 文件名与回链等身份信息保持可读，错误只降级为行级提示。
    expect(screen.getByText('本科成绩单.pdf')).toBeInTheDocument()
  })

  it('无 libraryOrigin 的系统来源不渲染回链徽标与提示条', () => {
    renderRow(
      createLibrarySourceFile({
        libraryOrigin: undefined,
        fileName: '系统材料.docx',
        contentHash: 'sha256-demo-system'
      })
    )

    expect(screen.getByText('系统材料.docx')).toBeInTheDocument()
    expect(screen.queryByText(/来自资料库/)).not.toBeInTheDocument()
    expect(screen.queryByText(/资料库条目已删除/)).not.toBeInTheDocument()
  })

  it('传入 onRemove 时渲染移除按钮并回调当前文件；结果页只读消费不渲染按钮', async () => {
    const user = userEvent.setup()
    const file = createLibrarySourceFile()
    const onRemove = vi.fn()
    const view = render(
      <StyleProvider>
        <MemoryRouter initialEntries={['/tasks/new']}>
          <Routes>
            <Route path="/tasks/new" element={<SourceFileRow file={file} onRemove={onRemove} />} />
            <Route path="/library/:entryId" element={<p>资料条目详情页</p>} />
          </Routes>
        </MemoryRouter>
      </StyleProvider>
    )

    await user.click(screen.getByRole('button', { name: '移除来源材料 本科成绩单.pdf' }))
    expect(onRemove).toHaveBeenCalledWith(file)

    // 只读消费（结果页）：不传 onRemove 则没有移除按钮，仅保留状态与回链信息。
    view.rerender(
      <StyleProvider>
        <MemoryRouter initialEntries={['/tasks/new']}>
          <Routes>
            <Route path="/tasks/new" element={<SourceFileRow file={file} />} />
            <Route path="/library/:entryId" element={<p>资料条目详情页</p>} />
          </Routes>
        </MemoryRouter>
      </StyleProvider>
    )
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /移除来源材料/ })).not.toBeInTheDocument()
    })
    // 回链徽标在只读形态下仍可用（任务详情回链是查看动作，不受编辑能力影响）。
    expect(
      screen.getByRole('button', { name: '来自资料库 本科成绩单，查看条目详情' })
    ).toBeInTheDocument()
  })
})
