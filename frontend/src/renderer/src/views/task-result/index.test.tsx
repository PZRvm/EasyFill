// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  FieldDecision,
  FillTaskState,
  TaskVersionDetail,
  TaskVersionSummary
} from '@shared/contracts/task'
import { StyleProvider } from '../../app/providers/StyleProvider'

const apiMocks = vi.hoisted(() => ({
  handleApiError: vi.fn((error: unknown) => error),
  tasks: {
    get: vi.fn(),
    export: vi.fn(),
    reopenReview: vi.fn(),
    readArtifactContent: vi.fn(),
    // 阶段 8 步骤 5：Excel 预览 Tab 消费 readOutputPreview（Main 读回输出产物矩阵）。
    readOutputPreview: vi.fn(),
    startRerun: vi.fn(),
    // 阶段 8 步骤 6：历史版本查询（listVersions/getVersionDetail，只读）+ 写型 IPC
    // 的负向哨兵（版本查看/对比全程必须零调用）。
    listVersions: vi.fn(),
    getVersionDetail: vi.fn(),
    submitReview: vi.fn(),
    confirm: vi.fn()
  },
  system: { copyText: vi.fn() },
  settings: {
    get: vi.fn().mockResolvedValue({
      localDataPath: '/mock/EasyFill',
      flaskBaseUrl: '',
      autoCheckUpdates: false
    })
  }
}))

// 页面测试只替换类型化 Renderer Service，不接触文件系统或任意 IPC Channel。
vi.mock('../../services/easyfill-api', () => ({ easyfillApi: apiMocks }))
vi.mock('../../app/providers/session-context', () => ({
  useSession: () => ({ handleApiError: apiMocks.handleApiError })
}))

import { TaskResultView } from './index'

const profileSource = {
  sourceId: 'source-profile',
  fileName: '个人信息.xlsx',
  location: { sheet: '个人信息', range: 'B4:B8' },
  excerpt: '姓名：张明远'
}

