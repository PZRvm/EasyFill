// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import type { ReactElement } from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ThemeProvider } from 'styled-components'
import { describe, expect, it } from 'vitest'
import type { SourceReference } from '@shared/contracts/task'
import { createEasyFillError } from '@shared/errors'
import { easyFillTheme } from '../styles/theme'
import { Button } from './Button/Button'
import { ErrorPanel } from './ErrorPanel/ErrorPanel'
import { SourceReferenceList } from './SourceReferenceList/SourceReferenceList'
import { StatusBadge } from './StatusBadge/StatusBadge'
import { TextField } from './TextField/TextField'

// 测试统一包裹真实 Theme，避免组件测试绕过生产环境的主题类型和 Token。
function renderWithTheme(element: ReactElement): void {
  render(<ThemeProvider theme={easyFillTheme}>{element}</ThemeProvider>)
}

describe('基础组件', () => {
  it('Button 加载时展示动作文本并阻止重复点击', () => {
    renderWithTheme(
      <Button isLoading loadingLabel="正在导入">
        导入资料
      </Button>
    )
    const button = screen.getByRole('button', { name: '正在导入' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'true')
  })

  it('TextField 将标签、说明和错误正确关联到输入框', () => {
    renderWithTheme(
      <TextField label="任务名称" description="用于任务列表" error="请输入任务名称" required />
    )
    const input = screen.getByRole('textbox', { name: /任务名称/ })
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input.getAttribute('aria-describedby')).toContain('description')
    expect(screen.getByRole('alert')).toHaveTextContent('请输入任务名称')
  })

  it('StatusBadge 同时显示图标和中文状态', () => {
    renderWithTheme(<StatusBadge status="Conflict" />)
    expect(screen.getByText('存在冲突')).toBeInTheDocument()
    expect(document.querySelector('.status-badge__symbol svg')).toHaveClass('lucide-circle-alert')
  })

  it('ErrorPanel 仅在错误可重试时提供重试动作', async () => {
    const user = userEvent.setup()
    let retryCount = 0
    renderWithTheme(
      <ErrorPanel
        error={createEasyFillError('TIMEOUT', '请求超时', true)}
        onRetry={() => {
          retryCount += 1
        }}
      />
    )

    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(retryCount).toBe(1)
  })

  it('SourceReferenceList 同时展示文件名与结构化位置文案', () => {
    // 两条来源分别覆盖表格（sheet/range）与文档（section/paragraph）两种位置形态。
    const sources: SourceReference[] = [
      {
        sourceId: 'src-sheet-001',
        fileName: '资质文件.xlsx',
        location: { sheet: 'Sheet1', range: 'A1:B4' }
      },
      {
        sourceId: 'src-doc-001',
        fileName: '填报说明.docx',
        location: { section: '第二节', paragraph: 3 }
      }
    ]

    renderWithTheme(<SourceReferenceList sources={sources} />)

    expect(screen.getByText('资质文件.xlsx')).toBeInTheDocument()
    expect(screen.getByText('Sheet1!A1:B4')).toBeInTheDocument()
    expect(screen.getByText('填报说明.docx')).toBeInTheDocument()
    expect(screen.getByText('章节“第二节” · 段落 3')).toBeInTheDocument()
  })
})
