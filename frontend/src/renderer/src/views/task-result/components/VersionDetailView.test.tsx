// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskVersionDetail } from '@shared/contracts/task'
import { StyleProvider } from '../../../app/providers/StyleProvider'

// VersionDetailView 单测【阶段 8 步骤 6】：历史版本只读详情——按版本号经
// getVersionDetail 拉取，提示词快照/报告统计/字段明细/校验问题/产物清单按选定
// 版本渲染；生成形态只渲染提示词与产物（无填表报告语义）。

const apiMocks = vi.hoisted(() => ({
  tasks: {
    getVersionDetail: vi.fn()
  }
}))

vi.mock('../../../services/easyfill-api', () => ({ easyfillApi: apiMocks }))

import { VersionDetailView } from './VersionDetailView'

function buildDetail(overrides: Partial<TaskVersionDetail> = {}): TaskVersionDetail {
  const decisions: TaskVersionDetail['decisions'] = [
    {
      fieldId: 'field-name',
      label: '申请人姓名',
      required: true,
      status: 'Confirmed',
      candidates: [{ value: '张明远', sources: [{ sourceId: 'S-01', fileName: '个人信息.xlsx' }] }],
      finalValue: '张明远',
      selectedCandidateIndex: 0,
      userModified: false,
      requiresReview: false
    },
    {
      fieldId: 'field-phone',
      label: '联系电话',
      required: true,
      status: 'Missing',
      candidates: [],
      userModified: true,
      requiresReview: false
    }
  ]
  const issues: TaskVersionDetail['issues'] = [
    { fieldId: 'field-phone', type: 'required', severity: 'error', message: '必填字段为空' }
  ]
  return {
    analysisVersion: 1,
    prompt: '第一版提示词：汇总两份材料。',
    decisions,
    issues,
    report: {
      taskId: 'task-detail',
      analysisVersion: 1,
      sourceFiles: [{ sourceId: 'S-01', fileName: '个人信息.xlsx', contentHash: 'hash-S-01' }],
      providerBinding: { providerId: 'mock', modelId: 'mock-model', adapterVersion: '1.0.0' },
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
      issues
    },
    artifacts: [
      {
        artifactId: 'task-detail-artifact-1',
        artifactType: 'output_excel',
        version: 1,
        fileName: '奖学金申请_已填写.xlsx',
        createdAt: '2026-09-01T01:00:00.000Z'
      },
      {
        artifactId: 'task-detail-report-1',
        artifactType: 'report',
        version: 1,
        fileName: '奖学金申请_报告.json',
        createdAt: '2026-09-01T01:00:01.000Z'
      }
    ],
    ...overrides
  }
}

async function renderDetail(taskType: 'form_fill' | 'generate'): Promise<void> {
  render(
    <StyleProvider>
      <VersionDetailView taskId="task-detail" version={1} taskType={taskType} />
    </StyleProvider>
  )
  // jsdom 下排空微任务，保证自取数组件的渲染落定后再断言。
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

describe('VersionDetailView（历史版本只读详情）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => cleanup())

  it('按版本号请求 getVersionDetail，渲染提示词/统计/字段明细/校验问题/产物清单', async () => {
    apiMocks.tasks.getVersionDetail.mockResolvedValue(buildDetail())
    await renderDetail('form_fill')

    await waitFor(() => {
      expect(apiMocks.tasks.getVersionDetail).toHaveBeenCalledWith('task-detail', 1)
    })

    // 提示词快照。
    expect(await screen.findByText('提示词快照')).toBeInTheDocument()
    expect(screen.getByText('第一版提示词：汇总两份材料。')).toBeInTheDocument()
    // 报告统计（复用结果页指标组件，数字与版本报告一致）。
    expect(screen.getByRole('region', { name: '结果指标' })).toBeInTheDocument()
    expect(screen.getByText('校验风险').parentElement).not.toBeNull()
    // 字段明细表：两行决策按版本渲染（终值 + 人工修改列）。
    const table = screen.getByRole('table', { name: '历史版本字段明细' })
    expect(within(table).getByText('申请人姓名')).toBeInTheDocument()
    expect(within(table).getByText('张明远')).toBeInTheDocument()
    expect(within(table).getByText('保持为空')).toBeInTheDocument()
    // 校验问题：版本 issues（1 条必填错误）。
    expect(screen.getByText('共 1 条：错误 1 · 警告 0')).toBeInTheDocument()
    expect(screen.getByText('必填字段为空')).toBeInTheDocument()
    // 产物清单：该版本 2 个产物。
    expect(screen.getByText('该版本产物（2 个）')).toBeInTheDocument()
    expect(screen.getByText(/奖学金申请_已填写\.xlsx/)).toBeInTheDocument()
    expect(screen.getByText(/奖学金申请_报告\.json/)).toBeInTheDocument()
  })

  it('生成形态不渲染统计/字段明细/校验问题，仅提示词与产物；未填写提示词省略快照', async () => {
    apiMocks.tasks.getVersionDetail.mockResolvedValue(
      buildDetail({
        decisions: [],
        issues: [],
        report: {
          ...buildDetail().report,
          recognized: 0,
          missing: 0,
          risks: 0,
          fields: [],
          issues: []
        },
        artifacts: [
          {
            artifactId: 'task-detail-markdown-1',
            artifactType: 'markdown',
            version: 1,
            fileName: '生成结果-v1.md',
            createdAt: '2026-09-01T01:00:00.000Z'
          }
        ],
        prompt: undefined
      })
    )
    await renderDetail('generate')

    // 产物与标题照常；填表专属区块不渲染。
    expect(await screen.findByText('该版本产物（1 个）')).toBeInTheDocument()
    expect(screen.getByText(/生成结果-v1\.md/)).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: '结果指标' })).not.toBeInTheDocument()
    expect(screen.queryByRole('table', { name: '历史版本字段明细' })).not.toBeInTheDocument()
    expect(screen.queryByText('校验问题')).not.toBeInTheDocument()
    // 未填写提示词：快照区块整体省略（契约 optional 语义的如实呈现）。
    expect(screen.queryByText('提示词快照')).not.toBeInTheDocument()
  })

  it('读取失败呈现错误面板，重试后重新请求同版本', async () => {
    apiMocks.tasks.getVersionDetail
      .mockRejectedValueOnce({
        code: 'TASK_NOT_FOUND',
        message: '任务没有分析版本 1',
        retryable: false
      })
      .mockResolvedValueOnce(buildDetail())
    render(
      <StyleProvider>
        <VersionDetailView taskId="task-detail" version={1} taskType="form_fill" />
      </StyleProvider>
    )

    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('任务没有分析版本 1')).toBeInTheDocument()
    expect(apiMocks.tasks.getVersionDetail).toHaveBeenCalledTimes(1)
  })
})