const decisions: FieldDecision[] = [
  {
    fieldId: 'field-name',
    label: '申请人姓名',
    required: true,
    status: 'Confirmed',
    candidates: [{ value: '张明远', sources: [profileSource] }],
    proposedValue: '张明远',
    sources: [profileSource],
    finalValue: '张明远',
    selectedCandidateIndex: 0,
    userModified: false,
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

const completedTask: FillTaskState = {
  taskId: 'task-completed',
  userId: 'user-1',
  name: '奖学金申请',
  taskType: 'form_fill',
  status: 'completed',
  providerBinding: {
    providerId: 'mock',
    modelId: 'direct-mock-v1',
    adapterVersion: '1.0.0',
    capabilityVersion: 'direct-context-v1'
  },
  originalFileName: '奖学金申请.xlsx',
  progress: 100,
  steps: [{ id: 'human-review', label: '等待人工处理', status: 'completed' }],
  decisions,
  validationIssues: [],
  outputFileName: '奖学金申请_已填写_v2.xlsx',
  artifacts: [
    {
      artifactId: 'task-completed-artifact-1',
      artifactType: 'output_excel',
      version: 1,
      fileName: '奖学金申请_已填写.xlsx',
      createdAt: '2026-09-01T01:00:00.000Z'
    },
    {
      artifactId: 'task-completed-artifact-2',
      artifactType: 'output_excel',
      version: 2,
      fileName: '奖学金申请_已填写_v2.xlsx',
      createdAt: '2026-09-01T02:00:00.000Z'
    }
  ],
  activities: [
    {
      activityId: 'task-completed-activity-1',
      action: 'result_generated',
      summary: '已生成结果文件 v1',
      createdAt: '2026-09-01T01:00:00.000Z'
    },
    {
      activityId: 'task-completed-activity-2',
      action: 'result_generated',
      summary: '已生成结果文件 v2',
      createdAt: '2026-09-01T02:00:00.000Z'
    }
  ],
  report: {
    taskId: 'task-completed',
    analysisVersion: 1,
    sourceFiles: [{ sourceId: 'source-1', fileName: '来源材料.pdf', contentHash: 'hash-source-1' }],
    providerBinding: {
      providerId: 'mock',
      modelId: 'mock-model',
      adapterVersion: '1.0.0'
    },
    recognized: 2,
    suggested: 1,
    userModified: 1,
    inferred: 0,
    missing: 1,
    conflicts: 0,
    risks: 1,
    completionRate: 50,
    sourceCoverageRate: 50,
    fields: decisions,
    issues: []
  },
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T02:00:00.000Z'
}

function renderResultView(): void {
  render(
    <StyleProvider>
      <MemoryRouter initialEntries={['/tasks/task-completed/result']}>
        <Routes>
          <Route path="/tasks/:taskId/result" element={<TaskResultView />} />
          <Route path="/tasks/:taskId/review" element={<p>审核页</p>} />
          {/* completed 重跑入口经 startRerun 回 draft，按共享状态路由进入创建页编辑态。 */}
          <Route path="/tasks/new" element={<p>创建页编辑态</p>} />
          <Route path="/tasks" element={<p>任务列表</p>} />
        </Routes>
      </MemoryRouter>
    </StyleProvider>
  )
}

describe('任务结果与产物导出', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.tasks.get.mockResolvedValue(completedTask)
  })

  afterEach(() => cleanup())

  it('展示来源覆盖率、版本清单和产物说明，不提供知识回写', async () => {
    renderResultView()

    expect(await screen.findByText('来源覆盖率')).toBeInTheDocument()
    // 完成率与来源覆盖率同为 50%，两份指标并列呈现。
    expect(screen.getAllByText('50%')).toHaveLength(2)
    // 预览区块继续呈现字段明细与最终值，迁移不回归报告展示。
    expect(screen.getByText('结果预览')).toBeInTheDocument()
    expect(screen.getByText('申请人姓名')).toBeInTheDocument()
    expect(screen.getByText(/当前结果版本 v2/)).toBeInTheDocument()
    expect(screen.getByRole('radiogroup', { name: '选择导出的结果版本' })).toBeInTheDocument()
    expect(screen.getByLabelText('导出版本 v2 奖学金申请_已填写_v2.xlsx')).toBeChecked()
    expect(screen.getByText(/导出所选版本已保存的文件副本/)).toBeInTheDocument()
    expect(screen.queryByText(/Mock 说明|真实已填写文件副本/)).not.toBeInTheDocument()
    // 旧知识回写面板已删除，页面不再出现任何回写入口。
    expect(screen.queryByText(/回写/)).not.toBeInTheDocument()
    expect(apiMocks.tasks.export).not.toHaveBeenCalled()
  })

  it('展示历史产物按保存文件导出，不读取当前连接设置', async () => {
    renderResultView()

    expect(await screen.findByText(/导出所选版本已保存的文件副本/)).toBeInTheDocument()
    expect(screen.getByText('结果文件已登记')).toBeInTheDocument()
    expect(screen.queryByText(/真实已填写文件副本/)).not.toBeInTheDocument()
    expect(apiMocks.settings.get).not.toHaveBeenCalled()
  })

  it('任务当前绑定变化时，报告仍展示原版本保存的模型四元组', async () => {
    apiMocks.tasks.get.mockResolvedValue({
      ...completedTask,
      providerBinding: {
        providerId: 'bailian',
        modelId: 'qwen3.8-flash',
        adapterVersion: '2.0.0',
        capabilityVersion: 'current-capability'
      }
    })
    renderResultView()

    const context = await screen.findByRole('region', { name: '分析上下文' })
    expect(within(context).getByText('mock')).toBeInTheDocument()
    expect(within(context).getByText('mock-model')).toBeInTheDocument()
    expect(within(context).getByText('1.0.0')).toBeInTheDocument()
    expect(within(context).queryByText('qwen3.8-flash')).not.toBeInTheDocument()
    expect(screen.getByLabelText('导出版本 v1 奖学金申请_已填写.xlsx')).toBeInTheDocument()
  })

  it('完成任务缺少主产物时不显示成功或提供导出', async () => {
    apiMocks.tasks.get.mockResolvedValue({ ...completedTask, artifacts: [] })
    renderResultView()

    expect(
      await screen.findByText('未找到可用的结果产物，请返回任务列表检查任务。')
    ).toBeInTheDocument()
    expect(screen.queryByText('结果文件已登记')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /导出结果/ })).not.toBeInTheDocument()
    expect(apiMocks.tasks.export).not.toHaveBeenCalled()
  })

  it('导出未返回有效保存引用时显示可重试错误', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.export.mockResolvedValueOnce('')
    renderResultView()

    await user.click(await screen.findByRole('button', { name: '导出结果 v2' }))
    expect(await screen.findByText('未收到文件保存结果，请重试导出。')).toBeInTheDocument()
    expect(screen.queryByText(/导出完成/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeEnabled()
  })

  it('默认导出最新版本，切换版本后按所选 artifactId 导出', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.export.mockResolvedValue('mock-export://task-completed-artifact-2')
    renderResultView()

    await user.click(await screen.findByRole('button', { name: '导出结果 v2' }))
    await waitFor(() => {
      expect(apiMocks.tasks.export).toHaveBeenCalledWith(
        'task-completed',
        'task-completed-artifact-2'
      )
    })
    expect(await screen.findByText(/导出完成/)).toBeInTheDocument()
    expect(screen.getByText(/文件已保存到您选择的位置/)).toBeInTheDocument()

    await user.click(screen.getByLabelText('导出版本 v1 奖学金申请_已填写.xlsx'))
    await user.click(screen.getByRole('button', { name: '导出结果 v1' }))
    await waitFor(() => {
      expect(apiMocks.tasks.export).toHaveBeenCalledWith(
        'task-completed',
        'task-completed-artifact-1'
      )
    })
  })

  it('非法产物 ID 返回统一错误面板，重试后可恢复', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.export
      .mockRejectedValueOnce({
        code: 'TASK_ARTIFACT_NOT_FOUND',
        message: '产物不存在或不属于当前任务',
        retryable: false
      })
      .mockResolvedValueOnce('mock-export://task-completed-artifact-2')
    renderResultView()

    await user.click(await screen.findByRole('button', { name: '导出结果 v2' }))
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('产物不存在或不属于当前任务')).toBeInTheDocument()
    expect(apiMocks.tasks.export).toHaveBeenCalledTimes(1)
  })

  it('返回审核调用固定 API 并进入当前任务审核路由', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.reopenReview.mockResolvedValue({
      ...completedTask,
      status: 'awaiting_confirmation'
    })
    renderResultView()

    await user.click(await screen.findByRole('button', { name: '返回审核并生成新版本' }))
    expect(apiMocks.tasks.reopenReview).toHaveBeenCalledWith('task-completed')
    expect(await screen.findByText('审核页')).toBeInTheDocument()
  })

  it('返回审核失败时错误面板的重试再次调用返回审核而不是导出', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.reopenReview
      .mockRejectedValueOnce({
        code: 'TASK_STATE_CONFLICT',
        message: '任务状态不匹配，无法返回审核',
        retryable: true
      })
      .mockResolvedValueOnce({
        ...completedTask,
        status: 'awaiting_confirmation'
      })
    renderResultView()

    await user.click(await screen.findByRole('button', { name: '返回审核并生成新版本' }))
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('任务状态不匹配，无法返回审核')).toBeInTheDocument()

    // 错误来自返回审核，重试必须回到返回审核操作本身，不得误触发导出。
    await user.click(within(alert).getByRole('button', { name: '重试' }))
    expect(apiMocks.tasks.reopenReview).toHaveBeenCalledTimes(2)
    expect(apiMocks.tasks.export).not.toHaveBeenCalled()
    expect(await screen.findByText('审核页')).toBeInTheDocument()
  })

  it('导出成功但快照刷新失败时保留成功提示且不出现导出错误面板', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.export.mockResolvedValue('mock-export://task-completed-artifact-2')
    // 首次读取用于页面加载，导出后的快照刷新改为失败，验证错误不被计入导出结果。
    apiMocks.tasks.get.mockResolvedValueOnce(completedTask).mockRejectedValueOnce({
      code: 'TASK_READ_FAILED',
      message: '读取任务快照失败',
      retryable: true
    })
    renderResultView()

    await user.click(await screen.findByRole('button', { name: '导出结果 v2' }))
    expect(await screen.findByText(/导出完成/)).toBeInTheDocument()
    // 等到快照刷新已执行并失败后，页面仍不应出现错误面板，旧快照继续支撑展示。
    await waitFor(() => {
      expect(apiMocks.tasks.get).toHaveBeenCalledTimes(2)
    })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('结果预览')).toBeInTheDocument()
  })

  // 真实链路产物清单【阶段 7 步骤 7】：real 确认链路登记 original_excel（原始模板
  // 副本）+ output_excel + report 三类行——导出面板只列结果类产物（output_excel 与
  // report），原始模板不进入"结果版本"单选；默认选中主产物（output_excel）最新行。
  it('导出面板渲染真实 output_excel 与 report 行，原始模板行不混入且默认选中最新已填写文件', async () => {
    apiMocks.tasks.get.mockResolvedValue({
      ...completedTask,
      artifacts: [
        {
          artifactId: 'task-completed-original-1',
          artifactType: 'original_excel',
          version: 3,
          fileName: '奖学金申请.xlsx',
          createdAt: '2026-09-01T00:30:00.000Z'
        },
        {
          artifactId: 'task-completed-artifact-1',
          artifactType: 'output_excel',
          version: 1,
          fileName: '奖学金申请_已填写.xlsx',
          createdAt: '2026-09-01T01:00:00.000Z'
        },
        {
          artifactId: 'task-completed-report-1',
          artifactType: 'report',
          version: 1,
          fileName: '奖学金申请_报告.json',
          createdAt: '2026-09-01T01:00:01.000Z'
        },
        {
          artifactId: 'task-completed-artifact-2',
          artifactType: 'output_excel',
          version: 2,
          fileName: '奖学金申请_已填写_v2.xlsx',
          createdAt: '2026-09-01T02:00:00.000Z'
        },
        {
          artifactId: 'task-completed-report-2',
          artifactType: 'report',
          version: 2,
          fileName: '奖学金申请_报告_v2.json',
          createdAt: '2026-09-01T02:00:01.000Z'
        }
      ]
    })
    renderResultView()

    // output_excel 与 report 行均进入版本清单（真实产物可查可选）。
    expect(await screen.findByLabelText('导出版本 v1 奖学金申请_已填写.xlsx')).toBeInTheDocument()
    expect(screen.getByLabelText('导出版本 v1 奖学金申请_报告.json')).toBeInTheDocument()
    expect(screen.getByLabelText('导出版本 v2 奖学金申请_已填写_v2.xlsx')).toBeInTheDocument()
    expect(screen.getByLabelText('导出版本 v2 奖学金申请_报告_v2.json')).toBeInTheDocument()
    // 原始模板（original_excel）不是结果版本：不出现在单选组，也不可被选中。
    const radiogroup = screen.getByRole('radiogroup', { name: '选择导出的结果版本' })
    expect(within(radiogroup).queryByLabelText(/奖学金申请\.xlsx$/)).not.toBeInTheDocument()
    // 默认选中主产物最新行（output_excel v2）——report 登记在后但不得抢占默认导出。
    expect(screen.getByLabelText('导出版本 v2 奖学金申请_已填写_v2.xlsx')).toBeChecked()
    expect(screen.getByRole('button', { name: '导出结果 v2' })).toBeInTheDocument()
  })

  // completed 填表任务的重跑入口【阶段 7 步骤 7，阶段 6 偏离⑪收口】：real 链路确认
  // 收口 completed 后，"直接重跑"经 startRerun 回 draft 编辑态，进入创建页 resume
  // 形态改文件集/提示词后派生新版本完整重跑。
  it('已完成填表任务提供重新执行入口：点击调用 startRerun 并进入创建页编辑态', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.startRerun.mockResolvedValue({
      ...completedTask,
      status: 'draft',
      progress: 0,
      report: undefined
    })
    renderResultView()

    await user.click(await screen.findByRole('button', { name: '重新执行' }))
    expect(apiMocks.tasks.startRerun).toHaveBeenCalledWith('task-completed')
    expect(await screen.findByText('创建页编辑态')).toBeInTheDocument()
  })

  it('重新执行失败时错误面板的重试再次调用 startRerun 而不是导出或返回审核', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.startRerun
      .mockRejectedValueOnce({
        code: 'TASK_NOT_RERUNNABLE',
        message: '只有已完成或失败的任务可以重新执行',
        retryable: true
      })
      .mockResolvedValueOnce({
        ...completedTask,
        status: 'draft',
        progress: 0,
        report: undefined
      })
    renderResultView()

    await user.click(await screen.findByRole('button', { name: '重新执行' }))
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('只有已完成或失败的任务可以重新执行')).toBeInTheDocument()

    // 重试必须回到 startRerun 操作本身，不得误触导出或返回审核。
    await user.click(within(alert).getByRole('button', { name: '重试' }))
    expect(apiMocks.tasks.startRerun).toHaveBeenCalledTimes(2)
    expect(apiMocks.tasks.export).not.toHaveBeenCalled()
    expect(apiMocks.tasks.reopenReview).not.toHaveBeenCalled()
    expect(await screen.findByText('创建页编辑态')).toBeInTheDocument()
  })
})

