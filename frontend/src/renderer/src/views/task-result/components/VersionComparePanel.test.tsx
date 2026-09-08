// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FieldDecision, TaskVersionDetail } from '@shared/contracts/task'
import { StyleProvider } from '../../../app/providers/StyleProvider'

// VersionComparePanel 单测【阶段 8 步骤 6】：两版本对比（当前 vs 历史）——
// 填表形态字段级 diff 表（仅差异行 + 差异计数）、生成形态 markdown 并排查看
//（行级朴素一致性标注）；全程只读（getVersionDetail/readArtifactContent），
// 不调用任何写型 IPC。

const apiMocks = vi.hoisted(() => ({
  tasks: {
    getVersionDetail: vi.fn(),
    readArtifactContent: vi.fn(),
    // 写型 IPC 的负向哨兵：对比全程必须零调用。
    submitReview: vi.fn(),
    confirm: vi.fn(),
    reopenReview: vi.fn(),
    startRerun: vi.fn()
  }
}))

vi.mock('../../../services/easyfill-api', () => ({ easyfillApi: apiMocks }))

import { VersionComparePanel } from './VersionComparePanel'

function decision(overrides: Partial<FieldDecision> & { fieldId: string }): FieldDecision {
  return {
    label: `字段 ${overrides.fieldId}`,
    required: false,
    status: 'Confirmed',
    candidates: [{ value: 'v', sources: [{ sourceId: 'S-01', fileName: '个人信息.xlsx' }] }],
    finalValue: '',
    userModified: false,
    requiresReview: false,
    ...overrides
  }
}

function buildDetail(
  analysisVersion: number,
  decisions: FieldDecision[],
  artifacts: TaskVersionDetail['artifacts']
): TaskVersionDetail {
  return {
    analysisVersion,
    decisions,
    issues: [],
    report: {
      taskId: 'task-compare',
      analysisVersion,
      sourceFiles: [],
      providerBinding: { providerId: 'mock', modelId: 'mock-model', adapterVersion: '1.0.0' },
      recognized: decisions.length,
      suggested: 0,
      userModified: 0,
      inferred: 0,
      missing: 0,
      conflicts: 0,
      risks: 0,
      completionRate: 100,
      sourceCoverageRate: 100,
      fields: decisions,
      issues: []
    },
    ...(artifacts.length > 0 ? { prompt: `第 ${analysisVersion} 版提示词` } : {}),
    artifacts
  }
}

function renderComparePanel(
  taskType: 'form_fill' | 'generate',
  currentVersion = 2,
  targetVersion = 1
): { onClose: ReturnType<typeof vi.fn> } {
  const onClose = vi.fn()
  render(
    <StyleProvider>
      <VersionComparePanel
        taskId="task-compare"
        taskType={taskType}
        currentVersion={currentVersion}
        targetVersion={targetVersion}
        onClose={onClose}
      />
    </StyleProvider>
  )
  return { onClose }
}

// 当前（v2）与历史（v1）决策夹具：值变化/状态变化/新增/移除四类差异各一 + 一致字段。
const CURRENT_DECISIONS: FieldDecision[] = [
  decision({ fieldId: 'f-name', label: '申请人姓名', finalValue: '张明远（修改后）' }),
  decision({ fieldId: 'f-note', label: '备注', finalValue: '同值', status: 'Confirmed' }),
  decision({ fieldId: 'f-phone', label: '联系电话', finalValue: '13800000000' }),
  decision({ fieldId: 'f-summary', label: '项目简介', finalValue: '同值', status: 'Confirmed' })
]
const HISTORICAL_DECISIONS: FieldDecision[] = [
  decision({ fieldId: 'f-name', label: '申请人姓名', finalValue: '张明远' }),
  decision({ fieldId: 'f-note', label: '备注', finalValue: '同值', status: 'Confirmed' }),
  decision({ fieldId: 'f-summary', label: '项目简介', finalValue: '同值', status: 'Inferred' }),
  decision({
    fieldId: 'f-email',
    label: '电子邮箱',
    finalValue: 'old@example.com',
    status: 'Missing'
  })
]

