// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TASK_PROMPT_MAX_LENGTH } from '@shared/contracts/task'
import { StyleProvider } from '../../../app/providers/StyleProvider'
import { PromptField } from './PromptField'

// PromptField 单测：受控输入、字符计数器（契约上限 4000）、必填标识、
// 错误文案（role=alert）与禁用态；校验口径（何时必填）由页面 hook 负责，不在本组件。

function renderField(overrides: Partial<Parameters<typeof PromptField>[0]> = {}): void {
  render(
    <StyleProvider>
      <PromptField value="" onChange={() => {}} {...overrides} />
    </StyleProvider>
  )
}

describe('PromptField 任务提示词输入', () => {
  afterEach(() => cleanup())

  it('渲染标签、PRD §13 空状态文案与 0/4000 计数器', () => {
    renderField()

    const textarea = screen.getByRole('textbox', { name: '任务提示词' })
    expect(textarea).toHaveAttribute(
      'placeholder',
      '告诉 AI 怎么处理这些文件：填写口径、评定标准或特殊要求。'
    )
    expect(screen.getByText(`0 / ${TASK_PROMPT_MAX_LENGTH}`)).toBeInTheDocument()
  })

  it('受控输入：onChange 回传原始值并刷新计数器', async () => {
    const user = userEvent.setup()
    const handleChange = vi.fn()
    // 受控组件需要父级真实回填状态，否则 React 会在每次按键后重置 DOM 值。
    function Harness(): React.JSX.Element {
      const [value, setValue] = useState('')
      return (
        <StyleProvider>
          <PromptField
            value={value}
            onChange={(next) => {
              setValue(next)
              handleChange(next)
            }}
          />
        </StyleProvider>
      )
    }
    render(<Harness />)

    const textarea = screen.getByRole('textbox', { name: '任务提示词' })
    // “按 2025 年评定标准填写”共 14 个字符（含两个空格），计数器按原始长度统计。
    await user.type(textarea, '按 2025 年评定标准填写')
    expect(textarea).toHaveValue('按 2025 年评定标准填写')
    expect(handleChange).toHaveBeenLastCalledWith('按 2025 年评定标准填写')
    expect(screen.getByText(`14 / ${TASK_PROMPT_MAX_LENGTH}`)).toBeInTheDocument()
  })

  it('maxLength 默认取契约上限，阻止超长输入', () => {
    renderField()

    expect(screen.getByRole('textbox', { name: '任务提示词' })).toHaveAttribute(
      'maxLength',
      String(TASK_PROMPT_MAX_LENGTH)
    )
  })

  it('生成任务必填：显示必填星号并携带 required 属性', () => {
    renderField({ required: true })

    expect(screen.getByText('*', { selector: '.prompt-field__required' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: '任务提示词' })).toHaveAttribute('required')
  })

  it('错误文案以 role=alert 展示并标记 aria-invalid 与错误边框', () => {
    renderField({ required: true, error: '生成任务必须填写任务提示词' })

    const textarea = screen.getByRole('textbox', { name: '任务提示词' })
    expect(screen.getByRole('alert')).toHaveTextContent('生成任务必须填写任务提示词')
    expect(textarea).toHaveAttribute('aria-invalid', 'true')
    expect(textarea).toHaveClass('prompt-field__textarea--error')
  })

  it('禁用态：输入框不可编辑', () => {
    renderField({ disabled: true })

    expect(screen.getByRole('textbox', { name: '任务提示词' })).toBeDisabled()
  })
})
