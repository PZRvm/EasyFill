// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@shared/contracts/auth'
import type { FillTaskState } from '@shared/contracts/task'
import { StyleProvider } from './providers/StyleProvider'

const apiMocks = vi.hoisted(() => ({
  auth: {
    register: vi.fn(),
    login: vi.fn(),
    logout: vi.fn(),
    getSession: vi.fn(),
    clearSession: vi.fn()
  },
  tasks: {
    create: vi.fn(),
    list: vi.fn(),
    get: vi.fn(),
    retry: vi.fn(),
    submitReview: vi.fn(),
    confirm: vi.fn(),
    reopenReview: vi.fn(),
    writeback: vi.fn(),
    export: vi.fn()
  },
  system: {
    checkStartup: vi.fn(),
    getDiagnostics: vi.fn(),
    exportDiagnostics: vi.fn(),
    copyText: vi.fn()
  },
  settings: { get: vi.fn(), update: vi.fn() },
  provider: { getStatus: vi.fn() }
}))

// 页面测试只替换类型化 Renderer Service，不接触文件系统或任意 IPC Channel。
vi.mock('../services/easyfill-api', () => ({ easyfillApi: apiMocks }))

import { SessionProvider } from './providers/SessionProvider'
import { SettingsView } from '../views/settings'
import { TaskCreateView } from '../views/task-create'
import { TaskResolveView } from '../views/task-resolve'
import { TaskResultView } from '../views/task-result'
import { TaskReviewView } from '../views/task-review'

const mockSession: Session = {
  user: { id: 'user-1', account: 'demo@easyfill.local', displayName: '演示用户' },
  authenticatedAt: '2026-08-17T00:00:00.000Z',
  expiresAt: '2026-08-18T00:00:00.000Z'
}

