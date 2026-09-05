// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FieldDecision, FillTaskState, SourceReference } from '@shared/contracts/task'
import { StyleProvider } from '../../app/providers/StyleProvider'

const apiMocks = vi.hoisted(() => ({
  handleApiError: vi.fn((error: unknown) => error),
  tasks: {
    get: vi.fn(),
    confirm: vi.fn()
  }
}))

vi.mock('../../services/easyfill-api', () => ({ easyfillApi: apiMocks }))
vi.mock('../../app/providers/session-context', () => ({
  useSession: () => ({
    handleApiError: apiMocks.handleApiError
  })
}))

import { TaskReviewView } from './index'

const detailedSource: SourceReference = {
  sourceId: 'source-profile',
  fileName: '个人信息.xlsx',
  location: {
    page: 2,
    sheet: '个人信息',
    range: 'B4:B8',
    section: '基本资料',
    paragraph: 3,
    lineStart: 12,
    lineEnd: 14,
    bbox: [18, 24, 220, 42]
  },
  excerpt: '姓名：张明远；所在学院：计算机与信息工程学院'
}

const reviewDecisions: FieldDecision[] = [
  {
    fieldId: 'field-name',
    label: '申请人姓名',
    required: true,
    status: 'Confirmed',
    candidates: [],
    proposedValue: '张明远',
    sources: [detailedSource],
    finalValue: '张明远',
    userModified: false,
    requiresReview: false
  },
  {
    fieldId: 'field-phone',
    label: '联系电话',
    required: true,
    status: 'Conflict',
    candidates: [],
    alternatives: [
      { value: '13800000000', sources: [detailedSource] },
      {
        value: '13900000000',
        sources: [
          {
            sourceId: 'source-resume',
            fileName: '个人简历.docx',
            location: { section: '基本信息' },
            excerpt: '联系电话：13900000000'
          }
        ]
      }
    ],
    finalValue: '13900000000',
    selectedAlternativeIndex: 1,
    userModified: false,
    requiresReview: false
  },
  {
    fieldId: 'field-summary',
    label: '项目简介',
    required: false,
    status: 'Inferred',
    candidates: [],
    proposedValue: '参与智能填表项目开发。',
    sources: [detailedSource],
    reason: '根据项目经历摘要',
    finalValue: '补充后的项目简介',
    userModified: true,
    requiresReview: false
  },
  {
    fieldId: 'field-note',
    label: '备注',
    required: false,
    status: 'Missing',
    candidates: [],
    userModified: true,
    requiresReview: false
  }
]

const reviewTask: FillTaskState = {
  taskId: 'task-review',
  userId: 'user-1',
  name: '奖学金申请',
  taskType: 'form_fill',
  status: 'awaiting_confirmation',
  providerBinding: { providerId: 'mock', modelId: 'mock-v1', adapterVersion: '1.0.0' },
  originalFileName: '奖学金申请.xlsx',
  progress: 88,
  steps: [{ id: 'human-review', label: '等待人工处理', status: 'completed' }],
  formSchema: {
    taskId: 'task-review',
    workbookName: '奖学金申请.xlsx',
    fields: [
      {
        id: 'field-name',
        label: '申请人姓名',
        sheet: '申请表',
        targetRange: 'C4',
        dataType: 'string',
        required: true,
        generative: false
      },
      {
        id: 'field-phone',
        label: '联系电话',
        sheet: '申请表',
        targetRange: 'F4',
        dataType: 'string',
        required: true,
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
      },
      {
        id: 'field-note',
        label: '备注',
        sheet: '申请表',
        targetRange: 'C12',
        dataType: 'string',
        required: false,
        generative: false
      }
    ],
    unrecognizedRegions: []
  },
  decisions: reviewDecisions,
  validationIssues: [],
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z'
}

function renderReviewView(): void {
  render(
    <StyleProvider>
      <MemoryRouter initialEntries={['/tasks/task-review/review']}>
        <Routes>
          <Route path="/tasks/:taskId/review" element={<TaskReviewView />} />
          <Route path="/tasks/:taskId/resolve" element={<p>风险字段页</p>} />
          <Route path="/tasks/:taskId/result" element={<p>填写结果页</p>} />
        </Routes>
      </MemoryRouter>
    </StyleProvider>
  )
}

