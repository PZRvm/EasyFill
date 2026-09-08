// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FillTaskState, OutputPreview } from '@shared/contracts/task'
import { StyleProvider } from '../../../app/providers/StyleProvider'

const apiMocks = vi.hoisted(() => ({
  tasks: {
    readOutputPreview: vi.fn()
  }
}))

// 组件测试只替换类型化 Renderer Service，不接触任意 IPC Channel（与页面测试同口径）。
vi.mock('../../../services/easyfill-api', () => ({ easyfillApi: apiMocks }))

import { ResultPreview } from './ResultPreview'

// ResultPreview 单测【阶段 8 步骤 5】：Excel 预览 Tab 消费 readOutputPreview 渲染
// 真实矩阵（截断/合并区说明）、读取失败与无产物的降级态（错误面板 + 字段映射表）、
// 以及校验问题定位请求的字段明细联动（切 Tab + 锚点高亮 + 展开审计记录）。

const decisions: FillTaskState['decisions'] = [
  {
    fieldId: 'field-name',
    label: '申请人姓名',
    required: true,
    status: 'Confirmed',
    candidates: [{ value: '张明远', sources: [] }],
    finalValue: '张明远',
    userModified: false,
    requiresReview: false
  },
  {
    fieldId: 'field-phone',
    label: '联系电话',
    required: true,
    status: 'Missing',
    candidates: [],
    userModified: false,
    requiresReview: false
  }
]

function buildTask(overrides: Partial<FillTaskState> = {}): FillTaskState {
  return {
    taskId: 'task-preview',
    userId: 'user-1',
    name: '奖学金申请',
    taskType: 'form_fill',
    status: 'completed',
    providerBinding: { providerId: 'mock', modelId: 'mock-model', adapterVersion: '1.0.0' },
    originalFileName: '奖学金申请.xlsx',
    progress: 100,
    steps: [],
    decisions,
    validationIssues: [],
    artifacts: [
      {
        artifactId: 'artifact-output-2',
        artifactType: 'output_excel',
        version: 2,
        fileName: '奖学金申请_已填写_v2.xlsx',
        createdAt: '2026-09-01T02:00:00.000Z'
      },
      {
        artifactId: 'artifact-report-2',
        artifactType: 'report',
        version: 2,
        fileName: '奖学金申请_报告_v2.json',
        createdAt: '2026-09-01T02:00:01.000Z'
      }
    ],
    report: {
      taskId: 'task-preview',
      analysisVersion: 1,
      sourceFiles: [],
      providerBinding: { providerId: 'mock', modelId: 'mock-model', adapterVersion: '1.0.0' },
      recognized: 2,
      suggested: 1,
      userModified: 0,
      inferred: 0,
      missing: 1,
      conflicts: 0,
      risks: 0,
      completionRate: 50,
      sourceCoverageRate: 50,
      fields: decisions,
      issues: []
    },
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T02:00:00.000Z',
    ...overrides
  }
}

const matrixPreview: OutputPreview = {
  fileName: '奖学金申请_已填写_v2.xlsx',
  sheetName: '申请表',
  rows: [
    ['', '姓名*', '联系电话'],
    ['', '张明远', '13800000000']
  ],
  truncated: false,
  mergedRegionCount: 2
}

function renderPreview(
  task: FillTaskState,
  locateRequest: { fieldId: string; nonce: number } | null = null
): void {
  render(
    <StyleProvider>
      <ResultPreview task={task} locateRequest={locateRequest} />
    </StyleProvider>
  )
}