// ===== 阶段 8 步骤 5：结果页报告与预览增强 =====
// 统计全指标渲染一致性、校验问题五类面板与字段定位联动、Excel 预览读真实输出产物
//（成功矩阵/失败降级）、Provider 四元组与来源清单哈希短显、旧字段名消费点清零。
describe('结果页报告与预览增强（阶段 8 步骤 5）', () => {
  const matrixPreview = {
    fileName: '奖学金申请_已填写_v2.xlsx',
    sheetName: '申请表',
    rows: [
      ['', '姓名*', '联系电话'],
      ['', '张明远', '13800000000']
    ],
    truncated: false,
    mergedRegionCount: 2
  }

  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.tasks.get.mockResolvedValue(completedTask)
    apiMocks.tasks.readOutputPreview.mockResolvedValue(matrixPreview)
  })

  afterEach(() => cleanup())

  it('统计区渲染报告全指标：七项计数与两项比率逐项与报告夹具一致，旧合并口径清零', async () => {
    renderResultView()

    // 两项比率沿用既有断言口径（两个 50% 并列）。
    expect(await screen.findByText('来源覆盖率')).toBeInTheDocument()
    expect(screen.getAllByText('50%')).toHaveLength(2)

    // 七项计数与 completedTask.report 一一对应（recognized 2 / suggested 1 /
    // userModified 1 / inferred 0 / missing 1 / conflicts 0 / risks 1）。
    const counts = screen.getByLabelText('报告计数')
    const items = Array.from(counts.querySelectorAll('li'))
    expect(items).toHaveLength(7)
    const expected: Array<[string, string]> = [
      ['识别字段', '2'],
      ['建议被采纳', '1'],
      ['人工修改', '1'],
      ['AI 推断', '0'],
      ['缺失字段', '1'],
      ['冲突字段', '0'],
      ['校验风险', '1']
    ]
    for (const [label, value] of expected) {
      const item = items.find(
        (li) => li.querySelector('.result-metrics__count-label')?.textContent === label
      )
      expect(item).toBeDefined()
      expect(item?.querySelector('.result-metrics__count-value')).toHaveTextContent(value)
    }

    // 旧四格合并口径（已确认字段 / AI 推断与缺失合并项）不再出现。
    expect(screen.queryByText('已确认字段')).not.toBeInTheDocument()
    expect(screen.queryByText('AI 推断 / 缺失')).not.toBeInTheDocument()
  })

  it('校验问题面板渲染五类徽标与计数，点击定位字段切到字段明细并高亮目标行', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.get.mockResolvedValue({
      ...completedTask,
      report: {
        ...completedTask.report!,
        issues: [
          {
            fieldId: 'field-note',
            type: 'format',
            severity: 'error',
            message: '联系电话格式不合法'
          },
          {
            fieldId: 'field-name',
            type: 'logic',
            severity: 'warning',
            message: '入学时间晚于毕业时间'
          }
        ]
      }
    })
    renderResultView()

    // 五类徽标中本夹具命中两类（format/logic），头部计数按错误/警告分列。
    expect(await screen.findByText('格式')).toBeInTheDocument()
    expect(screen.getByText('逻辑')).toBeInTheDocument()
    expect(screen.getByText('共 2 条：错误 1 · 警告 1')).toBeInTheDocument()
    // error 条目挂 danger 修饰类（severity 视觉区分）。
    expect(document.querySelector('.validation-issues__item--error')).not.toBeNull()

    // 先切到 Excel Tab，验证定位请求会切回字段明细并滚动定位。
    await user.click(screen.getByRole('tab', { name: 'Excel 预览' }))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    await user.click(screen.getByRole('button', { name: '定位字段 备注' }))
    expect(await screen.findByRole('tab', { name: '字段明细' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    const locatedRow = document.getElementById('result-field-field-note')
    expect(locatedRow).not.toBeNull()
    expect(locatedRow).toHaveClass('result-preview__field--located')
    // 定位行的候选/来源审计自动展开，方便对照。
    expect(locatedRow?.querySelector('details')?.hasAttribute('open')).toBe(true)
  })

  it('侧栏展示 Provider 四元组、来源文件清单哈希短显与分析版本', async () => {
    renderResultView()

    expect(await screen.findByRole('heading', { name: '分析上下文' })).toBeInTheDocument()
    // completedTask.report 的 Provider 四元组（capabilityVersion 未登记 → 如实标注）。
    expect(screen.getByText('mock')).toBeInTheDocument()
    expect(screen.getByText('mock-model')).toBeInTheDocument()
    expect(screen.getByText('1.0.0')).toBeInTheDocument()
    expect(screen.getByText('未登记')).toBeInTheDocument()
    // 分析版本取报告契约字段（analysisVersion 1）。
    expect(screen.getByText('v1')).toBeInTheDocument()
    // 来源文件清单：文件名 + contentHash 前 8 位短显（完整哈希不出现）。
    expect(screen.getByText('来源文件（1 份）')).toBeInTheDocument()
    expect(screen.getByText('来源材料.pdf')).toBeInTheDocument()
    expect(screen.getByText('hash-sou')).toBeInTheDocument()
    expect(screen.queryByText('hash-source-1')).not.toBeInTheDocument()
  })

  it('Excel 预览读取真实输出产物：按最新 output_excel 产物调用并渲染矩阵与合并区说明', async () => {
    const user = userEvent.setup()
    renderResultView()

    await user.click(await screen.findByRole('tab', { name: 'Excel 预览' }))
    await waitFor(() => {
      expect(apiMocks.tasks.readOutputPreview).toHaveBeenCalledWith(
        'task-completed',
        'task-completed-artifact-2'
      )
    })
    expect(await screen.findByText('文件：奖学金申请_已填写_v2.xlsx')).toBeInTheDocument()
    expect(
      screen.getByText('申请表', { selector: '.result-preview__sheet-name' })
    ).toBeInTheDocument()
    expect(screen.getByText('合并区域 2 个')).toBeInTheDocument()
    const matrix = screen.getByRole('table', { name: '输出文件预览矩阵' })
    expect(within(matrix).getByText('张明远')).toBeInTheDocument()
    expect(screen.queryByText(/预览已截断/)).not.toBeInTheDocument()
  })

  it('Excel 预览读取失败：错误态如实展示并以字段映射表降级（FILE_UNREADABLE 无重试按钮）', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.readOutputPreview.mockRejectedValue({
      code: 'FILE_UNREADABLE',
      message: '输出文件读取失败，可能已被移动或删除',
      retryable: false
    })
    renderResultView()

    await user.click(await screen.findByRole('tab', { name: 'Excel 预览' }))
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('输出文件读取失败，可能已被移动或删除')).toBeInTheDocument()
    expect(within(alert).queryByRole('button')).not.toBeInTheDocument()
    // 降级内容：既有字段映射表（写入结果列）可见。
    expect(screen.getByText(/以下降级为报告中的字段映射信息/)).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: '写入结果' })).toBeInTheDocument()
    expect(screen.getByText('张明远')).toBeInTheDocument()
  })
})

