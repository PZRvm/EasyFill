// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import type { ReactElement } from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ThemeProvider } from 'styled-components'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { easyFillTheme } from '../../styles/theme'
import { Pagination, paginate } from './Pagination'

// 测试统一包裹真实 Theme，避免组件测试绕过生产环境的主题类型和 Token。
function renderWithTheme(element: ReactElement): void {
  render(<ThemeProvider theme={easyFillTheme}>{element}</ThemeProvider>)
}

// 静态断言辅助：多数用例不关心回调，统一传空实现保持用例聚焦禁用态与文案。
function renderPagination(page: number, pageSize: number, total: number): void {
  renderWithTheme(
    <Pagination
      page={page}
      pageSize={pageSize}
      total={total}
      onPageChange={vi.fn()}
      onPageSizeChange={vi.fn()}
    />
  )
}

// Vitest 未开启 globals，RTL 的自动清理不会生效，需要手动卸载避免用例间 DOM 叠加。
afterEach(cleanup)

describe('Pagination 分页栏', () => {
  it('整条分页栏由 nav 包裹并带有分页标签', () => {
    renderPagination(1, 5, 15)
    expect(screen.getByRole('navigation', { name: '分页' })).toBeInTheDocument()
  })

  it('首页时第一页与上一页按钮禁用，下一页与最后一页可用', () => {
    renderPagination(1, 5, 15)
    expect(screen.getByRole('button', { name: '第一页' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '上一页' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '下一页' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '最后一页' })).toBeEnabled()
  })

  it('中间页时四个翻页按钮全部可用', () => {
    renderPagination(2, 5, 15)
    for (const name of ['第一页', '上一页', '下一页', '最后一页']) {
      expect(screen.getByRole('button', { name })).toBeEnabled()
    }
  })

  it('末页时下一页与最后一页按钮禁用，第一页与上一页可用', () => {
    renderPagination(3, 5, 15)
    expect(screen.getByRole('button', { name: '第一页' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '上一页' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '下一页' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '最后一页' })).toBeDisabled()
  })

  it('单页数据时四个按钮全部禁用并显示第 1 / 1 页 · 共 5 条', () => {
    renderPagination(1, 5, 5)
    for (const name of ['第一页', '上一页', '下一页', '最后一页']) {
      expect(screen.getByRole('button', { name })).toBeDisabled()
    }
    expect(screen.getByText('第 1 / 1 页 · 共 5 条')).toBeInTheDocument()
  })

  it('空数据时四个按钮全部禁用并显示第 1 / 1 页 · 共 0 条', () => {
    renderPagination(1, 20, 0)
    for (const name of ['第一页', '上一页', '下一页', '最后一页']) {
      expect(screen.getByRole('button', { name })).toBeDisabled()
    }
    expect(screen.getByText('第 1 / 1 页 · 共 0 条')).toBeInTheDocument()
  })

  it('当前页信息文案带 aria-current="page"', () => {
    renderPagination(2, 5, 15)
    expect(screen.getByText('第 2 / 3 页 · 共 15 条')).toHaveAttribute('aria-current', 'page')
  })

  it('点击四个翻页按钮分别上报正确的目标页码', async () => {
    const user = userEvent.setup()
    const onPageChange = vi.fn()
    renderWithTheme(
      <Pagination
        page={2}
        pageSize={5}
        total={15}
        onPageChange={onPageChange}
        onPageSizeChange={vi.fn()}
      />
    )

    await user.click(screen.getByRole('button', { name: '第一页' }))
    await user.click(screen.getByRole('button', { name: '上一页' }))
    await user.click(screen.getByRole('button', { name: '下一页' }))
    await user.click(screen.getByRole('button', { name: '最后一页' }))

    expect(onPageChange).toHaveBeenNthCalledWith(1, 1)
    expect(onPageChange).toHaveBeenNthCalledWith(2, 1)
    expect(onPageChange).toHaveBeenNthCalledWith(3, 3)
    expect(onPageChange).toHaveBeenNthCalledWith(4, 3)
  })

  it('切换每页条数下拉时以数字触发 onPageSizeChange', async () => {
    const user = userEvent.setup()
    const onPageSizeChange = vi.fn()
    renderWithTheme(
      <Pagination
        page={1}
        pageSize={5}
        total={15}
        onPageChange={vi.fn()}
        onPageSizeChange={onPageSizeChange}
      />
    )

    await user.selectOptions(screen.getByRole('combobox', { name: '每页显示条数' }), '10')

    expect(onPageSizeChange).toHaveBeenCalledTimes(1)
    expect(onPageSizeChange).toHaveBeenCalledWith(10)
    expect(typeof onPageSizeChange.mock.calls[0][0]).toBe('number')
  })

  it('默认每页条数选项为 5 / 10 / 20，选项值为数字字符串', () => {
    renderPagination(1, 5, 15)
    const select = screen.getByRole('combobox', { name: '每页显示条数' }) as HTMLSelectElement
    expect(Array.from(select.options).map((option) => option.value)).toEqual(['5', '10', '20'])
  })
})