async function flushEffects(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

describe('ResultPreview（结果预览：字段明细 + 真实输出矩阵）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.tasks.readOutputPreview.mockResolvedValue(matrixPreview)
  })

  afterEach(() => cleanup())

  it('字段明细 Tab：字段行携带稳定锚点 id，审计记录默认折叠', () => {
    renderPreview(buildTask())

    expect(screen.getByText('申请人姓名')).toBeInTheDocument()
    expect(document.getElementById('result-field-field-name')).not.toBeNull()
    expect(document.getElementById('result-field-field-phone')).not.toBeNull()
    // 审计 details 默认折叠（未定位时）。
    expect(document.querySelector('#result-field-field-name details')?.hasAttribute('open')).toBe(
      false
    )
  })

  it('Excel 预览 Tab：按最新 output_excel 产物调用 readOutputPreview 并渲染真实矩阵', async () => {
    const user = userEvent.setup()
    renderPreview(buildTask())

    await user.click(screen.getByRole('tab', { name: 'Excel 预览' }))

    await waitFor(() => {
      expect(apiMocks.tasks.readOutputPreview).toHaveBeenCalledWith(
        'task-preview',
        'artifact-output-2'
      )
    })
    // 矩阵元信息：文件名、工作表名与合并区计数如实呈现。
    expect(await screen.findByText('文件：奖学金申请_已填写_v2.xlsx')).toBeInTheDocument()
    expect(
      screen.getByText('申请表', { selector: '.result-preview__sheet-name' })
    ).toBeInTheDocument()
    expect(screen.getByText('合并区域 2 个')).toBeInTheDocument()
    // 矩阵表体：单元格值渲染为文本，表头为列字母 + 行号。
    const matrix = screen.getByRole('table', { name: '输出文件预览矩阵' })
    expect(within(matrix).getAllByText('姓名*')).toHaveLength(1)
    expect(within(matrix).getAllByText('张明远')).toHaveLength(1)
    expect(within(matrix).getAllByText('联系电话')).toHaveLength(1)
    expect(within(matrix).getByText('A')).toBeInTheDocument()
    expect(within(matrix).getByText('B')).toBeInTheDocument()
    expect(within(matrix).getAllByText('1')).toHaveLength(1)
    expect(within(matrix).getAllByText('2')).toHaveLength(1)
    // 未截断时不出现截断提示。
    expect(screen.queryByText(/预览已截断/)).not.toBeInTheDocument()
  })

  it('Excel 预览 Tab：仅在激活时按需读取（字段明细阶段不发起 IPC）', async () => {
    renderPreview(buildTask())
    await flushEffects()

    expect(apiMocks.tasks.readOutputPreview).not.toHaveBeenCalled()
  })

  it('truncated=true 时矩阵如实标注截断（前 N 行 × 40 列）', async () => {
    apiMocks.tasks.readOutputPreview.mockResolvedValue({
      ...matrixPreview,
      rows: Array.from({ length: 200 }, () => ['x']),
      truncated: true
    })
    const user = userEvent.setup()
    renderPreview(buildTask())

    await user.click(screen.getByRole('tab', { name: 'Excel 预览' }))
    expect(await screen.findByText(/预览已截断：仅显示前 200 行 × 40 列/)).toBeInTheDocument()
    expect(screen.getByText(/导出可获得完整文件/)).toBeInTheDocument()
  })

  it('读取失败时如实展示错误面板并降级为字段映射表，切回 Tab 后恢复矩阵', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.readOutputPreview
      .mockRejectedValueOnce({
        code: 'FILE_UNREADABLE',
        message: '输出文件读取失败，可能已被移动或删除',
        retryable: false
      })
      .mockResolvedValueOnce(matrixPreview)
    renderPreview(buildTask())

    await user.click(screen.getByRole('tab', { name: 'Excel 预览' }))
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('输出文件读取失败，可能已被移动或删除')).toBeInTheDocument()
    expect(within(alert).getByText('FILE_UNREADABLE')).toBeInTheDocument()
    // FILE_UNREADABLE 不可重试（契约口径）：错误面板不提供重试按钮。
    expect(within(alert).queryByRole('button')).not.toBeInTheDocument()
    // 降级内容：说明文案 + 既有字段映射表（Sheet/单元格 + 写入结果）。
    expect(screen.getByText(/以下降级为报告中的字段映射信息/)).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'Sheet / 单元格' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: '写入结果' })).toBeInTheDocument()
    expect(screen.getByText('保持为空')).toBeInTheDocument()

    // 恢复路径：切离再切回 Excel Tab 重新读取（文件被移回后的真实用户操作）。
    await user.click(screen.getByRole('tab', { name: '字段明细' }))
    await user.click(screen.getByRole('tab', { name: 'Excel 预览' }))
    expect(await screen.findByText('合并区域 2 个')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('无输出产物时如实说明并降级为字段映射表（不发起 IPC）', async () => {
    const user = userEvent.setup()
    renderPreview(buildTask({ artifacts: [] }))

    await user.click(screen.getByRole('tab', { name: 'Excel 预览' }))
    expect(
      screen.getByText('当前任务没有可预览的输出文件产物，以下为报告中的字段映射信息。')
    ).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: '写入结果' })).toBeInTheDocument()
    expect(apiMocks.tasks.readOutputPreview).not.toHaveBeenCalled()
  })

  it('定位请求联动：切回字段明细 Tab、目标行高亮并展开审计记录', async () => {
    const user = userEvent.setup()
    const view = render(
      <StyleProvider>
        <ResultPreview task={buildTask()} locateRequest={null} />
      </StyleProvider>
    )
    // 先切到 Excel Tab，验证定位请求会把 Tab 切回字段明细。
    await user.click(screen.getByRole('tab', { name: 'Excel 预览' }))
    await flushEffects()

    view.rerender(
      <StyleProvider>
        <ResultPreview task={buildTask()} locateRequest={{ fieldId: 'field-phone', nonce: 1 }} />
      </StyleProvider>
    )
    await flushEffects()

    // 字段明细 Tab 重新激活，目标行带定位高亮修饰类。
    expect(screen.getByRole('tab', { name: '字段明细' })).toHaveAttribute('aria-selected', 'true')
    const locatedRow = document.getElementById('result-field-field-phone')
    expect(locatedRow).not.toBeNull()
    expect(locatedRow).toHaveClass('result-preview__field--located')
    // 定位行的审计记录自动展开（方便对照候选与来源）。
    expect(locatedRow?.querySelector('details')?.hasAttribute('open')).toBe(true)
    // 其他行不高亮。
    expect(document.getElementById('result-field-field-name')).not.toHaveClass(
      'result-preview__field--located'
    )
  })
})