// ===== 阶段 4 步骤 8：生成任务结果页（Markdown 形态）=====
describe('生成任务结果页（Markdown 形态）', () => {
  const generationTask: FillTaskState = {
    taskId: 'task-generate',
    userId: 'user-1',
    name: '个人小结生成',
    taskType: 'generate',
    status: 'completed',
    // 生成任务必填提示词（服务层契约），快照读回时随活动版本携带。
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
    progress: 100,
    // 生成四步全部完成（引擎 initialGenerationSteps 口径）。
    steps: [
      { id: 'adapt-inputs', label: '适配来源材料', status: 'completed' },
      { id: 'check-capacity', label: '复核上下文容量', status: 'completed' },
      { id: 'generate-output', label: '执行内容生成', status: 'completed' },
      { id: 'register-artifacts', label: '登记生成产物', status: 'completed' }
    ],
    decisions: [],
    validationIssues: [],
    // 生成任务不产出填表 report（无 report/originalFileName/outputFileName）。
    artifacts: [
      {
        artifactId: 'task-generate-markdown-1',
        artifactType: 'markdown',
        version: 1,
        fileName: '生成结果-v1.md',
        createdAt: '2026-09-02T01:00:00.000Z'
      },
      {
        artifactId: 'task-generate-markdown-2',
        artifactType: 'markdown',
        version: 2,
        fileName: '生成结果-v2.md',
        createdAt: '2026-09-02T02:00:00.000Z'
      }
    ],
    activities: [
      {
        activityId: 'task-generate-activity-1',
        action: 'result_generated',
        summary: '已生成结果文件 v1',
        createdAt: '2026-09-02T01:00:00.000Z'
      },
      {
        activityId: 'task-generate-activity-2',
        action: 'result_generated',
        summary: '已生成结果文件 v2',
        createdAt: '2026-09-02T02:00:00.000Z'
      }
    ],
    createdAt: '2026-09-02T00:00:00.000Z',
    updatedAt: '2026-09-02T02:00:00.000Z'
  }

  async function renderGenerationResultView(): Promise<void> {
    render(
      <StyleProvider>
        <MemoryRouter initialEntries={['/tasks/task-generate/result']}>
          <Routes>
            <Route path="/tasks/:taskId/result" element={<TaskResultView />} />
            <Route path="/tasks/:taskId/review" element={<p>审核页</p>} />
            <Route path="/tasks" element={<p>任务列表</p>} />
          </Routes>
        </MemoryRouter>
      </StyleProvider>
    )
    // 任务读取与产物正文读取是两条链式异步 effect：jsdom 调度下 effect 外的
    // setState 偶发不提交（React 调度竞态）。在 act 内排空微/宏任务强制 flush
    // 待处理的渲染，保证后续断言确定性。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  // 正文按 artifactId 区分版本，验证切换预览读取的是对应版本正文。
  function mockArtifactContent(): void {
    apiMocks.tasks.readArtifactContent.mockImplementation((_taskId: string, artifactId: string) =>
      Promise.resolve(
        artifactId === 'task-generate-markdown-1'
          ? { text: '# 易填通生成结果\n\nv1 生成正文：第一版提示词产物。', truncated: false }
          : { text: '# 易填通生成结果\n\nv2 生成正文：第二版提示词产物。', truncated: false }
      )
    )
  }

  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.tasks.get.mockResolvedValue(generationTask)
    mockArtifactContent()
  })

  afterEach(() => cleanup())

  it('渲染 MarkdownPreview，不出现版本历史与任何填表专属区块', async () => {
    await renderGenerationResultView()

    // 生成形态主文案与 Markdown 预览。
    expect(await screen.findByText('生成结果')).toBeInTheDocument()
    expect(screen.getByText('Markdown 预览')).toBeInTheDocument()
    expect(screen.getByText(/v2 生成正文：第二版提示词产物/)).toBeInTheDocument()
    expect(screen.getByText(/2 份来源材料/)).toBeInTheDocument()
    expect(screen.getByText(/当前结果版本 v2/)).toBeInTheDocument()

    // 版本历史/操作记录板块已按用户反馈移除（2026-09-06）：版本切换由导出面板
    // 单选承接，旧版本按钮不得出现。
    expect(screen.queryByText('版本历史')).not.toBeInTheDocument()
    expect(screen.queryByText('操作记录')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: '查看版本 v1 生成结果-v1.md' })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: '查看版本 v2 生成结果-v2.md' })
    ).not.toBeInTheDocument()

    // 负向断言：填表专属区块（字段决策/结果指标/校验问题/Excel 导出语义）不得出现。
    expect(screen.queryByText('结果预览')).not.toBeInTheDocument()
    expect(screen.queryByText('字段明细')).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: '结果指标' })).not.toBeInTheDocument()
    expect(screen.queryByText('来源覆盖率')).not.toBeInTheDocument()
    expect(screen.queryByText('校验问题')).not.toBeInTheDocument()
    expect(screen.queryByText(/原始模板/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '返回审核并生成新版本' })).not.toBeInTheDocument()
    // 正文读取只按选中产物调用一次（默认最新版本）。
    expect(apiMocks.tasks.readArtifactContent).toHaveBeenCalledWith(
      'task-generate',
      'task-generate-markdown-2'
    )
    expect(apiMocks.tasks.reopenReview).not.toHaveBeenCalled()
  })

  it('truncated=true 时预览区显示截断提示', async () => {
    apiMocks.tasks.readArtifactContent.mockResolvedValue({
      text: '截断后的 v2 正文',
      truncated: true
    })
    await renderGenerationResultView()

    expect(await screen.findByText('截断后的 v2 正文')).toBeInTheDocument()
    expect(screen.getByText(/正文超过读取上限（1MB）/)).toBeInTheDocument()
    expect(screen.getByText(/导出 \.md 可获得完整文件/)).toBeInTheDocument()
  })

  it('复制正文经 system.copyText 白名单通道并给出成功反馈；失败时给出错误提示', async () => {
    const user = userEvent.setup()
    // 复制走 Main 侧 Electron clipboard（生产构建下 navigator.clipboard 被拒），
    // 测试断言白名单通道收到完整正文。
    apiMocks.system.copyText.mockResolvedValue(undefined)
    await renderGenerationResultView()

    // 正文加载完成前复制按钮禁用：先等正文渲染且按钮可用再触发复制。
    expect(await screen.findByText(/v2 生成正文：第二版提示词产物/)).toBeInTheDocument()
    const copyButton = await screen.findByRole('button', { name: '复制正文' })
    await waitFor(() => expect(copyButton).toBeEnabled())
    await user.click(copyButton)
    expect(apiMocks.system.copyText).toHaveBeenCalledWith(
      expect.stringContaining('v2 生成正文：第二版提示词产物')
    )
    expect(await screen.findByText('正文已复制到剪贴板。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '已复制' })).toBeInTheDocument()

    // 复制失败：错误提示说明原因并引导重试。
    apiMocks.system.copyText.mockRejectedValueOnce(new Error('clipboard denied'))
    await user.click(screen.getByRole('button', { name: '已复制' }))
    expect(await screen.findByText(/复制失败：剪贴板不可用或被拒绝/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '复制失败，请重试' })).toBeInTheDocument()
  })

  it('在导出面板选择旧版本切换预览：按其 artifactId 重新读取正文', async () => {
    await renderGenerationResultView()
    expect(await screen.findByText(/v2 生成正文/)).toBeInTheDocument()

    // 版本历史面板已移除：版本切换统一走导出面板单选。
    await userEvent.setup().click(screen.getByLabelText('导出版本 v1 生成结果-v1.md'))

    expect(await screen.findByText(/v1 生成正文：第一版提示词产物/)).toBeInTheDocument()
    expect(apiMocks.tasks.readArtifactContent).toHaveBeenLastCalledWith(
      'task-generate',
      'task-generate-markdown-1'
    )
    expect(screen.getByLabelText('导出版本 v1 生成结果-v1.md')).toBeChecked()
  })

  it('导出 .md 走既有 exportTask 链路并按当前选中版本传参', async () => {
    apiMocks.tasks.export.mockResolvedValue('export://task-generate-markdown-2')
    await renderGenerationResultView()

    await userEvent.setup().click(await screen.findByRole('button', { name: '导出 Markdown v2' }))
    await waitFor(() => {
      expect(apiMocks.tasks.export).toHaveBeenCalledWith(
        'task-generate',
        'task-generate-markdown-2'
      )
    })
    expect(await screen.findByText(/导出完成/)).toBeInTheDocument()
  })

  it('正文读取失败在预览区给出错误面板，重试后恢复展示', async () => {
    apiMocks.tasks.readArtifactContent
      .mockRejectedValueOnce({
        code: 'TASK_ARTIFACT_READ_FAILED',
        message: '产物正文文件读取失败，可能已被移动或删除',
        retryable: true
      })
      .mockResolvedValue({ text: '重试后的 v2 正文', truncated: false })
    await renderGenerationResultView()

    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('产物正文文件读取失败，可能已被移动或删除')).toBeInTheDocument()

    await userEvent.setup().click(within(alert).getByRole('button', { name: '重试' }))
    expect(await screen.findByText('重试后的 v2 正文')).toBeInTheDocument()
  })
})