describe('VersionComparePanel（两版本对比，只读）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => cleanup())

  it('填表形态：两侧按版本号各取一次详情，diff 表仅列差异行并给出差异计数', async () => {
    apiMocks.tasks.getVersionDetail.mockImplementation((_taskId: string, analysisVersion: number) =>
      Promise.resolve(
        analysisVersion === 2
          ? buildDetail(2, CURRENT_DECISIONS, [])
          : buildDetail(1, HISTORICAL_DECISIONS, [])
      )
    )
    renderComparePanel('form_fill')

    // 两侧版本详情各请求一次（当前 v2 与历史 v1 都走只读版本查询通道）。
    await waitFor(() => {
      expect(apiMocks.tasks.getVersionDetail).toHaveBeenCalledWith('task-compare', 2)
      expect(apiMocks.tasks.getVersionDetail).toHaveBeenCalledWith('task-compare', 1)
    })

    // 差异计数：值变化 1（姓名）、状态变化 1（项目简介）、新增 1、移除 1，共 4 行。
    expect(await screen.findByText('共 4 处差异')).toBeInTheDocument()
    expect(screen.getByText('值变化 1')).toBeInTheDocument()
    expect(screen.getByText('状态变化 1')).toBeInTheDocument()
    expect(screen.getByText('新增字段 1')).toBeInTheDocument()
    expect(screen.getByText('移除字段 1')).toBeInTheDocument()

    // diff 表：表头按版本号标注，差异行的值与变化标记逐项呈现，一致字段（备注）不列。
    const table = screen.getByRole('table', { name: '两版本字段差异表' })
    expect(within(table).getByText('当前版本 v2 最终值')).toBeInTheDocument()
    expect(within(table).getByText('历史版本 v1 最终值')).toBeInTheDocument()
    expect(within(table).getByText('申请人姓名')).toBeInTheDocument()
    expect(within(table).getByText('张明远（修改后）')).toBeInTheDocument()
    expect(within(table).getByText('张明远')).toBeInTheDocument()
    // 仅历史版本存在的字段：当前侧如实呈现"（无此字段）"。
    expect(within(table).getAllByText('（无此字段）').length).toBeGreaterThanOrEqual(2)
    expect(within(table).getByText('新增字段')).toBeInTheDocument()
    expect(within(table).getByText('移除字段')).toBeInTheDocument()
    // 状态变化方向：当前版本 → 历史版本（A=当前 v2 Confirmed、B=历史 v1 Inferred）。
    expect(within(table).getByText('状态变化：Confirmed → Inferred')).toBeInTheDocument()
    // 完全一致的字段不进差异表。
    expect(within(table).queryByText('备注')).not.toBeInTheDocument()

    // 只读负向：对比全程不触发任何写型 IPC。
    expect(apiMocks.tasks.submitReview).not.toHaveBeenCalled()
    expect(apiMocks.tasks.confirm).not.toHaveBeenCalled()
    expect(apiMocks.tasks.reopenReview).not.toHaveBeenCalled()
    expect(apiMocks.tasks.startRerun).not.toHaveBeenCalled()
  })

  it('填表形态：两版本完全一致时如实呈现零差异空态', async () => {
    apiMocks.tasks.getVersionDetail.mockImplementation((_taskId: string, analysisVersion: number) =>
      Promise.resolve(buildDetail(analysisVersion, CURRENT_DECISIONS, []))
    )
    renderComparePanel('form_fill')

    expect(await screen.findByText('共 0 处差异')).toBeInTheDocument()
    expect(screen.getByText('两个版本的字段最终值与状态完全一致，没有差异行。')).toBeInTheDocument()
  })

  it('生成形态：两版本 markdown 正文并排渲染，差异行高亮、一致行不高亮', async () => {
    apiMocks.tasks.getVersionDetail.mockImplementation((_taskId: string, analysisVersion: number) =>
      Promise.resolve(
        buildDetail(
          analysisVersion,
          [],
          [
            {
              artifactId: `task-compare-markdown-${analysisVersion}`,
              artifactType: 'markdown',
              version: analysisVersion,
              fileName: `生成结果-v${analysisVersion}.md`,
              createdAt: '2026-09-02T01:00:00.000Z'
            }
          ]
        )
      )
    )
    apiMocks.tasks.readArtifactContent.mockImplementation((_taskId: string, artifactId: string) =>
      Promise.resolve(
        artifactId === 'task-compare-markdown-2'
          ? { text: '# 标题\n\n第二版正文。', truncated: false }
          : { text: '# 标题\n\n第一版正文。', truncated: false }
      )
    )
    renderComparePanel('generate')

    // 两版本正文各自按 artifactId 只读拉取。
    await waitFor(() => {
      expect(apiMocks.tasks.readArtifactContent).toHaveBeenCalledWith(
        'task-compare',
        'task-compare-markdown-2'
      )
      expect(apiMocks.tasks.readArtifactContent).toHaveBeenCalledWith(
        'task-compare',
        'task-compare-markdown-1'
      )
    })

    // 并排面板标题按版本号与文件名标注，两侧正文可见。
    expect(await screen.findByText('当前版本 v2 · 生成结果-v2.md')).toBeInTheDocument()
    expect(screen.getByText('历史版本 v1 · 生成结果-v1.md')).toBeInTheDocument()
    expect(screen.getByText('第二版正文。')).toBeInTheDocument()
    expect(screen.getByText('第一版正文。')).toBeInTheDocument()

    // 行级朴素一致性：一致行（# 标题）无高亮，差异行（正文行）两侧同时高亮。
    const changedLines = document.querySelectorAll('.version-compare__markdown-line--changed')
    expect(changedLines).toHaveLength(2)
    const changedTexts = Array.from(changedLines).map((node) => node.textContent)
    expect(changedTexts.every((text) => text?.includes('版正文。'))).toBe(true)
    const allLines = document.querySelectorAll('.version-compare__markdown-line')
    expect(allLines).toHaveLength(6) // 两侧各 3 行（标题/空行/正文），其中 2 行差异。

    // 只读负向（生成形态同样锁定）。
    expect(apiMocks.tasks.submitReview).not.toHaveBeenCalled()
    expect(apiMocks.tasks.confirm).not.toHaveBeenCalled()
    expect(apiMocks.tasks.reopenReview).not.toHaveBeenCalled()
    expect(apiMocks.tasks.startRerun).not.toHaveBeenCalled()
  })

  it('关闭对比按钮回调 onClose；任一侧详情读取失败呈现错误面板', async () => {
    const user = userEvent.setup()
    apiMocks.tasks.getVersionDetail.mockRejectedValue({
      code: 'INTERNAL_ERROR',
      message: '历史版本查询将在阶段 8 后续波次接入',
      retryable: false
    })
    const { onClose } = renderComparePanel('form_fill')

    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('历史版本查询将在阶段 8 后续波次接入')).toBeInTheDocument()

    // 关闭动作由页面承接（回到当前结果视图）。
    await user.click(screen.getByRole('button', { name: '关闭对比' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    // 失败态不产生任何写型调用。
    expect(apiMocks.tasks.submitReview).not.toHaveBeenCalled()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  })
})
