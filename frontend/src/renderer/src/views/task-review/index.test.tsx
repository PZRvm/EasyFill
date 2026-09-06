// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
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
  },
  settings: {
    get: vi.fn()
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

// 应用设置默认夹具：mock 连接模式（预告条保留 Mock 说明；real 分叉用例单独覆写）
const mockSettings = {
  flaskBaseUrl: 'http://127.0.0.1:5000',
  backendConnection: 'mock' as const,
  localDataPath: '/mock/EasyFill',
  autoCheckUpdates: false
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
    apiMocks.settings.get.mockResolvedValue(mockSettings)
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

  it('real 模式真实链路：确认成功进入结果页', async () => {
    // 阶段 7 步骤 6：WRITE_PENDING 过渡拦断已退役——real 模式确认经 Main 完成真实
    // 写入与服务端收口后返回 completed，页面导航去结果页。
    apiMocks.settings.get.mockResolvedValue({ ...mockSettings, backendConnection: 'real' })
    apiMocks.tasks.confirm.mockResolvedValue({ ...reviewTask, status: 'completed' })
    const user = userEvent.setup()
    renderReviewView()

    const confirmButton = await screen.findByRole('button', { name: '确认并生成结果' })
    await user.click(screen.getByRole('checkbox', { name: /我确认 备注 等 1 个选填字段保持为空/ }))
    await user.click(confirmButton)
    expect(apiMocks.tasks.confirm).toHaveBeenCalledWith('task-review')
    expect(await screen.findByText('填写结果页')).toBeInTheDocument()
  })

  it('确认失败（Excel 写入失败）呈现错误面板且不离开审核页，可再次确认', async () => {
    // 真实链路失败语义：写入/提交失败停留审核态（任务与用户输入不丢失），
    // 错误面板如实呈现错误码与"可重试"事实，页面不导航去结果页。
    apiMocks.tasks.confirm.mockRejectedValue({
      code: 'EXCEL_WRITE_FAILED',
      message: 'Excel 已生成，提交服务端确认失败（无法连接到后端服务），可重试',
      retryable: true
    })
    const user = userEvent.setup()
    renderReviewView()

    const confirmButton = await screen.findByRole('button', { name: '确认并生成结果' })
    await user.click(screen.getByRole('checkbox', { name: /我确认 备注 等 1 个选填字段保持为空/ }))
    await user.click(confirmButton)
    expect(apiMocks.tasks.confirm).toHaveBeenCalledTimes(1)

    // 错误面板呈现（"错误码："前缀 + 码值分属相邻节点，分别断言），页面保留在审核工作台
    expect(await screen.findByText(/错误码：/)).toBeInTheDocument()
    expect(screen.getByText('EXCEL_WRITE_FAILED')).toBeInTheDocument()
    expect(screen.getByText(/Excel 已生成，提交服务端确认失败/)).toBeInTheDocument()
    expect(screen.queryByText('填写结果页')).not.toBeInTheDocument()

    // 可重试：修复后再次确认成功导航结果页
    apiMocks.tasks.confirm.mockResolvedValue({ ...reviewTask, status: 'completed' })
    await user.click(confirmButton)
    expect(apiMocks.tasks.confirm).toHaveBeenCalledTimes(2)
    expect(await screen.findByText('填写结果页')).toBeInTheDocument()
  })
})

// 覆盖确认夹具【FRM-005】：申请人姓名的模板已有值“李明”与最终值不同 → 进入覆盖清单；
// 备注补齐最终值以排除“选填空值确认”门禁的干扰，聚焦覆盖确认行为本身。
const overwriteTask: FillTaskState = {
  ...reviewTask,
  decisions: reviewTask.decisions.map((field) =>
    field.fieldId === 'field-note' ? { ...field, finalValue: '无补充' } : field
  ),
  formSchema: {
    ...reviewTask.formSchema!,
    fields: reviewTask.formSchema!.fields.map((field) =>
      field.id === 'field-name' ? { ...field, existingValue: '李明' } : field
    )
  }
}

// 不可识别区域夹具【FRM-006】：两处无法安全识别区域 → 审核页渲染 role=status 提示条
const unrecognizedTask: FillTaskState = {
  ...reviewTask,
  formSchema: {
    ...reviewTask.formSchema!,
    unrecognizedRegions: [
      { sheet: '申请表', range: 'A10:B12', reason: '合并区域无法安全解析' },
      { sheet: '申请表', range: 'E15', reason: '内容形态不支持' }
    ]
  }
}