// ===== 阶段 4 步骤 9：重新执行入口与终态视图（PRD §5.15）=====
// 入口门控【阶段 7 步骤 7 恢复 + 步骤 9 主会话裁决】：仅填表任务的 completed 终态
// 提供"重新执行"（REX-002 完整重跑入口、阶段 6 偏离⑪收口，正向用例见"填写审核与
// 结果形态"describe）；生成任务维持 2026-09-06 按用户反馈的移除状态（本 describe
// 以生成夹具锁定负向）。failed 终态不恢复——既有路径是进度页"重试失败阶段"
//（retry 回 draft → 创建页编辑）；执行中任务走恢复引导分支。编辑态实现：入口调用
// startRerun 后按共享状态路由（draft → /tasks/new?taskId=）交给创建页既有编辑能力；
// 失败终态与放弃编辑后的 draft 态旧产物仍只读可查。
describe('重新执行入口与终态视图', () => {
  // 与生成形态 describe 同源的 v1/v2 markdown 产物：跨版本全量读出（旧版本保留可查）。
  const markdownArtifacts = [
    {
      artifactId: 'task-rerun-markdown-1',
      artifactType: 'markdown' as const,
      version: 1,
      fileName: '生成结果-v1.md',
      createdAt: '2026-09-02T01:00:00.000Z'
    },
    {
      artifactId: 'task-rerun-markdown-2',
      artifactType: 'markdown' as const,
      version: 2,
      fileName: '生成结果-v2.md',
      createdAt: '2026-09-02T02:00:00.000Z'
    }
  ]

  // 生成任务基础快照：failed / draft 编辑态 / 执行中三个 fixture 共用同一文件集合。
  function createGenerationSnapshot(overrides: Partial<FillTaskState>): FillTaskState {
    return {
      taskId: 'task-rerun',
      userId: 'user-1',
      name: '个人小结生成',
      taskType: 'generate',
      status: 'completed',
      prompt: '请汇总两份材料生成个人小结',
      providerBinding: {
        providerId: 'mock',
        modelId: 'direct-mock-v1',
        adapterVersion: '1.0.0',
        capabilityVersion: 'direct-context-v1'
      },
      sourceFiles: [
        {
          id: 'file-resume',
          taskId: 'task-rerun',
          role: 'source',
          sourceId: 'source-1',
          fileName: '个人简历.docx',
          extension: '.docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          sizeBytes: 2048,
          contentHash: 'hash-resume',
          status: 'ready'
        }
      ],
      analysisVersion: 2,
      progress: 100,
      steps: [],
      decisions: [],
      validationIssues: [],
      artifacts: markdownArtifacts,
      activities: [],
      createdAt: '2026-09-02T00:00:00.000Z',
      updatedAt: '2026-09-02T02:00:00.000Z',
      ...overrides
    }
  }

  async function renderRerunResultView(): Promise<void> {
    render(
      <StyleProvider>
        <MemoryRouter initialEntries={['/tasks/task-rerun/result']}>
          <Routes>
            <Route path="/tasks/:taskId/result" element={<TaskResultView />} />
            {/* startRerun 后按共享状态路由进入创建页编辑态（draft → /tasks/new?taskId=）。 */}
            <Route path="/tasks/new" element={<p>创建页编辑态</p>} />
            <Route path="/tasks/:taskId/progress" element={<p>进度页</p>} />
            <Route path="/tasks" element={<p>任务列表</p>} />
          </Routes>
        </MemoryRouter>
      </StyleProvider>
    )
    // 与生成形态 describe 同因：jsdom 下排空微任务，保证链式 effect 的渲染落定。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.tasks.readArtifactContent.mockResolvedValue({
      text: '# 旧版本正文',
      truncated: false
    })
  })

  afterEach(() => cleanup())

  it('已完成生成任务不提供重新执行入口（用户反馈移除维持；填表专属恢复见上组用例）', async () => {
    apiMocks.tasks.get.mockResolvedValue(createGenerationSnapshot({ status: 'completed' }))
    await renderRerunResultView()

    // 重新执行入口的阶段 7 裁决【主会话，步骤 9】：仅填表任务恢复（REX-002 完整
    // 重跑入口，偏离⑪收口）；生成任务维持 2026-09-06 按用户反馈的移除状态
    //（generation-flow E2E 同口径锁定），不因填表侧恢复而连带回归。
    expect(screen.queryByRole('button', { name: '重新执行' })).not.toBeInTheDocument()
    expect(apiMocks.tasks.startRerun).not.toHaveBeenCalled()
    // 生成形态主操作不受影响：Markdown 正文与导出入口照常渲染。
    expect(await screen.findByText('旧版本正文')).toBeInTheDocument()
  })

  it('已失败任务如实展示失败原因与旧版本产物，不提供结果页重新执行入口', async () => {
    apiMocks.tasks.get.mockResolvedValue(
      createGenerationSnapshot({
        status: 'failed',
        progress: 60,
        error: {
          code: 'ANALYSIS_TIMEOUT',
          message: 'Mock 分析超时，请重试',
          retryable: true
        }
      })
    )
    await renderRerunResultView()

    // 失败终态如实展示任务级失败原因（§13：说明原因与下一步）。
    expect(screen.getByText('Mock 分析超时，请重试')).toBeInTheDocument()
    // failed 终态不恢复结果页入口：既有重跑路径是进度页"重试失败阶段"
    //（retry 回 draft → 创建页编辑 → 改输入新版本完整重跑，E2E 已覆盖）。
    expect(screen.queryByRole('button', { name: '重新执行' })).not.toBeInTheDocument()
    // 旧产物仍只读可查：正文经 Markdown 渲染（'# ' 标记消费为标题）。
    expect(await screen.findByText('旧版本正文')).toBeInTheDocument()
    expect(apiMocks.tasks.readArtifactContent).toHaveBeenCalledWith(
      'task-rerun',
      'task-rerun-markdown-2'
    )
    expect(apiMocks.tasks.startRerun).not.toHaveBeenCalled()
  })

  it('执行中任务不出现重新执行入口：维持恢复引导分支', async () => {
    apiMocks.tasks.get.mockResolvedValue(
      createGenerationSnapshot({ status: 'analyzing', progress: 40, artifacts: [] })
    )
    await renderRerunResultView()

    expect(await screen.findByText('任务尚未完成，请恢复到当前处理步骤。')).toBeInTheDocument()
    // 门控负向断言：执行中（analyzing）任务没有重新执行入口。
    expect(screen.queryByRole('button', { name: '重新执行' })).not.toBeInTheDocument()
    expect(apiMocks.tasks.startRerun).not.toHaveBeenCalled()
  })

  it('放弃编辑回到结果页（draft + 历史产物）：旧版本仍可查，可继续编辑', async () => {
    // startRerun 后任务处于 draft 编辑态且产物保留：创建页"放弃编辑"导航回本页。
    apiMocks.tasks.get.mockResolvedValue(createGenerationSnapshot({ status: 'draft', progress: 0 }))
    await renderRerunResultView()

    expect(await screen.findByText('重新执行编辑中')).toBeInTheDocument()
    // 旧版本产物只读可查：正文来自保留的历史产物（Markdown 渲染语义）。
    expect(await screen.findByText('旧版本正文')).toBeInTheDocument()

    // "继续编辑"按共享状态路由回到创建页编辑态，不触发任何状态变更请求。
    await userEvent.setup().click(screen.getByRole('button', { name: '继续编辑' }))
    expect(await screen.findByText('创建页编辑态')).toBeInTheDocument()
    expect(apiMocks.tasks.startRerun).not.toHaveBeenCalled()
  })
})