describe('paginate 切片纯函数', () => {
  it('常规输入返回页码、总页数与左闭右开区间', () => {
    expect(paginate(15, 2, 5)).toEqual({ page: 2, pageCount: 3, startIndex: 5, endIndex: 10 })
  })

  it('total 为 0 时页码钳制为 1 且切片区间为空', () => {
    expect(paginate(0, 1, 10)).toEqual({ page: 1, pageCount: 1, startIndex: 0, endIndex: 0 })
    expect(paginate(0, 7, 10).page).toBe(1)
  })

  it('page 为 0 或负数时钳制到第 1 页', () => {
    expect(paginate(15, 0, 5)).toEqual({ page: 1, pageCount: 3, startIndex: 0, endIndex: 5 })
    expect(paginate(15, -4, 5).page).toBe(1)
  })

  it('page 超过末页时钳制到最后一页', () => {
    expect(paginate(15, 99, 5)).toEqual({ page: 3, pageCount: 3, startIndex: 10, endIndex: 15 })
  })

  it('pageSize 大于总数时只有一页且区间覆盖全部数据', () => {
    expect(paginate(3, 1, 20)).toEqual({ page: 1, pageCount: 1, startIndex: 0, endIndex: 3 })
  })

  it('pageSize 小于等于 0 时防御性按每页 1 条处理', () => {
    expect(paginate(15, 2, 0)).toEqual({ page: 2, pageCount: 15, startIndex: 1, endIndex: 2 })
    expect(paginate(15, 2, -5).page).toBe(2)
    expect(paginate(15, 2, -5).pageCount).toBe(15)
  })

  it('删除数据后当前页越界时钳制到新的最后一页', () => {
    // 在第 3 页停留时删除 5 条（15 → 10），原页码 3 越界被钳制为第 2 页。
    expect(paginate(10, 3, 5)).toEqual({ page: 2, pageCount: 2, startIndex: 5, endIndex: 10 })
  })
})

// 对话框紧凑形态：隐藏每页条数下拉 + 无外框（修饰类由共享组件内置）。
describe('Pagination 紧凑形态', () => {
  it('pageSizeSelector=false 时不渲染每页条数下拉，翻页簇靠右修饰类生效', () => {
    renderWithTheme(
      <Pagination
        page={1}
        pageSize={20}
        total={60}
        pageSizeSelector={false}
        onPageChange={vi.fn()}
      />
    )
    expect(screen.queryByRole('combobox', { name: '每页显示条数' })).not.toBeInTheDocument()
    expect(screen.getByText('第 1 / 3 页 · 共 60 条')).toBeInTheDocument()
    const bar = document.querySelector('.pagination__bar')
    expect(bar?.className).toContain('pagination__bar--controls-only')
    expect(bar?.className).not.toContain('pagination__bar--borderless')
  })

  it('framed=false 时去掉外框修饰类，与下拉形态可独立组合', () => {
    renderWithTheme(
      <Pagination
        page={2}
        pageSize={5}
        total={15}
        framed={false}
        onPageChange={vi.fn()}
        onPageSizeChange={vi.fn()}
      />
    )
    expect(screen.getByRole('combobox', { name: '每页显示条数' })).toBeInTheDocument()
    const bar = document.querySelector('.pagination__bar')
    expect(bar?.className).toContain('pagination__bar--borderless')
    expect(bar?.className).not.toContain('pagination__bar--controls-only')
  })

  it('未提供 onPageSizeChange 时即使 pageSizeSelector 默认开也不渲染下拉', () => {
    renderWithTheme(<Pagination page={1} pageSize={20} total={40} onPageChange={vi.fn()} />)
    expect(screen.queryByRole('combobox', { name: '每页显示条数' })).not.toBeInTheDocument()
  })
})