describe('阶段 7 审核页增强：覆盖确认 / 敏感徽标 / 不可识别提示 / 模式感知预告', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.tasks.get.mockResolvedValue(reviewTask)
    apiMocks.tasks.confirm.mockResolvedValue({ ...reviewTask, status: 'completed' })
    apiMocks.settings.get.mockResolvedValue(mockSettings)
  })

  afterEach(() => cleanup())

  it('已有值覆盖：渲染旧值→新值对照清单与门禁句，未勾选确认时阻断确认按钮', async () => {
    apiMocks.tasks.get.mockResolvedValue(overwriteTask)
    renderReviewView()

    expect(await screen.findByText('将覆盖已有值的字段（1 个）')).toBeInTheDocument()
    const overwriteSection = screen.getByLabelText('将覆盖已有值的字段')
    expect(within(overwriteSection).getByText('旧值（模板已有）')).toBeInTheDocument()
    expect(within(overwriteSection).getByText('新值（确认后写入）')).toBeInTheDocument()
    expect(within(overwriteSection).getByText('李明')).toBeInTheDocument()
    expect(within(overwriteSection).getByText('张明远')).toBeInTheDocument()
    // 门禁句以既有 blocker 提示形态呈现，指明需核对清单并勾选确认
    expect(screen.getByText(/检测到 1 个字段将覆盖模板已有值/)).toBeInTheDocument()
    expect(screen.getByText(/需勾选覆盖确认后才能生成新文件/)).toBeInTheDocument()
    expect(
      screen.getByRole('checkbox', { name: /我确认覆盖 申请人姓名 等 1 个字段的已有值/ })
    ).toBeInTheDocument()
    // 未勾选：确认按钮禁用且不发起确认
    expect(screen.getByRole('button', { name: '确认并生成结果' })).toBeDisabled()
    expect(apiMocks.tasks.confirm).not.toHaveBeenCalled()
  })

  it('已有值覆盖：勾选页级确认后放行确认提交', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.get.mockResolvedValue(overwriteTask)
    renderReviewView()

    const confirmButton = await screen.findByRole('button', { name: '确认并生成结果' })
    expect(confirmButton).toBeDisabled()
    await user.click(
      screen.getByRole('checkbox', { name: /我确认覆盖 申请人姓名 等 1 个字段的已有值/ })
    )
    expect(confirmButton).toBeEnabled()
    await user.click(confirmButton)
    expect(apiMocks.tasks.confirm).toHaveBeenCalledWith('task-review')
    expect(await screen.findByText('填写结果页')).toBeInTheDocument()
  })

  it('不可识别区域：渲染 role=status 提示条并列出区域位置', async () => {
    apiMocks.tasks.get.mockResolvedValue(unrecognizedTask)
    renderReviewView()

    // 先等待加载态结束（LoadingState 亦为 role=status，需以内容定位再回溯提示条）
    const noticeTitle = await screen.findByText(
      '检测到 2 处无法安全识别的区域，写入时不会触碰这些位置'
    )
    const notice = noticeTitle.closest('aside')
    expect(notice).not.toBeNull()
    expect(notice).toHaveAttribute('role', 'status')
    expect(notice).toHaveTextContent('申请表!A10:B12、申请表!E15')
  })

  it('无不可识别区域时不渲染提示条', async () => {
    renderReviewView()

    await screen.findByRole('button', { name: '确认并生成结果' })
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('mock 模式预告条保留 Mock 演示说明', async () => {
    renderReviewView()

    expect(
      await screen.findByText(/预计生成 “奖学金申请_已填写\.xlsx”，Mock 阶段不会写入真实磁盘。/)
    ).toBeInTheDocument()
    expect(screen.queryByText(/确认后将生成/)).not.toBeInTheDocument()
  })

  it('real 模式预告条改为新文件生成说明', async () => {
    apiMocks.settings.get.mockResolvedValue({ ...mockSettings, backendConnection: 'real' })
    renderReviewView()

    expect(
      await screen.findByText(
        /确认后将生成 “奖学金申请_已填写\.xlsx”（新文件，原始模板保持不变）。/
      )
    ).toBeInTheDocument()
    expect(screen.queryByText(/Mock 阶段不会写入真实磁盘/)).not.toBeInTheDocument()
  })

  it('敏感字段显示徽标且切换筛选后行仍可见', async () => {
    const user = userEvent.setup()
    renderReviewView()

    // reviewTask 中仅“联系电话”命中保守关键词 → 徽标唯一
    expect(await screen.findAllByText('敏感字段')).toHaveLength(1)
    // 切到“已确认”筛选：联系电话（Conflict）不匹配筛选，但敏感字段行恒在
    await user.click(screen.getByRole('button', { name: '已确认' }))
    expect(screen.getByText('联系电话')).toBeInTheDocument()
    expect(screen.getByText('敏感字段')).toBeInTheDocument()
    // 非敏感且不匹配筛选的字段被隐藏（项目简介为 Inferred）
    expect(screen.queryByText('项目简介')).not.toBeInTheDocument()
  })
})