// ===== 阶段 4 步骤 10：结果页来源文件区与删除韧性（PRD §5.15 / §13）=====
// 结果页只读消费统一来源行（SourceFileRow）：资料库回链徽标、已删条目提示条、
// 副本缺失错误行三态按 tasks.get 快照注入断言；无来源文件时整块不渲染。
describe('结果页来源文件区与删除韧性', () => {
  // 三态来源文件：正常回链 / 条目已删 / 副本缺失（与创建页测试同口径的虚构演示数据）。
  const resilientSourceFiles = [
    {
      id: 'file-resume-linked',
      taskId: 'task-resilient',
      role: 'source' as const,
      sourceId: 'source-linked',
      libraryOrigin: { entryId: 'library-entry-live', entryName: '本科成绩单', deleted: false },
      fileName: '本科成绩单.pdf',
      extension: '.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 348_160,
      contentHash: 'sha256-demo-linked',
      status: 'ready' as const
    },
    {
      id: 'file-resume-deleted',
      taskId: 'task-resilient',
      role: 'source' as const,
      sourceId: 'source-deleted',
      libraryOrigin: { entryId: 'library-entry-gone', entryName: '获奖证书', deleted: true },
      fileName: '获奖证书.jpg',
      extension: '.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 1_204_736,
      contentHash: 'sha256-demo-deleted',
      status: 'ready' as const
    },
    {
      id: 'file-resume-missing',
      taskId: 'task-resilient',
      role: 'source' as const,
      sourceId: 'source-missing',
      libraryOrigin: { entryId: 'library-entry-missing', entryName: '实习证明', deleted: false },
      fileName: '实习证明.docx',
      extension: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 24_576,
      contentHash: 'sha256-demo-missing',
      status: 'failed' as const,
      error: {
        code: 'FILE_MISSING',
        message: '任务文件副本缺失，请移除后重新选择文件',
        retryable: false
      }
    }
  ]

  const resilientGenerationTask: FillTaskState = {
    taskId: 'task-resilient',
    userId: 'user-1',
    name: '个人小结生成',
    taskType: 'generate',
    status: 'completed',
    prompt: '请汇总材料生成个人小结',
    providerBinding: {
      providerId: 'mock',
      modelId: 'direct-mock-v1',
      adapterVersion: '1.0.0',
      capabilityVersion: 'direct-context-v1'
    },
    sourceFiles: resilientSourceFiles,
    progress: 100,
    steps: [],
    decisions: [],
    validationIssues: [],
    artifacts: [
      {
        artifactId: 'task-resilient-markdown-1',
        artifactType: 'markdown',
        version: 1,
        fileName: '生成结果-v1.md',
        createdAt: '2026-09-02T01:00:00.000Z'
      }
    ],
    createdAt: '2026-09-02T00:00:00.000Z',
    updatedAt: '2026-09-02T01:00:00.000Z'
  }

  async function renderResilientResultView(): Promise<void> {
    render(
      <StyleProvider>
        <MemoryRouter initialEntries={['/tasks/task-resilient/result']}>
          <Routes>
            <Route path="/tasks/:taskId/result" element={<TaskResultView />} />
            <Route path="/tasks" element={<p>任务列表</p>} />
            {/* 声明式断言目标：来源行回链徽标应把用户带到资料条目详情页。 */}
            <Route path="/library/:entryId" element={<p>资料条目详情页</p>} />
          </Routes>
        </MemoryRouter>
      </StyleProvider>
    )
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.tasks.get.mockResolvedValue(resilientGenerationTask)
    apiMocks.tasks.readArtifactContent.mockResolvedValue({
      text: '# 生成正文',
      truncated: false
    })
  })

  afterEach(() => cleanup())

  it('来源文件区只读展示三态：回链徽标可跳转、已删提示无跳转、缺失行有错误态', async () => {
    await renderResilientResultView()

    // 文件区块标题与三行来源文件齐备。
    expect(await screen.findByRole('heading', { name: '来源材料' })).toBeInTheDocument()
    expect(screen.getByText('本科成绩单.pdf')).toBeInTheDocument()
    expect(screen.getByText('获奖证书.jpg')).toBeInTheDocument()
    expect(screen.getByText('实习证明.docx')).toBeInTheDocument()
    // 只读消费：不渲染任何移除按钮。
    expect(screen.queryByRole('button', { name: /移除来源材料/ })).not.toBeInTheDocument()

    // 已删提示条逐字对齐 §13，且该行没有回链徽标。
    expect(
      screen.getByText('该文件的原资料库条目已删除，任务中的副本不受影响。')
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /来自资料库 获奖证书/ })).not.toBeInTheDocument()

    // 副本缺失错误行：错误信息 + 引导文案就地呈现，页面其余区域正常。
    expect(screen.getByRole('alert')).toHaveTextContent('任务文件副本缺失，请移除后重新选择文件')
    expect(screen.getByText('请移除后重新选择文件。')).toBeInTheDocument()

    // 回链徽标点击经应用内导航进入条目详情页。
    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: '来自资料库 本科成绩单，查看条目详情' }))
    expect(await screen.findByText('资料条目详情页')).toBeInTheDocument()
  })

  it('无来源文件的历史快照不渲染来源文件区', async () => {
    apiMocks.tasks.get.mockResolvedValue({ ...resilientGenerationTask, sourceFiles: undefined })
    await renderResilientResultView()

    expect(await screen.findByText('生成结果')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '来源材料' })).not.toBeInTheDocument()
  })
})

