// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { FillReport } from '@shared/contracts/task'
import { StyleProvider } from '../../../app/providers/StyleProvider'
import { ResultMetrics } from './ResultMetrics'

// ResultMetrics 单测【阶段 8 步骤 5】：报告统计全指标渲染——七项计数
//（recognized/suggested/userModified/inferred/missing/conflicts/risks）与两项比率
//（completionRate/sourceCoverageRate）与报告夹具一一对应；旧四格口径
//（"已确认字段" = suggested+userModified 合并、"AI 推断 / 缺失" 合并）不再出现。

function buildReport(overrides: Partial<FillReport> = {}): FillReport {
  return {
    taskId: 'task-metrics',
    analysisVersion: 1,
    sourceFiles: [],
    providerBinding: { providerId: 'mock', modelId: 'mock-model', adapterVersion: '1.0.0' },
    recognized: 10,
    suggested: 6,
    userModified: 2,
    inferred: 1,
    missing: 1,
    conflicts: 0,
    risks: 2,
    completionRate: 90,
    sourceCoverageRate: 80,
    fields: [],
    issues: [],
    ...overrides
  }
}

describe('ResultMetrics（报告统计全指标）', () => {
  afterEach(() => cleanup())

  it('七项计数与两项比率全部渲染且与报告夹具一一对应', () => {
    const report = buildReport()
    render(
      <StyleProvider>
        <ResultMetrics report={report} />
      </StyleProvider>
    )

    const region = screen.getByRole('region', { name: '结果指标' })
    // 两项比率：标签 + 报告数值成对出现。
    expect(screen.getByText('填写完成率')).toBeInTheDocument()
    expect(screen.getByText('来源覆盖率')).toBeInTheDocument()
    expect(screen.getByText('90%')).toBeInTheDocument()
    expect(screen.getByText('80%')).toBeInTheDocument()

    // 七项计数逐项断言：每个计数项内值与标签成对，数字与报告字段同源。
    const counts = screen.getByLabelText('报告计数')
    const items = Array.from(counts.querySelectorAll('li'))
    expect(items).toHaveLength(7)
    const countPairs: Array<[string, number]> = [
      ['识别字段', report.recognized],
      ['建议被采纳', report.suggested],
      ['人工修改', report.userModified],
      ['AI 推断', report.inferred],
      ['缺失字段', report.missing],
      ['冲突字段', report.conflicts],
      ['校验风险', report.risks]
    ]
    for (const [label, value] of countPairs) {
      const item = items.find(
        (li) => li.querySelector('.result-metrics__count-label')?.textContent === label
      )
      expect(item).toBeDefined()
      expect(item?.querySelector('.result-metrics__count-value')).toHaveTextContent(String(value))
    }
    expect(region).toBeInTheDocument()
  })

  it('旧四格合并口径文案清零：不再出现"已确认字段"与"AI 推断 / 缺失"合并项', () => {
    render(
      <StyleProvider>
        <ResultMetrics report={buildReport()} />
      </StyleProvider>
    )

    expect(screen.queryByText('已确认字段')).not.toBeInTheDocument()
    expect(screen.queryByText('AI 推断 / 缺失')).not.toBeInTheDocument()
  })

  it('零值报告与 100% 比率如实渲染（空决策集合口径）', () => {
    render(
      <StyleProvider>
        <ResultMetrics
          report={buildReport({
            recognized: 0,
            suggested: 0,
            userModified: 0,
            inferred: 0,
            missing: 0,
            conflicts: 0,
            risks: 0,
            completionRate: 100,
            sourceCoverageRate: 100
          })}
        />
      </StyleProvider>
    )

    expect(screen.getAllByText('100%')).toHaveLength(2)
    const counts = screen.getByLabelText('报告计数')
    const values = Array.from(counts.querySelectorAll('.result-metrics__count-value'))
    expect(values).toHaveLength(7)
    // 全部计数为 0，无一项被隐藏或合并。
    expect(values.every((node) => node.textContent === '0')).toBe(true)
  })
})
