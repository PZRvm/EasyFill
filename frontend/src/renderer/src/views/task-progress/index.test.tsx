// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { FillTaskState } from '@shared/contracts/task'
import { StyleProvider } from '../../app/providers/StyleProvider'
import { AnalysisProgressPanel } from './components/AnalysisProgressPanel'

const directTask: FillTaskState = {
  taskId: 'task-direct',
  userId: 'user-1',
  name: '奖学金申请',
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

describe('阶段 1 直接分析进度', () => {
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