describe('填写审核 SourceReference 工作台', () => {
  beforeAll(() => {
    HTMLDialogElement.prototype.showModal = function showModal(): void {
      this.setAttribute('open', '')
    }
    HTMLDialogElement.prototype.close = function close(): void {
      this.removeAttribute('open')
    }
  })

  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.tasks.get.mockResolvedValue(reviewTask)
    apiMocks.tasks.confirm.mockResolvedValue({ ...reviewTask, status: 'completed' })
  })

  afterEach(() => cleanup())

  it('按行政审核表展示字段、目标单元格、人工修改和所选冲突来源', async () => {
    const user = userEvent.setup()
    renderReviewView()

    expect(await screen.findByRole('columnheader', { name: '目标单元格' })).toBeInTheDocument()
    expect(screen.getByText('申请表!C4')).toBeInTheDocument()
    expect(screen.getByText('补充后的项目简介')).toBeInTheDocument()
    expect(screen.getByText('人工修改')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '个人简历.docx' })).toBeInTheDocument()

    await user.click(screen.getAllByRole('button', { name: '个人信息.xlsx' })[0])
    expect(
      await screen.findByText(
        '第 2 页 · 个人信息!B4:B8 · 章节“基本资料” · 段落 3 · 第 12–14 行 · 区域坐标 18, 24, 220, 42'
      )
    ).toBeInTheDocument()
    expect(screen.getByText('姓名：张明远；所在学院：计算机与信息工程学院')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /资料详情/ })).not.toBeInTheDocument()
    expect(screen.queryByText(/DocumentUnit|结构化 Fact/)).not.toBeInTheDocument()
  })

  it('阻断未处理冲突、必填空值和缺少来源的 Confirmed 字段', async () => {
    const blockedTask: FillTaskState = {
      ...reviewTask,
      decisions: [
        {
          ...reviewDecisions[0],
          sources: []
        },
        {
          ...reviewDecisions[1],
          finalValue: undefined,
          selectedAlternativeIndex: undefined,
          requiresReview: true
        },
        {
          fieldId: 'field-contact',
          label: '紧急联系人',
          required: true,
          status: 'Missing',
          candidates: [],
          userModified: false,
          requiresReview: true
        }
      ]
    }
    apiMocks.tasks.get.mockResolvedValue(blockedTask)
    renderReviewView()

    expect(
      await screen.findByText('已确认字段“申请人姓名”缺少来源引用，不能写入')
    ).toBeInTheDocument()
    expect(screen.getByText('“联系电话”尚未选择冲突候选或填写结果')).toBeInTheDocument()
    expect(screen.getByText('必填字段“紧急联系人”仍为空')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '确认并生成结果' })).toBeDisabled()
    expect(apiMocks.tasks.confirm).not.toHaveBeenCalled()
  })

  it('选填空值必须显式确认，确认和返回修改使用固定路由与 API', async () => {
    const user = userEvent.setup()
    renderReviewView()

    const confirmButton = await screen.findByRole('button', { name: '确认并生成结果' })
    expect(confirmButton).toBeDisabled()
    await user.click(screen.getByRole('checkbox', { name: /我确认 备注 等 1 个选填字段保持为空/ }))
    expect(confirmButton).toBeEnabled()
    await user.click(confirmButton)
    expect(apiMocks.tasks.confirm).toHaveBeenCalledWith('task-review')
    expect(await screen.findByText('填写结果页')).toBeInTheDocument()
  })

  it('返回修改进入当前任务的风险处理路由', async () => {
    const user = userEvent.setup()
    renderReviewView()

    await user.click(await screen.findByRole('button', { name: '返回修改风险字段' }))
    expect(await screen.findByText('风险字段页')).toBeInTheDocument()
  })

  it('real 模式诚实过渡：确认返回 WRITE_PENDING_PHASE7 时呈现阶段 7 信息提示且不离开审核页', async () => {
    // 阶段 6 步骤 11：real 模式填表确认不执行 Excel 写入（阶段 7 接入）——
    // 页面以信息提示呈现而非红色错误面板，也不导航去结果页（任务停留在审核态）。
    apiMocks.tasks.confirm.mockRejectedValue({
      code: 'WRITE_PENDING_PHASE7',
      message: 'Excel 写入将在阶段 7 接入：审核结果已在本地冻结，任务保留在最终审核状态',
      retryable: false
    })
    const user = userEvent.setup()
    renderReviewView()

    const confirmButton = await screen.findByRole('button', { name: '确认并生成结果' })
    await user.click(screen.getByRole('checkbox', { name: /我确认 备注 等 1 个选填字段保持为空/ }))
    await user.click(confirmButton)
    expect(apiMocks.tasks.confirm).toHaveBeenCalledWith('task-review')

    // 过渡信息提示出现（信息态通知条），页面保留在审核工作台
    expect(await screen.findByText('Excel 写入将在阶段 7 接入')).toBeInTheDocument()
    expect(screen.getByText(/审核结果已在本地冻结，任务保留在最终审核状态/)).toBeInTheDocument()
    expect(screen.queryByText('填写结果页')).not.toBeInTheDocument()
    // 不进红色错误面板（错误面板会渲染"错误码："前缀）
    expect(screen.queryByText(/^错误码：/)).not.toBeInTheDocument()
  })
})
