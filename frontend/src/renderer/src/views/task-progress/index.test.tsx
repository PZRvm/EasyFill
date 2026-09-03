// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FillTaskState } from '@shared/contracts/task'
import { StyleProvider } from '../../app/providers/StyleProvider'

const apiMocks = vi.hoisted(() => ({
  handleApiError: vi.fn((error: unknown) => error),
  tasks: {
    get: vi.fn()
  },
  // 阶段 5 步骤 10：进度页读取一次设置（连接模式）供填表 Mock 分析提示；
  // 缺省 mock 模式，测试内可按需覆盖返回值。
  settings: {
    get: vi.fn().mockResolvedValue({
      flaskBaseUrl: 'http://127.0.0.1:5000',
      backendConnection: 'mock',
      localDataPath: '/mock/EasyFill',
      autoCheckUpdates: true
    })
  }
}))

// 视图级测试只替换类型化 Renderer Service，不接触文件系统或任意 IPC Channel。
vi.mock('../../services/easyfill-api', () => ({ easyfillApi: apiMocks }))
vi.mock('../../app/providers/session-context', () => ({
  useSession: () => ({ handleApiError: apiMocks.handleApiError })
}))

import { TaskProgressView } from './index'
import { AnalysisProgressPanel } from './components/AnalysisProgressPanel'

const directTask: FillTaskState = {
  taskId: 'task-direct',
  userId: 'user-1',
  name: '奖学金申请',
  taskType: 'form_fill',
  status: 'analyzing',
  providerBinding: {
    providerId: 'mock',
    modelId: 'direct-mock-v1',
    adapterVersion: '1.0.0',
    capabilityVersion: 'direct-context-v1'
  },
  originalFileName: '申请表.xlsx',
  progress: 56,
  steps: [
    { id: 'prepare-files', label: '旧文件标签', status: 'completed' },
    { id: 'check-capacity', label: '旧容量标签', status: 'completed' },
    { id: 'submit-batch', label: '旧提交标签', status: 'completed' },
    { id: 'direct-analysis', label: '旧分析标签', status: 'running' },
    { id: 'validate-output', label: '旧校验标签', status: 'pending' },
    { id: 'human-review', label: '旧人工标签', status: 'pending' }
  ],
  decisions: [],
  validationIssues: [],
  createdAt: '2026-08-17T00:00:00.000Z',
  updatedAt: '2026-08-17T01:00:00.000Z'
}

// 生成任务快照：步骤 id/label 与 analysis-mock-engine 的生成四步序列一致，
// 步骤状态由 Main 推进，Renderer 只渲染。
const generationTask: FillTaskState = {
  taskId: 'task-generate',
  userId: 'user-1',
  name: '个人小结生成',
  taskType: 'generate',
  status: 'analyzing',
  prompt: '请汇总两份材料生成个人小结',
  providerBinding: {
    providerId: 'mock',
    modelId: 'direct-mock-v1',
    adapterVersion: '1.0.0',
    capabilityVersion: 'direct-context-v1'
  },
  sourceFiles: [
    {
      id: 'file-profile',
      taskId: 'task-generate',
      role: 'source',
      sourceId: 'source-1',
      fileName: '个人简历.docx',
      extension: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 2048,
      contentHash: 'hash-profile',
      status: 'ready'
    },
    {
      id: 'file-transcript',
      taskId: 'task-generate',
      role: 'source',
      sourceId: 'source-2',
      fileName: '成绩单.pdf',
      extension: '.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 4096,
      contentHash: 'hash-transcript',
      status: 'ready'
    }
  ],
  progress: 70,
  steps: [
    { id: 'adapt-inputs', label: '适配来源材料', status: 'completed' },
    { id: 'check-capacity', label: '复核上下文容量', status: 'completed' },
    { id: 'generate-output', label: '执行内容生成', status: 'running' },
    { id: 'register-artifacts', label: '登记生成产物', status: 'pending' }
  ],
  decisions: [],
  validationIssues: [],
  createdAt: '2026-09-02T00:00:00.000Z',
  updatedAt: '2026-09-02T01:00:00.000Z'
}

describe('阶段 1 直接分析进度', () => {
  // 项目未开启 vitest globals，RTL 自动清理不生效，测试间需显式卸载避免查询串染。
  afterEach(() => cleanup())

  it('固定呈现直接上下文六步骤，不透传旧步骤文案', () => {
    const { container } = render(
      <StyleProvider>
        <AnalysisProgressPanel task={directTask} onContinue={() => undefined} />
      </StyleProvider>
    )

    for (const label of [
      '文件准备',
      '容量复核',
      '整批提交',
      '直接模型分析',
      '结构化输出校验',
      '等待人工处理'
    ]) {
      expect(screen.getByText(label)).toBeInTheDocument()
    }
    expect(container.textContent).not.toContain('旧分析标签')
    expect(container.textContent).not.toContain(`${'检'}${'索'}`)
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '56')
  })
})

