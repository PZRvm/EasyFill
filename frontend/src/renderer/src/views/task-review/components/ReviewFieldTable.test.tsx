// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { useState } from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FieldDecision, FillTaskState, SourceReference } from '@shared/contracts/task'
import { StyleProvider } from '../../../app/providers/StyleProvider'
import { ReviewFieldTable, type ReviewFilter } from './ReviewFieldTable'

const profileSource: SourceReference = {
  sourceId: 'source-profile',
  fileName: '个人信息.xlsx',
  location: { sheet: '个人信息', range: 'B4' },
  excerpt: '张明远'
}

// 字段矩阵：申请人姓名（非敏感/Confirmed）、联系电话（敏感/Inferred）、
// 家庭住址（敏感/Missing/非覆盖）、项目简介（非敏感/Inferred）——
// 用于断言敏感字段不参与任何筛选隐藏，而普通字段按筛选正常隐藏。
const tableDecisions: FieldDecision[] = [
  {
    fieldId: 'field-name',
    label: '申请人姓名',
    required: true,
    status: 'Confirmed',
    candidates: [{ value: '张明远', sources: [profileSource] }],
    sources: [profileSource],
    finalValue: '张明远',
    userModified: false,
    requiresReview: false
  },
  {
    fieldId: 'field-phone',
    label: '联系电话',
    required: true,
    status: 'Inferred',
    candidates: [],
    sources: [profileSource],
    finalValue: '13900000000',
    userModified: false,
    requiresReview: false
  },
  {
    fieldId: 'field-address',
    label: '家庭住址',
    required: false,
    status: 'Missing',
    candidates: [],
    finalValue: '上海市杨浦区某路 100 号',
    userModified: true,
    requiresReview: false
  },
  {
    fieldId: 'field-summary',
    label: '项目简介',
    required: false,
    status: 'Inferred',
    candidates: [],
    finalValue: '参与智能填表项目开发。',
    userModified: false,
    requiresReview: false
  }
]

const tableTask: FillTaskState = {
  taskId: 'task-review-table',
  userId: 'user-1',
  name: '奖学金申请',
  taskType: 'form_fill',
  status: 'awaiting_confirmation',
  providerBinding: { providerId: 'mock', modelId: 'mock-v1', adapterVersion: '1.0.0' },
  originalFileName: '奖学金申请.xlsx',
  progress: 88,
  steps: [{ id: 'human-review', label: '等待人工处理', status: 'completed' }],
  formSchema: {
    taskId: 'task-review-table',
    workbookName: '奖学金申请.xlsx',
    fields: [
      // 申请人姓名与联系电话带模板已有值且与最终值不同 → 命中“已有值覆盖”筛选
      {
        id: 'field-name',
        label: '申请人姓名',
        sheet: '申请表',
        targetRange: 'C4',
        dataType: 'string',
        required: true,
        generative: false,
        existingValue: '李明'
      },
      {
        id: 'field-phone',
        label: '联系电话',
        sheet: '申请表',
        targetRange: 'F4',
        dataType: 'string',
        required: true,
        generative: false,
        existingValue: '13800000000'
      },
      {
        id: 'field-address',
        label: '家庭住址',
        sheet: '申请表',
        targetRange: 'C6',
        dataType: 'string',
        required: false,
        generative: false
      },
      {
        id: 'field-summary',
        label: '项目简介',
        sheet: '申请表',
        targetRange: 'C8:F10',
        dataType: 'string',
        required: false,
        generative: true
      }
    ],
    unrecognizedRegions: []
  },
  decisions: tableDecisions,
  validationIssues: [],
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z'
}

// 筛选值由页面持有：用本地 state 挂接组件，模拟页面切换筛选的真实交互
function StatefulTable({ initialFilter }: { initialFilter: ReviewFilter }): React.JSX.Element {
  const [filter, setFilter] = useState<ReviewFilter>(initialFilter)
  return (
    <ReviewFieldTable
      task={tableTask}
      filter={filter}
      onFilterChange={setFilter}
      onOpenSources={vi.fn()}
    />
  )
}

function renderTable(initialFilter: ReviewFilter = 'all'): void {
  render(
    <StyleProvider>
      <StatefulTable initialFilter={initialFilter} />
    </StyleProvider>
  )
}

describe('ReviewFieldTable 敏感字段徽标与筛选恒显', () => {
  afterEach(() => cleanup())

  it('敏感字段显示「敏感字段」徽标，非敏感字段行内无徽标', () => {
    renderTable()

    // 联系电话 / 家庭住址命中保守关键词 → 恰好两个徽标
    expect(screen.getAllByText('敏感字段')).toHaveLength(2)
    // 申请人姓名（Confirmed 行）与项目简介行内不出现徽标
    const nameRow = screen.getByRole('row', { name: /申请人姓名/ })
    expect(within(nameRow).queryByText('敏感字段')).not.toBeInTheDocument()
    const summaryRow = screen.getByRole('row', { name: /项目简介/ })
    expect(within(summaryRow).queryByText('敏感字段')).not.toBeInTheDocument()
  })

  it('「全部字段」视图计数包含全部 4 个字段', () => {
    renderTable()

    expect(screen.getByText('4 个字段')).toBeInTheDocument()
  })

  it('切换「已确认」筛选：敏感字段行（含徽标）仍可见，非敏感非匹配字段隐藏', async () => {
    const user = userEvent.setup()
    renderTable()

    await user.click(screen.getByRole('button', { name: '已确认' }))
    // 联系电话（Inferred）与家庭住址（Missing）不匹配筛选，但敏感字段恒显
    expect(screen.getByText('联系电话')).toBeInTheDocument()
    expect(screen.getByText('家庭住址')).toBeInTheDocument()
    expect(screen.getAllByText('敏感字段')).toHaveLength(2)
    // 项目简介（Inferred、非敏感）被筛选隐藏
    expect(screen.queryByText('项目简介')).not.toBeInTheDocument()
    // 计数 = 匹配筛选的申请人姓名 + 恒显的两个敏感字段
    expect(screen.getByText('3 个字段')).toBeInTheDocument()
  })

  it('切换「已有值覆盖」筛选：敏感但非覆盖的字段仍可见', async () => {
    const user = userEvent.setup()
    renderTable()

    await user.click(screen.getByRole('button', { name: '已有值覆盖' }))
    // 家庭住址无模板已有值（非覆盖），但作为敏感字段仍保持可见
    expect(screen.getByText('家庭住址')).toBeInTheDocument()
    // 项目简介既非覆盖也非敏感 → 隐藏
    expect(screen.queryByText('项目简介')).not.toBeInTheDocument()
    // 申请人姓名 / 联系电话 均命中覆盖筛选
    expect(screen.getByText('申请人姓名')).toBeInTheDocument()
    expect(screen.getByText('联系电话')).toBeInTheDocument()
    expect(screen.getByText('3 个字段')).toBeInTheDocument()
  })

  it('风险类筛选（缺失）下敏感字段行同样不隐藏', async () => {
    const user = userEvent.setup()
    renderTable()

    await user.click(screen.getByRole('button', { name: '缺失' }))
    // 家庭住址（Missing）匹配筛选；联系电话（Inferred）不匹配但敏感恒显
    expect(screen.getByText('家庭住址')).toBeInTheDocument()
    expect(screen.getByText('联系电话')).toBeInTheDocument()
    // 申请人姓名 / 项目简介 非缺失且非敏感 → 隐藏
    expect(screen.queryByText('申请人姓名')).not.toBeInTheDocument()
    expect(screen.queryByText('项目简介')).not.toBeInTheDocument()
  })
})
