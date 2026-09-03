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
    list: vi.fn(),
    get: vi.fn(),
    retry: vi.fn(),
    submitReview: vi.fn(),
    confirm: vi.fn(),
    reopenReview: vi.fn(),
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
import { TaskResultView } from '../views/task-result'
import { TaskReviewView } from '../views/task-review'

const mockSession: Session = {
  user: { id: 'user-1', account: 'demo@easyfill.local', displayName: '演示用户' },
  authenticatedAt: '2026-08-17T00:00:00.000Z',
  expiresAt: '2026-08-18T00:00:00.000Z'
}

const profileSource = {
  sourceId: 'source-profile',
  fileName: '个人信息.xlsx',
  location: { sheet: '个人信息', range: 'B4:B8' },
  excerpt: '联系电话：13800000000'
}

const reviewTask: FillTaskState = {
  taskId: 'task-review',
  userId: 'user-1',
  name: '奖学金申请',
  taskType: 'form_fill',
  status: 'awaiting_user_input',
  providerBinding: {
    providerId: 'mock',
    modelId: 'mock-v1',
    adapterVersion: '1.0.0',
    capabilityVersion: 'direct-context-v1'
  },
  originalFileName: '奖学金申请.xlsx',
  progress: 68,
  steps: [{ id: 'human-review', label: '等待人工处理', status: 'running' }],
  decisions: [
    {
      fieldId: 'field-phone',
      label: '联系电话',
      required: true,
      status: 'Conflict',
      candidates: [
        { value: '13800000000', sources: [profileSource], confidence: 0.92 },
        {
          value: '13900000000',
          sources: [
            {
              sourceId: 'source-resume',
              fileName: '个人简历.docx',
              location: { section: '基本信息' },
              excerpt: '联系电话：13900000000'
            }
          ],
          confidence: 0.88
        }
      ],
      alternatives: [
        { value: '13800000000', sources: [profileSource] },
        {
          value: '13900000000',
          sources: [
            {
              sourceId: 'source-resume',
              fileName: '个人简历.docx',
              location: { section: '基本信息' }
            }
          ]
        }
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
      candidates: [{ value: '参与智能填表项目开发。', sources: [profileSource] }],
      sources: [profileSource],
      reason: '根据项目经历摘要',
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

describe('审核、结果与设置流程', () => {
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

  // 旧“模板选择 + 旧创建 API”与“Evidence 候选”两条流程用例已随直接上下文迁移退役：
  // 门禁分析流程由 views/task-create/index.test.tsx 覆盖，
  // 冲突候选不预选与来源追溯由 views/task-resolve/index.test.tsx 覆盖。
  // 本文件将在阶段 1 步骤 11 重组为现行业务分组。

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
      artifacts: [
        {
          artifactId: 'task-review-artifact-1',
          artifactType: 'output_excel',
          version: 1,
          fileName: '奖学金申请_已填写.xlsx',
          createdAt: '2026-08-17T00:00:00.000Z'
        }
      ],
      activities: [
        {
          activityId: 'task-review-activity-1',
          action: 'result_generated',
          summary: '已生成结果文件 v1',
          createdAt: '2026-08-17T00:00:00.000Z'
        }
      ],
      report: {
        taskId: 'task-review',
        recognized: 3,
        confirmed: 1,
        userConfirmed: 1,
        inferred: 1,
        missing: 0,
        risks: 1,
        completionRate: 100,
        sourceCoverageRate: 66.7,
        fields: reviewTask.decisions,
        issues: []
      }
    }
    apiMocks.tasks.get.mockResolvedValue(completedTask)
    apiMocks.tasks.export
      .mockRejectedValueOnce({ code: 'EXPORT_FILE_BUSY', message: '导出失败', retryable: true })
      .mockResolvedValueOnce('mock-export://task-review-artifact-1')

    renderView(<TaskResultView />, '/tasks/task-review/result', '/tasks/:taskId/result')
    await user.click(await screen.findByRole('button', { name: '导出结果 v1' }))
    expect(await screen.findByText('导出失败')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText(/导出完成/)).toBeInTheDocument()
    expect(apiMocks.tasks.export).toHaveBeenCalledTimes(2)
    expect(apiMocks.tasks.export).toHaveBeenCalledWith('task-review', 'task-review-artifact-1')
  })

  it('设置页只展示公开配置，并允许复制只读的本地存储位置', async () => {
    const user = userEvent.setup()
    apiMocks.system.copyText.mockResolvedValue(undefined)
    // 步骤 9 契约切换：诊断为存储统计字段；localDataPath 为 Main 派生的真实数据根。
    apiMocks.system.getDiagnostics.mockResolvedValue({
      databaseSizeBytes: 8_912_896,
      taskCount: 2,
      libraryEntryCount: 1,
      storageBytes: 12_646_400,
      schemaVersion: 'sqlite-v1',
      checkedAt: '2026-08-17T00:00:00.000Z'
    })
    apiMocks.settings.get.mockResolvedValue({
      flaskBaseUrl: 'http://127.0.0.1:5000',
      localDataPath: '/Users/demo/Library/Application Support/EasyFill',
      autoCheckUpdates: true
    })
    apiMocks.provider.getStatus.mockResolvedValue({
      providerId: 'mock',
      displayName: 'Mock Provider',
      adapterVersion: '1.0.0',
      capabilityVersion: 'direct-context-v1',
      modelId: 'mock-v1',
      capabilities: {
        structuredOutput: true,
        textInput: true,
        imageInput: true,
        nativeFileInput: true,
        supportedMimeTypes: ['application/pdf'],
        maxFilesPerRequest: 8,
        maxFileBytes: 10_485_760,
        maxContext: 32_000,
        maxOutput: 4_000,
        contextUnit: 'token',
        supportsCancellation: true,
        supportsTemporaryFileDelete: true,
        authModes: ['api_key']
      },
      health: 'healthy',
      authStatus: 'valid',
      checkedAt: '2026-08-17T00:00:00.000Z'
    })

    renderView(<SettingsView />, '/settings', '/settings')
    expect(await screen.findByRole('textbox', { name: '服务器地址' })).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: /自动检查应用更新/ })).toBeChecked()
    const localDataPathField = screen.getByRole('textbox', { name: '本地存储位置' })
    expect(localDataPathField).toHaveAttribute('readonly')
    expect(localDataPathField).toHaveValue('/Users/demo/Library/Application Support/EasyFill')
    await user.click(screen.getByRole('button', { name: '复制本地存储位置' }))
    expect(apiMocks.system.copyText).toHaveBeenCalledWith(
      '/Users/demo/Library/Application Support/EasyFill'
    )
    expect(screen.getByText('已复制')).toBeInTheDocument()
    expect(screen.queryByLabelText(/Key|Token|密码/)).not.toBeInTheDocument()
  })
})