// ===== 阶段 5 步骤 10：real 模式填表 Mock 分析提示 =====
describe('real 模式填表分析提示', () => {
  afterEach(() => cleanup())

  it('real 模式填表任务显式提示仍为 Mock 分析，阶段 6 接入真实分析', () => {
    render(
      <StyleProvider>
        <AnalysisProgressPanel
          task={directTask}
          backendConnection="real"
          onContinue={() => undefined}
        />
      </StyleProvider>
    )
    expect(
      screen.getByText(
        '当前为真实后端模式：本填表任务的分析结果仍由本地 Mock 引擎生成，真实填表分析将在阶段 6 接入。'
      )
    ).toBeInTheDocument()
  })

  it('mock 模式与生成任务不出现该提示', () => {
    const { container } = render(
      <StyleProvider>
        <AnalysisProgressPanel task={directTask} onContinue={() => undefined} />
      </StyleProvider>
    )
    expect(container.textContent).not.toContain('阶段 6')

    const generationRender = render(
      <StyleProvider>
        <AnalysisProgressPanel
          task={generationTask}
          backendConnection="real"
          onContinue={() => undefined}
        />
      </StyleProvider>
    )
    expect(generationRender.container.textContent).not.toContain('阶段 6')
  })
})

// ===== 阶段 4 步骤 8：生成任务进度（四步序列与文案分叉）=====
describe('生成任务进度面板', () => {
  afterEach(() => cleanup())

  it('按生成四步序列渲染，不出现填表六步与目标表表述', () => {
    const { container } = render(
      <StyleProvider>
        <AnalysisProgressPanel task={generationTask} onContinue={() => undefined} />
      </StyleProvider>
    )

    // 生成四步（引擎 initialGenerationSteps 口径）。
    for (const label of ['适配来源材料', '复核上下文容量', '执行内容生成', '登记生成产物']) {
      expect(screen.getByText(label)).toBeInTheDocument()
    }
    // 填表六步文案不得出现在生成形态。
    for (const label of [
      '文件准备',
      '整批提交',
      '直接模型分析',
      '结构化输出校验',
      '等待人工处理'
    ]) {
      expect(screen.queryByText(label)).not.toBeInTheDocument()
    }
    // 生成任务不出现目标表 / Form Schema 表述；进度条语义切换为生成口径。
    expect(container.textContent).not.toContain('目标表')
    expect(container.textContent).not.toContain('Form Schema')
    expect(screen.getByRole('progressbar', { name: '任务生成进度' })).toHaveAttribute(
      'aria-valuenow',
      '70'
    )
    // 步骤状态来自 Main 快照：生成执行中、产物登记待开始。
    expect(screen.getAllByText('已完成').length).toBeGreaterThanOrEqual(2)
    expect(screen.getAllByText('正在处理').length).toBe(1)
  })

  it('完成后文案指向 Markdown 结果页，草稿文案只提来源材料与提示词', () => {
    const completedGeneration: FillTaskState = {
      ...generationTask,
      status: 'completed',
      progress: 100,
      steps: generationTask.steps.map((step) => ({ ...step, status: 'completed' }))
    }
    const { container } = render(
      <StyleProvider>
        <AnalysisProgressPanel task={completedGeneration} onContinue={() => undefined} />
      </StyleProvider>
    )

    expect(screen.getByText('任务结果已生成')).toBeInTheDocument()
    expect(
      screen.getByText('进入结果页查看 Markdown 生成结果，可预览、复制正文或导出 .md 文件。')
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '查看结果' })).toBeInTheDocument()
    expect(container.textContent).not.toContain('校验报告')

    const draftGeneration: FillTaskState = {
      ...generationTask,
      status: 'draft',
      progress: 0,
      steps: generationTask.steps.map((step) => ({ ...step, status: 'pending' }))
    }
    const draftRender = render(
      <StyleProvider>
        <AnalysisProgressPanel task={draftGeneration} onContinue={() => undefined} />
      </StyleProvider>
    )
    expect(draftRender.getByText('任务需要补充材料')).toBeInTheDocument()
    expect(
      draftRender.getByText('返回任务配置页，确认来源材料和任务提示词后再开始生成。')
    ).toBeInTheDocument()
    expect(draftRender.container.textContent).not.toContain('目标表')
  })
})

describe('生成任务进度页（视图级）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.tasks.get.mockResolvedValue(generationTask)
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('渲染生成四步与来源材料摘要，不出现目标表表述或 undefined', async () => {
    const { container } = render(
      <StyleProvider>
        <MemoryRouter initialEntries={['/tasks/task-generate/progress']}>
          <Routes>
            <Route path="/tasks/:taskId/progress" element={<TaskProgressView />} />
            <Route path="/tasks/:taskId/result" element={<p>结果页</p>} />
            <Route path="/tasks" element={<p>任务列表</p>} />
          </Routes>
        </MemoryRouter>
      </StyleProvider>
    )

    expect(await screen.findByText('适配来源材料')).toBeInTheDocument()
    expect(screen.getByText('复核上下文容量')).toBeInTheDocument()
    expect(screen.getByText('执行内容生成')).toBeInTheDocument()
    expect(screen.getByText('登记生成产物')).toBeInTheDocument()

    // 生成任务没有目标表：摘要只描述来源材料，不得出现 undefined 兜底。
    expect(screen.getByText(/2 份来源材料/)).toBeInTheDocument()
    expect(container.textContent).not.toContain('undefined')
    expect(container.textContent).not.toContain('目标表')

    await waitFor(() => {
      expect(apiMocks.tasks.get).toHaveBeenCalledWith('task-generate')
    })
  })
})