// ===== 阶段 8 步骤 6：历史版本查询、查看与两版本对比 =====
// listVersions 驱动的版本选择器（当前版本标记）、历史版本只读详情态（写操作入口
// 隐藏）、填表对比面板接线、来源材料区三态在历史详情态的回归、版本查询不可用的
// 降级，以及"版本查看/对比全程零写型 IPC"的只读负向断言。
describe('历史版本查询、查看与对比（阶段 8 步骤 6）', () => {
  // 双版本摘要：v2 为当前版本（completedTask 快照无 analysisVersion，页面按摘要
  // 最新版本兜底标记），v1 为可查看/可对比的历史版本。
  const versionSummaries: TaskVersionSummary[] = [
    {
      analysisVersion: 2,
      createdAt: '2026-09-01T02:00:00.000Z',
      artifactCount: 1,
      promptSnippet: '第二版提示词：突出实习经历与课程成绩，并保持语气正式。'
    },
    { analysisVersion: 1, createdAt: '2026-09-01T01:00:00.000Z', artifactCount: 1 }
  ]

  /** v1 历史版本详情夹具：与 completedTask 的 v2 报告字段形成可对比差异。 */
  function historicalDetail(): TaskVersionDetail {
    const decisions: FieldDecision[] = [
      {
        fieldId: 'field-name',
        label: '申请人姓名',
        required: true,
        status: 'Confirmed',
        candidates: [{ value: '张明远', sources: [profileSource] }],
        proposedValue: '张明远',
        sources: [profileSource],
        finalValue: '张明远',
        selectedCandidateIndex: 0,
        userModified: false,
        requiresReview: false
      },
      {
        fieldId: 'field-note',
        label: '备注',
        required: false,
        status: 'Missing',
        candidates: [],
        userModified: false,
        requiresReview: false
      }
    ]
    return {
      analysisVersion: 1,
      prompt: '第一版提示词：汇总两份材料。',
      decisions,
      issues: [],
      report: {
        taskId: 'task-completed',
        analysisVersion: 1,
        sourceFiles: [
          { sourceId: 'source-1', fileName: '来源材料.pdf', contentHash: 'hash-source-1' }
        ],
        providerBinding: {
          providerId: 'mock',
          modelId: 'mock-model',
          adapterVersion: '1.0.0'
        },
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
      artifacts: [
        {
          artifactId: 'task-completed-artifact-1',
          artifactType: 'output_excel',
          version: 1,
          fileName: '奖学金申请_已填写.xlsx',
          createdAt: '2026-09-01T01:00:00.000Z'
        }
      ]
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.tasks.get.mockResolvedValue(completedTask)
    apiMocks.tasks.listVersions.mockResolvedValue(versionSummaries)
    // 当前版本（v2）详情：字段与 completedTask.report 一致（备注缺失）。
    apiMocks.tasks.getVersionDetail.mockImplementation((_taskId: string, analysisVersion: number) =>
      Promise.resolve(historicalDetail()).then((detail) =>
        analysisVersion === 1
          ? detail
          : {
              ...detail,
              analysisVersion: 2,
              // v2 与 v1 的差异：姓名被人工改值 + 新增电话字段。
              decisions: [
                {
                  ...detail.decisions[0],
                  finalValue: '张明远（第二版）',
                  userModified: true
                },
                detail.decisions[1],
                {
                  fieldId: 'field-phone',
                  label: '联系电话',
                  required: true,
                  status: 'Confirmed',
                  candidates: [{ value: '13800000000', sources: [profileSource] }],
                  finalValue: '13800000000',
                  selectedCandidateIndex: 0,
                  userModified: false,
                  requiresReview: false
                }
              ]
            }
      )
    )
  })

  afterEach(() => cleanup())

  it('completed 任务请求 listVersions 渲染版本选择器（当前版本标记）并激活版本历史产物条目', async () => {
    const user = userEvent.setup()
    renderResultView()

    // 版本查询按 taskId 只读发起一次。
    await waitFor(() => {
      expect(apiMocks.tasks.listVersions).toHaveBeenCalledWith('task-completed')
    })
    expect(await screen.findByRole('heading', { name: '版本记录' })).toBeInTheDocument()
    // 当前版本标记（v2）与历史条目（v1 的查看/对比入口）。
    expect(screen.getByText('当前版本')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '查看历史版本 v1' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '与当前版本对比 v1' })).toBeInTheDocument()
    expect(screen.getByText(/提示词：第二版提示词：突出实习经历/)).toBeInTheDocument()

    // TaskHistoryPanel 版本历史区块被激活：跨版本结果产物条目渲染，点击切换导出选中。
    await user.click(screen.getByRole('button', { name: '查看版本 v1 奖学金申请_已填写.xlsx' }))
    expect(screen.getByLabelText('导出版本 v1 奖学金申请_已填写.xlsx')).toBeChecked()
    // 只读负向：版本查询不触发任何写型 IPC。
    expect(apiMocks.tasks.submitReview).not.toHaveBeenCalled()
    expect(apiMocks.tasks.confirm).not.toHaveBeenCalled()
    expect(apiMocks.tasks.reopenReview).not.toHaveBeenCalled()
    expect(apiMocks.tasks.startRerun).not.toHaveBeenCalled()
  })

  it('查看历史版本：getVersionDetail 按版本号调用，主区进入只读详情态且写操作入口隐藏', async () => {
    const user = userEvent.setup()
    renderResultView()

    await user.click(await screen.findByRole('button', { name: '查看历史版本 v1' }))
    await waitFor(() => {
      expect(apiMocks.tasks.getVersionDetail).toHaveBeenCalledWith('task-completed', 1)
    })

    // 主区"正在查看历史版本 v1"态 + 该版本的只读详情四要素。
    expect(await screen.findByText(/正在查看历史版本 v1（只读复现/)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '历史版本 v1 详情' })).toBeInTheDocument()
    expect(screen.getByText('提示词快照')).toBeInTheDocument()
    expect(screen.getByText('第一版提示词：汇总两份材料。')).toBeInTheDocument()
    expect(screen.getByRole('table', { name: '历史版本字段明细' })).toBeInTheDocument()
    expect(screen.getByText('该版本产物（1 个）')).toBeInTheDocument()
    // 当前版本统计区被历史版本详情替代（报告统计取 v1 报告：人工修改 0）。
    expect(screen.getByText('历史版本 v1 详情')).toBeInTheDocument()

    // 只读态：底部全部写操作/导出入口隐藏，唯一动作是返回当前版本。
    expect(screen.queryByRole('button', { name: '返回审核并生成新版本' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新执行' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^导出结果/ })).not.toBeInTheDocument()
    expect(apiMocks.tasks.reopenReview).not.toHaveBeenCalled()
    expect(apiMocks.tasks.startRerun).not.toHaveBeenCalled()
    expect(apiMocks.tasks.export).not.toHaveBeenCalled()

    // 返回当前版本：写操作入口恢复。
    await user.click(screen.getByRole('button', { name: '返回当前版本' }))
    expect(await screen.findByRole('button', { name: '返回审核并生成新版本' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^导出结果 v2$/ })).toBeInTheDocument()
  })

  it('与当前版本对比：字段级 diff 表渲染，全程零写型 IPC 调用', async () => {
    const user = userEvent.setup()
    renderResultView()

    await user.click(await screen.findByRole('button', { name: '与当前版本对比 v1' }))
    // 对比两侧各按版本号取一次只读详情（当前 v2 与历史 v1）。
    await waitFor(() => {
      expect(apiMocks.tasks.getVersionDetail).toHaveBeenCalledWith('task-completed', 2)
      expect(apiMocks.tasks.getVersionDetail).toHaveBeenCalledWith('task-completed', 1)
    })

    // 差异表：v2 相对 v1 = 姓名值变化 + 新增电话字段，共 2 处差异。
    expect(await screen.findByText('共 2 处差异')).toBeInTheDocument()
    expect(screen.getByText('值变化 1')).toBeInTheDocument()
    expect(screen.getByText('新增字段 1')).toBeInTheDocument()
    const table = screen.getByRole('table', { name: '两版本字段差异表' })
    expect(table.querySelector('td')?.textContent).toBe('申请人姓名')
    expect(screen.getByText('张明远（第二版）')).toBeInTheDocument()
    expect(screen.getByText('张明远')).toBeInTheDocument()
    expect(screen.getByText('13800000000')).toBeInTheDocument()
    expect(screen.getByText('（无此字段）')).toBeInTheDocument()

    // 只读负向：对比全程不触发任何写型 IPC。
    expect(apiMocks.tasks.submitReview).not.toHaveBeenCalled()
    expect(apiMocks.tasks.confirm).not.toHaveBeenCalled()
    expect(apiMocks.tasks.reopenReview).not.toHaveBeenCalled()
    expect(apiMocks.tasks.startRerun).not.toHaveBeenCalled()

    // 关闭对比回到当前结果视图。
    await user.click(screen.getByRole('button', { name: '关闭对比' }))
    expect(await screen.findByText('结果预览')).toBeInTheDocument()
  })

  it('历史详情态下来源材料区三态保持：已删条目提示、回链徽标与副本缺失行仍正确', async () => {
    const user = userEvent.setup()
    // 注入三态来源文件（正常回链 / 条目已删 / 副本缺失），进入历史版本查看态。
    apiMocks.tasks.get.mockResolvedValue({
      ...completedTask,
      sourceFiles: [
        {
          id: 'file-live',
          taskId: 'task-completed',
          role: 'source',
          sourceId: 'source-live',
          libraryOrigin: { entryId: 'entry-live', entryName: '本科成绩单', deleted: false },
          fileName: '本科成绩单.pdf',
          extension: '.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 1024,
          contentHash: 'hash-live',
          status: 'ready'
        },
        {
          id: 'file-deleted',
          taskId: 'task-completed',
          role: 'source',
          sourceId: 'source-deleted',
          libraryOrigin: { entryId: 'entry-gone', entryName: '获奖证书', deleted: true },
          fileName: '获奖证书.jpg',
          extension: '.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 2048,
          contentHash: 'hash-deleted',
          status: 'ready'
        }
      ]
    })
    renderResultView()

    await user.click(await screen.findByRole('button', { name: '查看历史版本 v1' }))
    expect(await screen.findByText(/正在查看历史版本 v1/)).toBeInTheDocument()

    // 来源材料区仍在（历史详情态不隐藏），三态渲染不回归。
    expect(screen.getByRole('heading', { name: '来源材料' })).toBeInTheDocument()
    expect(screen.getByText('本科成绩单.pdf')).toBeInTheDocument()
    expect(screen.getByText('获奖证书.jpg')).toBeInTheDocument()
    // 已删条目提示条逐字出现，且该行没有回链徽标。
    expect(
      screen.getByText('该文件的原资料库条目已删除，任务中的副本不受影响。')
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /来自资料库 获奖证书/ })).not.toBeInTheDocument()
    // 正常条目的回链徽标仍可点击进入条目详情。
    expect(
      screen.getByRole('button', { name: '来自资料库 本科成绩单，查看条目详情' })
    ).toBeInTheDocument()
  })

  it('版本查询不可用（Main 侧未接线返回 undefined/失败）时版本区块隐藏且页面不受影响', async () => {
    apiMocks.tasks.listVersions.mockReturnValue(undefined)
    renderResultView()

    expect(await screen.findByText('结果预览')).toBeInTheDocument()
    await waitFor(() => {
      expect(apiMocks.tasks.listVersions).toHaveBeenCalled()
    })
    expect(screen.queryByRole('heading', { name: '版本记录' })).not.toBeInTheDocument()
    // 版本历史产物条目不依赖版本查询，仍按任务产物渲染（区块激活不受降级影响）。
    expect(
      screen.getByRole('button', { name: '查看版本 v1 奖学金申请_已填写.xlsx' })
    ).toBeInTheDocument()
  })
})
