// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FillReport } from '@shared/contracts/task'
import { StyleProvider } from '../../../app/providers/StyleProvider'
import { ValidationIssues } from './ValidationIssues'

// ValidationIssues 单测【阶段 8 步骤 5】：五类类型徽标 + severity 视觉区分 +
// 关联字段定位回调；空态文案保持诚实（检不出问题如实说"未发现…"）。

const fields: FillReport['fields'] = [
  {
    fieldId: 'field-phone',
    label: '联系电话',
    required: true,
    status: 'Confirmed',
    candidates: [{ value: '123', sources: [] }],
    finalValue: '123',
    userModified: false,
    requiresReview: false
  },
  {
    fieldId: 'field-name',
    label: '申请人姓名',
    required: true,
    status: 'Confirmed',
    candidates: [{ value: '张明远', sources: [] }],
    finalValue: '张明远',
    userModified: false,
    requiresReview: false
  }
]

describe('ValidationIssues（五类校验问题面板）', () => {
  afterEach(() => cleanup())

  it('五类问题均渲染类型徽标、severity 徽标与错误/警告计数', () => {
    render(
      <StyleProvider>
        <ValidationIssues
          issues={[
            { fieldId: 'field-name', type: 'required', severity: 'error', message: '必填字段为空' },
            {
              fieldId: 'field-phone',
              type: 'format',
              severity: 'error',
              message: '电话格式不合法'
            },
            { fieldId: 'field-name', type: 'length', severity: 'error', message: '超出长度上限' },
            { fieldId: 'field-name', type: 'logic', severity: 'warning', message: '开始晚于结束' },
            {
              fieldId: 'field-phone',
              type: 'write_consistency',
              severity: 'error',
              message: '写入值与审核值不一致'
            }
          ]}
          fields={fields}
        />
      </StyleProvider>
    )

    // 五类类型徽标逐一渲染（write_consistency 为"写入一致性"长文案）。
    expect(screen.getByText('必填')).toBeInTheDocument()
    expect(screen.getByText('格式')).toBeInTheDocument()
    expect(screen.getByText('长度')).toBeInTheDocument()
    expect(screen.getByText('逻辑')).toBeInTheDocument()
    expect(screen.getByText('写入一致性')).toBeInTheDocument()

    // severity 徽标：4 个"错误"条目徽标 + 1 个"警告"条目徽标，头部计数与之一致。
    expect(screen.getAllByText('错误')).toHaveLength(4)
    expect(screen.getAllByText('警告')).toHaveLength(1)
    expect(screen.getByText('共 5 条：错误 4 · 警告 1')).toBeInTheDocument()

    // 消息原文如实呈现。
    expect(screen.getByText('写入值与审核值不一致')).toBeInTheDocument()
  })

  it('severity 视觉区分：error 条目挂 danger 修饰类，warning 条目挂 warning 基类', () => {
    render(
      <StyleProvider>
        <ValidationIssues
          issues={[
            { fieldId: 'field-name', type: 'required', severity: 'error', message: '必填字段为空' },
            { fieldId: 'field-name', type: 'logic', severity: 'warning', message: '时间对倒挂' }
          ]}
          fields={fields}
        />
      </StyleProvider>
    )

    const items = document.querySelectorAll('.validation-issues__item')
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveClass('validation-issues__item--error')
    expect(items[1]).not.toHaveClass('validation-issues__item--error')
  })

  it('点击"定位字段"回调携带 fieldId；可解析字段名的条目才提供定位按钮', async () => {
    const user = userEvent.setup()
    const onLocateField = vi.fn()
    render(
      <StyleProvider>
        <ValidationIssues
          issues={[
            {
              fieldId: 'field-phone',
              type: 'format',
              severity: 'error',
              message: '电话格式不合法'
            },
            // fieldId 不在字段清单中：无法解析字段名，如实不提供定位按钮。
            {
              fieldId: 'field-unknown',
              type: 'format',
              severity: 'warning',
              message: '未知字段格式问题'
            },
            // 无 fieldId 的校验问题（任务级）：同样没有定位入口。
            { type: 'logic', severity: 'warning', message: '任务级时间逻辑提示' }
          ]}
          fields={fields}
          onLocateField={onLocateField}
        />
      </StyleProvider>
    )

    const locateButton = screen.getByRole('button', { name: '定位字段 联系电话' })
    expect(locateButton).toHaveTextContent('定位：联系电话')
    await user.click(locateButton)
    expect(onLocateField).toHaveBeenCalledWith('field-phone')

    // 无法解析/无 fieldId 的问题条目没有定位按钮（全局仅一个定位入口）。
    expect(document.querySelectorAll('.validation-issues__locate')).toHaveLength(1)
  })

  it('未提供 onLocateField 时不渲染定位按钮（消息与徽标不受影响）', () => {
    render(
      <StyleProvider>
        <ValidationIssues
          issues={[
            { fieldId: 'field-name', type: 'required', severity: 'error', message: '必填字段为空' }
          ]}
          fields={fields}
        />
      </StyleProvider>
    )

    expect(screen.getByText('必填字段为空')).toBeInTheDocument()
    expect(document.querySelector('.validation-issues__locate')).toBeNull()
  })

  it('空态文案保持诚实：检不出问题时不虚构通过理由', () => {
    render(
      <StyleProvider>
        <ValidationIssues issues={[]} fields={fields} />
      </StyleProvider>
    )

    expect(screen.getByText('共 0 条：错误 0 · 警告 0')).toBeInTheDocument()
    expect(
      screen.getByText('未发现必填、格式、长度、逻辑或写入一致性校验问题。')
    ).toBeInTheDocument()
  })
})
