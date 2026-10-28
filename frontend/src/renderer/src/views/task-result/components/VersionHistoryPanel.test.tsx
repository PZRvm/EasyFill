// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskVersionSummary } from '@shared/contracts/task'
import { StyleProvider } from '../../../app/providers/StyleProvider'
import { VersionHistoryPanel } from './VersionHistoryPanel'

// VersionHistoryPanel 单测【阶段 8 步骤 6】：listVersions 摘要驱动的版本选择器——
// 当前版本标记、历史行查看/对比入口回调、提示词摘要与"正在查看"标记的纯渲染。

const versions: TaskVersionSummary[] = [
  {
    analysisVersion: 2,
    createdAt: '2026-09-02T02:00:00.000Z',
    artifactCount: 2,
    reason: '修改任务提示词',
    promptSnippet: '第二版提示词：突出实习经历与课程成绩，并保持语气…'
  },
  { analysisVersion: 1, createdAt: '2026-09-01T01:00:00.000Z', artifactCount: 1 }
]

function renderPanel(overrides: { activeVersion?: number; viewingVersion?: number | null } = {}): {
  onViewVersion: ReturnType<typeof vi.fn>
  onCompareVersion: ReturnType<typeof vi.fn>
} {
  const onViewVersion = vi.fn()
  const onCompareVersion = vi.fn()
  render(
    <StyleProvider>
      <VersionHistoryPanel
        versions={versions}
        activeVersion={overrides.activeVersion ?? 2}
        viewingVersion={overrides.viewingVersion ?? null}
        onViewVersion={onViewVersion}
        onCompareVersion={onCompareVersion}
      />
    </StyleProvider>
  )
  return { onViewVersion, onCompareVersion }
}

describe('VersionHistoryPanel（分析版本选择器与对比入口）', () => {
  afterEach(() => cleanup())

  it('渲染版本列表：当前版本标记、产物数与提示词摘要；未填写提示词的版本无摘要行', () => {
    renderPanel()

    expect(screen.getByRole('heading', { name: '版本记录' })).toBeInTheDocument()
    // 当前版本（v2）标记。
    expect(screen.getByText('当前版本')).toBeInTheDocument()
    // 产物数按摘要行呈现（v2=2、v1=1）。
    expect(screen.getByText(/产物 2 个/)).toBeInTheDocument()
    expect(screen.getByText(/产物 1 个/)).toBeInTheDocument()
    // v2 有提示词摘要、v1 未填写（无摘要行）。
    expect(screen.getByText(/提示词：第二版提示词：突出实习经历/)).toBeInTheDocument()
    expect(screen.queryByText(/^提示词：.*第二版$/)).not.toBeInTheDocument()
    expect(screen.getAllByText(/提示词：/)).toHaveLength(1)
  })

  it('版本说明行：携带 reason 的版本渲染说明；004 前旧行（无 reason）省略', () => {
    renderPanel()

    // v2 说明随版本行读回原样渲染。
    expect(screen.getByText('修改任务提示词')).toBeInTheDocument()
    // v1 无 reason 键：不渲染说明行，也不出现"说明："占位。
    expect(screen.queryByText(/^创建任务草稿$/)).not.toBeInTheDocument()
  })

  it('当前版本行不提供查看/对比动作，历史版本行提供两个只读入口', () => {
    renderPanel()

    // 历史版本 v1：查看与对比两个入口。
    expect(screen.getByRole('button', { name: '查看历史版本 v1' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '与当前版本对比 v1' })).toBeInTheDocument()
    // 当前版本 v2：主区已呈现完整结果，不提供自身查看/对比。
    expect(screen.queryByRole('button', { name: '查看历史版本 v2' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '与当前版本对比 v2' })).not.toBeInTheDocument()
  })

  it('点击历史版本动作按版本号回调；正在查看的版本行带"正在查看"标记', async () => {
    const user = userEvent.setup()
    const { onViewVersion, onCompareVersion } = renderPanel({ viewingVersion: 1 })

    // 查看与对比回调携带对应版本号（页面据此切换只读详情/对比态）。
    await user.click(screen.getByRole('button', { name: '查看历史版本 v1' }))
    expect(onViewVersion).toHaveBeenCalledWith(1)
    await user.click(screen.getByRole('button', { name: '与当前版本对比 v1' }))
    expect(onCompareVersion).toHaveBeenCalledWith(1)

    // 正在查看标记只出现在 v1 行。
    expect(screen.getByText('正在查看')).toBeInTheDocument()
  })
})
