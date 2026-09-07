// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { FillReport } from '@shared/contracts/task'
import { StyleProvider } from '../../../app/providers/StyleProvider'
import { ReportContextPanel } from './ReportContextPanel'

// ReportContextPanel 单测【阶段 8 步骤 5】：ProviderBinding 四元组、来源文件清单
//（fileName + contentHash 前 8 位短显）与分析版本号的纯渲染；可选字段缺省时
// 如实标注"未登记"，不虚构占位值。

function buildReport(overrides: Partial<FillReport> = {}): FillReport {
  return {
    taskId: 'task-context',
    analysisVersion: 3,
    sourceFiles: [
      { sourceId: 'source-1', fileName: '个人简历.docx', contentHash: 'a1b2c3d4e5f67890abcdef' },
      { sourceId: 'source-2', fileName: '成绩单.pdf', contentHash: '00ff11ff22ff33ff44ff' }
    ],
    providerBinding: {
      providerId: 'bailian',
      modelId: 'qwen-max',
      adapterVersion: '1.2.0',
      capabilityVersion: 'direct-context-v2'
    },
    recognized: 1,
    suggested: 1,
    userModified: 0,
    inferred: 0,
    missing: 0,
    conflicts: 0,
    risks: 0,
    completionRate: 100,
    sourceCoverageRate: 100,
    fields: [],
    issues: [],
    ...overrides
  }
}

describe('ReportContextPanel（分析上下文：Provider/来源清单/版本）', () => {
  afterEach(() => cleanup())

  it('展示分析版本与 Provider 四元组的全部取值', () => {
    render(
      <StyleProvider>
        <ReportContextPanel report={buildReport()} />
      </StyleProvider>
    )

    expect(screen.getByText('v3')).toBeInTheDocument()
    expect(screen.getByText('bailian')).toBeInTheDocument()
    expect(screen.getByText('qwen-max')).toBeInTheDocument()
    expect(screen.getByText('1.2.0')).toBeInTheDocument()
    expect(screen.getByText('direct-context-v2')).toBeInTheDocument()
    // 四元组的四行标签齐备（能力版本为可选字段，登记时必须成套呈现）。
    expect(screen.getByText('Provider 标识')).toBeInTheDocument()
    expect(screen.getByText('模型')).toBeInTheDocument()
    expect(screen.getByText('适配器版本')).toBeInTheDocument()
    expect(screen.getByText('能力版本')).toBeInTheDocument()
  })

  it('来源文件清单渲染文件名与 contentHash 前 8 位短显', () => {
    render(
      <StyleProvider>
        <ReportContextPanel report={buildReport()} />
      </StyleProvider>
    )

    expect(screen.getByText('来源文件（2 份）')).toBeInTheDocument()
    expect(screen.getByText('个人简历.docx')).toBeInTheDocument()
    expect(screen.getByText('成绩单.pdf')).toBeInTheDocument()
    // 哈希只显示前 8 位（完整哈希不出现在界面上，避免撑破侧栏）。
    expect(screen.getByText('a1b2c3d4')).toBeInTheDocument()
    expect(screen.getByText('00ff11ff')).toBeInTheDocument()
    expect(screen.queryByText('a1b2c3d4e5f67890abcdef')).not.toBeInTheDocument()
  })

  it('capabilityVersion 缺省时如实标注"未登记"；无来源文件时如实说明', () => {
    const { providerBinding: _omit, ...rest } = buildReport()
    void _omit
    render(
      <StyleProvider>
        <ReportContextPanel
          report={{
            ...rest,
            providerBinding: { providerId: 'mock', modelId: 'mock-model', adapterVersion: '1.0.0' },
            sourceFiles: []
          }}
        />
      </StyleProvider>
    )

    expect(screen.getAllByText('未登记')).toHaveLength(1)
    expect(screen.getByText('来源文件（0 份）')).toBeInTheDocument()
    expect(screen.getByText('本版本报告没有登记来源文件。')).toBeInTheDocument()
  })
})