const reviewTask: FillTaskState = {
  taskId: 'task-review',
  userId: 'user-1',
  name: '奖学金申请',
  status: 'awaiting_user_input',
  providerBinding: { providerId: 'mock', modelId: 'mock-v1', adapterVersion: '1.0.0' },
  originalFileName: '奖学金申请.xlsx',
  progress: 68,
  steps: [{ id: 'review', label: '等待人工处理', status: 'running' }],
  decisions: [
    {
      fieldId: 'field-phone',
      label: '联系电话',
      required: true,
      status: 'Conflict',
      candidates: [
        {
          value: '13800000000',
          confidence: 0.92,
          evidence: [
            {
              kind: 'fact',
              refId: 'fact-phone',
              fileName: '个人简历.docx',
              location: '基本信息',
              excerpt: '联系电话：13800000000'
            }
          ]
        },
        { value: '13900000000', confidence: 0.88, evidence: [] }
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
      fieldId: 'field-summary',
      label: '项目简介',
      required: false,
      status: 'Inferred',
      candidates: [{ value: '参与智能填表项目开发。', evidence: [] }],
      finalValue: '参与智能填表项目开发。',
      selectedCandidateIndex: 0,
      userModified: false,
      requiresReview: true,
      inferenceReason: '根据项目经历摘要'
    }
  ],
  validationIssues: [],
  createdAt: '2026-08-17T00:00:00.000Z',
  updatedAt: '2026-08-17T00:00:00.000Z'
}

function renderView(element: React.ReactNode, path: string, routePath: string): void {
  render(
    <StyleProvider>
      <MemoryRouter initialEntries={[path]}>
        <SessionProvider>
          <Routes>
            <Route path={routePath} element={element} />
            <Route path="/tasks/:taskId/progress" element={<p>分析进度页</p>} />
          </Routes>
        </SessionProvider>
      </MemoryRouter>
    </StyleProvider>
  )
}

describe('步骤 9—13 页面流程', () => {
  beforeAll(() => {
    // JSDOM 未完整实现 dialog，补齐测试所需的打开和关闭行为。
    HTMLDialogElement.prototype.showModal = function showModal(): void {
      this.setAttribute('open', '')
    }
    HTMLDialogElement.prototype.close = function close(): void {
      this.removeAttribute('open')
    }
  })

  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.auth.getSession.mockResolvedValue(mockSession)
    apiMocks.auth.clearSession.mockResolvedValue(undefined)
  })

  it('新建任务阻止多个模板，并允许单个非空 xlsx 开始分析', async () => {
    const user = userEvent.setup()
    const createdTask: FillTaskState = {
      ...reviewTask,
      taskId: 'task-created',
      status: 'analyzing',
      decisions: []
    }
    apiMocks.tasks.create.mockResolvedValue(createdTask)

    renderView(<TaskCreateView />, '/tasks/new', '/tasks/new')
    await user.type(screen.getByRole('textbox', { name: /任务名称/ }), '测试填表任务')
    const fileInput = screen.getByLabelText(/点击选择 Excel 模板/)
    const firstFile = new File(['first'], '申请表.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    })
    const secondFile = new File(['second'], '附表.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    })

    await user.upload(fileInput, [firstFile, secondFile])
    expect(await screen.findByText('每个任务只能选择一个 Excel 模板')).toBeInTheDocument()

    await user.upload(fileInput, firstFile)
    await user.click(screen.getByRole('button', { name: '开始分析' }))
    expect(await screen.findByText('分析进度页')).toBeInTheDocument()
    expect(apiMocks.tasks.create).toHaveBeenCalledWith({
      name: '测试填表任务',
      fileName: '申请表.xlsx',
      sizeBytes: firstFile.size
    })
  })

  it('冲突字段没有默认选择，并可保存候选和追溯来源', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.get.mockResolvedValue(reviewTask)
    apiMocks.tasks.submitReview.mockResolvedValue({
      ...reviewTask,
      decisions: reviewTask.decisions.map((field) =>
        field.fieldId === 'field-phone'
          ? {
              ...field,
              finalValue: '13800000000',
              selectedCandidateIndex: 0,
              requiresReview: false
            }
          : field
      )
    })

    renderView(<TaskResolveView />, '/tasks/task-review/resolve', '/tasks/:taskId/resolve')
    const candidateRadios = await screen.findAllByRole('radio')
    expect(candidateRadios.every((radio) => !(radio as HTMLInputElement).checked)).toBe(true)

    await user.click(candidateRadios[0])
    expect(apiMocks.tasks.submitReview).toHaveBeenCalledWith('task-review', {
      decisions: [{ fieldId: 'field-phone', action: 'select_candidate', candidateIndex: 0 }]
    })

    await user.click(screen.getAllByRole('button', { name: '查看来源' })[0])
    expect(await screen.findByText('联系电话：13800000000')).toBeInTheDocument()
  })

  it('审核页明确阻断必填缺失和未选择冲突', async () => {
    apiMocks.tasks.get.mockResolvedValue({ ...reviewTask, status: 'awaiting_confirmation' })
    renderView(<TaskReviewView />, '/tasks/task-review/review', '/tasks/:taskId/review')

    expect(await screen.findByText(/“联系电话”尚未选择冲突候选/)).toBeInTheDocument()
    expect(screen.getByText(/必填字段“紧急联系人”仍为空/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '确认并生成结果' })).toBeDisabled()
  })

  it('结果页在导出失败后允许重试', async () => {
    const user = userEvent.setup()
    const completedTask: FillTaskState = {
      ...reviewTask,
      status: 'completed',
      outputFileName: '奖学金申请_已填写.xlsx',
      report: {
        taskId: 'task-review',
        recognized: 3,
        confirmed: 1,
        userConfirmed: 1,
        inferred: 1,
        missing: 0,
        risks: 1,
        completionRate: 100,
        evidenceCoverageRate: 66.7,
        fields: reviewTask.decisions,
        issues: []
      }
    }
    apiMocks.tasks.get.mockResolvedValue(completedTask)
    apiMocks.tasks.export
      .mockRejectedValueOnce({ code: 'EXPORT_FAILED', message: '导出失败', retryable: true })
      .mockResolvedValueOnce('/mock/exports/奖学金申请_已填写.xlsx')

    renderView(<TaskResultView />, '/tasks/task-review/result', '/tasks/:taskId/result')
    await user.click(await screen.findByRole('button', { name: 'Mock 导出结果' }))
    expect(await screen.findByText('导出失败')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText(/Mock 导出已准备/)).toBeInTheDocument()
    expect(apiMocks.tasks.export).toHaveBeenCalledTimes(2)
  })

  it('设置页只展示公开配置，并允许复制只读的本地存储位置', async () => {
    const user = userEvent.setup()
    apiMocks.system.copyText.mockResolvedValue(undefined)
    apiMocks.system.getDiagnostics.mockResolvedValue({
      databaseSizeBytes: 8_912_896,
      indexStatus: 'ready',
      indexedFileCount: 3,
      schemaVersion: 'client-schema-v1',
      checkedAt: '2026-08-17T00:00:00.000Z'
    })
    apiMocks.settings.get.mockResolvedValue({
      flaskBaseUrl: 'http://127.0.0.1:5000',
      localDataPath: '/mock/EasyFill',
      autoCheckUpdates: true
    })
    apiMocks.provider.getStatus.mockResolvedValue({
      providerId: 'mock',
      displayName: 'Mock Provider',
      adapterVersion: '1.0.0',
      modelId: 'mock-v1',
      capabilities: {
        structuredOutput: true,
        textInput: true,
        imageInput: false,
        fileInput: false,
        streaming: false,
        maxContextTokens: 32000,
        authModes: ['api_key']
      },
      health: 'healthy',
      authStatus: 'valid',
      checkedAt: '2026-08-17T00:00:00.000Z'
    })

    renderView(<SettingsView />, '/settings', '/settings')
    expect(await screen.findByRole('textbox', { name: '服务器地址' })).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: /自动检查应用更新/ })).toBeChecked()
    expect(screen.getByRole('textbox', { name: '本地存储位置' })).toHaveAttribute('readonly')
    await user.click(screen.getByRole('button', { name: '复制本地存储位置' }))
    expect(apiMocks.system.copyText).toHaveBeenCalledWith('/mock/EasyFill')
    expect(screen.getByText('已复制')).toBeInTheDocument()
    expect(screen.queryByLabelText(/Key|Token|密码/)).not.toBeInTheDocument()
  })
})
