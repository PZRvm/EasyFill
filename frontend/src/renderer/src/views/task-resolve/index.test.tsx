// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FillTaskState, SourceReference } from '@shared/contracts/task'
import { StyleProvider } from '../../app/providers/StyleProvider'

const apiMocks = vi.hoisted(() => ({
  handleApiError: vi.fn((error: unknown) => error),
  tasks: {
    get: vi.fn(),
    submitReview: vi.fn()
  }
}))

vi.mock('../../services/easyfill-api', () => ({ easyfillApi: apiMocks }))
vi.mock('../../app/providers/session-context', () => ({
  useSession: () => ({
    handleApiError: apiMocks.handleApiError
  })
}))

import { TaskResolveView } from './index'

const resumeSource: SourceReference = {
  sourceId: 'source-resume',
  fileName: '个人简历.docx',
  location: { section: '基本信息', paragraph: 2 },
  excerpt: '联系电话：13800000000'
}

const profileSource: SourceReference = {
  sourceId: 'source-profile',
  fileName: '个人信息.xlsx',
  location: { sheet: '个人信息', range: 'B4:B8' },
  excerpt: '手机：13900000000'
}

const resolveTask: FillTaskState = {
  taskId: 'task-review',
  userId: 'user-1',
  name: '奖学金申请',
  taskType: 'form_fill',
  status: 'awaiting_user_input',
  providerBinding: { providerId: 'mock', modelId: 'mock-v1', adapterVersion: '1.0.0' },
  originalFileName: '奖学金申请.xlsx',
  progress: 82,
  steps: [{ id: 'human-review', label: '等待人工处理', status: 'running' }],
  decisions: [
    {
      fieldId: 'field-phone',
      label: '联系电话',
      required: true,
      status: 'Conflict',
      // 冲突处理严格使用 alternatives；candidates 即使带来源也不进入现行界面。
      candidates: [
        {
          value: '旧候选不应展示',
          sources: [
            {
              sourceId: 'legacy-source',
              fileName: '历史来源.xlsx',
              location: { sheet: '历史', range: 'A1' }
            }
          ]
        }
      ],
      alternatives: [
        { value: '13800000000', sources: [resumeSource] },
        { value: '13900000000', sources: [profileSource] }
      ],
      userModified: false,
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
    },
    {
      fieldId: 'field-note',
      label: '备注',
      required: false,
      status: 'Missing',
      candidates: [],
      userModified: false,
      requiresReview: true
    },
    {
      fieldId: 'field-summary',
      label: '项目简介',
      required: false,
      status: 'Inferred',
      candidates: [],
      proposedValue: '参与智能填表项目开发。',
      sources: [resumeSource],
      reason: '根据项目经历中的职责描述进行摘要',
      finalValue: '参与智能填表项目开发。',
      userModified: false,
      requiresReview: true
    }
  ],
  validationIssues: [],
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z'
}

function renderResolveView(): void {
  render(
    <StyleProvider>
      <MemoryRouter initialEntries={['/tasks/task-review/resolve']}>
        <Routes>
          <Route path="/tasks/:taskId/resolve" element={<TaskResolveView />} />
          <Route path="/tasks/:taskId/review" element={<p>填写审核页</p>} />
        </Routes>
      </MemoryRouter>
    </StyleProvider>
  )
}

describe('风险字段 SourceReference 处理', () => {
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
    apiMocks.tasks.get.mockResolvedValue(resolveTask)
    apiMocks.tasks.submitReview.mockResolvedValue(resolveTask)
  })

  afterEach(() => cleanup())

  it('冲突候选不预选，并为每个 alternative 展示独立来源', async () => {
    const user = userEvent.setup()
    renderResolveView()

    const radios = await screen.findAllByRole('radio')
    expect(radios).toHaveLength(2)
    expect(radios.every((radio) => !(radio as HTMLInputElement).checked)).toBe(true)
    expect(screen.queryByText('旧候选不应展示')).not.toBeInTheDocument()
    expect(screen.queryByText('历史来源.xlsx')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /查看“13800000000”的 1 条来源/ }))
    expect(await screen.findByText('个人简历.docx')).toBeInTheDocument()
    expect(screen.getByText('章节“基本信息” · 段落 2')).toBeInTheDocument()
    expect(screen.getByText('联系电话：13800000000')).toBeInTheDocument()

    await user.click(radios[0])
    expect(apiMocks.tasks.submitReview).toHaveBeenCalledWith('task-review', {
      decisions: [{ fieldId: 'field-phone', action: 'select_candidate', candidateIndex: 0 }]
    })
    expect(screen.queryByRole('link', { name: /资料详情/ })).not.toBeInTheDocument()
    expect(screen.queryByText(/DocumentUnit|结构化 Fact/)).not.toBeInTheDocument()
  })

  it('Missing 必填只允许手填，选填可明确留空且逐字段保存结构化草稿', async () => {
    const user = userEvent.setup()
    renderResolveView()

    const requiredField = (await screen.findByText('紧急联系人')).closest('article')
    expect(requiredField).not.toBeNull()
    expect(within(requiredField as HTMLElement).queryByText('明确保持为空')).not.toBeInTheDocument()

    const requiredInput = within(requiredField as HTMLElement).getByRole('textbox')
    await user.type(requiredInput, '李老师 13812345678')
    await user.click(within(requiredField as HTMLElement).getByRole('button', { name: '保存内容' }))
    await waitFor(() =>
      expect(apiMocks.tasks.submitReview).toHaveBeenCalledWith('task-review', {
        decisions: [
          {
            fieldId: 'field-contact',
            action: 'manual_input',
            value: '李老师 13812345678'
          }
        ]
      })
    )

    const optionalField = screen.getByText('备注').closest('article')
    expect(optionalField).not.toBeNull()
    await user.click(
      within(optionalField as HTMLElement).getByRole('button', { name: '明确保持为空' })
    )
    await waitFor(() =>
      expect(apiMocks.tasks.submitReview).toHaveBeenLastCalledWith('task-review', {
        decisions: [{ fieldId: 'field-note', action: 'keep_empty' }]
      })
    )
  })

  it('Inferred 展示 reason、来源和 Main 恢复的草稿，未清零前阻断审核入口', async () => {
    const user = userEvent.setup()
    renderResolveView()

    expect(
      await screen.findByText('推断说明：根据项目经历中的职责描述进行摘要')
    ).toBeInTheDocument()
    expect(screen.getByDisplayValue('参与智能填表项目开发。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '进入填写审核' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: '接受推断' }))
    expect(apiMocks.tasks.submitReview).toHaveBeenCalledWith('task-review', {
      decisions: [{ fieldId: 'field-summary', action: 'accept' }]
    })
  })
})
