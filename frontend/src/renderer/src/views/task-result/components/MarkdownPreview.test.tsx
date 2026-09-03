// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskArtifact } from '@shared/contracts/task'
import { StyleProvider } from '../../../app/providers/StyleProvider'
import { MarkdownPreview } from './MarkdownPreview'

const artifact: TaskArtifact = {
  artifactId: 'task-gen-markdown-2',
  artifactType: 'markdown',
  version: 2,
  fileName: '生成结果-v2.md',
  createdAt: '2026-09-02T02:00:00.000Z'
}

describe('MarkdownPreview（生成形态私有组件）', () => {
  // 项目未开启 vitest globals，RTL 自动清理不生效，测试间需显式卸载避免查询串染。
  afterEach(() => cleanup())

  it('以等宽 pre 块渲染正文原文并标注预览语义', () => {
    render(
      <StyleProvider>
        <MarkdownPreview
          artifact={artifact}
          content={{ text: '# 易填通生成结果\n\n- 来源材料：2 份', truncated: false }}
          loading={false}
          error={null}
        />
      </StyleProvider>
    )

    // 预览语义必须显式标注，且明确不做 Markdown 渲染引擎。
    expect(screen.getByText('Markdown 预览')).toBeInTheDocument()
    expect(screen.getByText(/不做 Markdown 渲染/)).toBeInTheDocument()
    expect(screen.getByText(/生成结果-v2\.md/)).toBeInTheDocument()

    // 正文渲染在等宽 pre 块中（原文保留，不经过任何渲染器）。
    const pre = document.querySelector('pre.markdown-preview__pre')
    expect(pre).not.toBeNull()
    expect(pre).toHaveTextContent('# 易填通生成结果')
    expect(pre).toHaveTextContent('- 来源材料：2 份')
    // 未截断时不出现截断提示。
    expect(screen.queryByText(/正文超过读取上限/)).not.toBeInTheDocument()
  })

  it('truncated=true 时显示截断提示并说明复制也是截断内容', () => {
    render(
      <StyleProvider>
        <MarkdownPreview
          artifact={artifact}
          content={{ text: '截断后的正文', truncated: true }}
          loading={false}
          error={null}
        />
      </StyleProvider>
    )

    expect(screen.getByRole('alert')).toHaveTextContent('正文超过读取上限（1MB）')
    expect(screen.getByRole('alert')).toHaveTextContent('导出 .md 可获得完整文件')
    expect(screen.getByText('截断后的正文')).toBeInTheDocument()
  })

  it('读取中展示加载态，读取失败展示错误面板并可重试', async () => {
    const user = userEvent.setup()
    const onRetry = vi.fn()
    const { rerender } = render(
      <StyleProvider>
        <MarkdownPreview artifact={artifact} content={null} loading error={null} />
      </StyleProvider>
    )

    expect(screen.getByText('正在读取 Markdown 正文…')).toBeInTheDocument()

    rerender(
      <StyleProvider>
        <MarkdownPreview
          artifact={artifact}
          content={null}
          loading={false}
          error={{
            code: 'TASK_ARTIFACT_READ_FAILED',
            message: '产物正文文件读取失败，可能已被移动或删除',
            retryable: true
          }}
          onRetry={onRetry}
        />
      </StyleProvider>
    )

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('产物正文文件读取失败')
    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('无产物与无正文时呈现空态而不是空白区域', () => {
    render(
      <StyleProvider>
        <MarkdownPreview artifact={null} content={null} loading={false} error={null} />
      </StyleProvider>
    )

    expect(screen.getByText('暂无生成结果正文。')).toBeInTheDocument()
    // 无产物时说明行不再拼接文件名，但预览语义保持。
    expect(screen.getByText('等宽原文预览，不做 Markdown 渲染。')).toBeInTheDocument()
  })
})
