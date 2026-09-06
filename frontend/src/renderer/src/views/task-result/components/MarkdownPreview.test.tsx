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

  it('把正文渲染为 Markdown 排版（标题/列表）并标注预览语义', () => {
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

    // 预览语义显式标注：按 Markdown 语法渲染。
    expect(screen.getByText('Markdown 预览')).toBeInTheDocument()
    expect(screen.getByText(/按 Markdown 语法渲染/)).toBeInTheDocument()
    expect(screen.getByText(/生成结果-v2\.md/)).toBeInTheDocument()

    // Markdown 渲染生效：# 标记消费为标题元素，列表项渲染为 li。
    const body = document.querySelector('.markdown-render')
    expect(body).not.toBeNull()
    expect(body?.querySelector('h1')).toHaveTextContent('易填通生成结果')
    expect(body?.querySelector('li')).toHaveTextContent('来源材料：2 份')
    expect(body?.textContent).not.toContain('#')
    // 未截断时不出现截断提示。
    expect(screen.queryByText(/正文超过读取上限/)).not.toBeInTheDocument()
  })

  it('正文链接降级为非交互文本：不产生可点击 <a>，文本与完整地址保留', () => {
    render(
      <StyleProvider>
        <MarkdownPreview
          artifact={artifact}
          content={{
            text: '参考 [官方文档](https://docs.example.com/guide?a=1) 了解更多。',
            truncated: false
          }}
          loading={false}
          error={null}
        />
      </StyleProvider>
    )

    const body = document.querySelector('.markdown-render')
    expect(body).not.toBeNull()

    // 外链白名单为空 + 导航守卫拦截，链接必须降级为 span 纯文本而非死链接 <a>。
    expect(body?.querySelector('a')).toBeNull()

    // 链接文本保留在降级元素内，title 悬浮提示完整 href 供用户自行复制访问。
    const plain = body?.querySelector('.markdown-render__link-plain')
    expect(plain).not.toBeNull()
    expect(plain).toHaveTextContent('官方文档')
    expect(plain).toHaveAttribute('title', 'https://docs.example.com/guide?a=1')
    expect(body?.textContent).toContain('了解更多')
  })

  it('非 http(s) 协议链接同样降级：mailto 不产生可点击 <a>，title 保留完整地址', () => {
    render(
      <StyleProvider>
        <MarkdownPreview
          artifact={artifact}
          content={{
            text: '疑问请 [邮件联系](mailto:support@example.com) 或回到任务列表。',
            truncated: false
          }}
          loading={false}
          error={null}
        />
      </StyleProvider>
    )

    const body = document.querySelector('.markdown-render')
    expect(body).not.toBeNull()

    // Main 侧外链通道（window-security.ts isAllowedExternalUrl）只认 https 白名单
    // 主机，mailto 等其余协议无法转交系统浏览器，必须降级为非交互 span 而非死链接。
    expect(body?.querySelector('a')).toBeNull()

    // 链接文本与完整地址保留在降级元素内，供用户自行复制使用。
    const plain = body?.querySelector('.markdown-render__link-plain')
    expect(plain).not.toBeNull()
    expect(plain).toHaveTextContent('邮件联系')
    expect(plain).toHaveAttribute('title', 'mailto:support@example.com')
  })

  it('javascript: 等危险协议链接被净化：全文不出现可点击 <a>，文本不被吞掉', () => {
    render(
      <StyleProvider>
        <MarkdownPreview
          artifact={artifact}
          content={{
            text: '模型输出的 [点我](javascript:alert(1)) 不应产生任何可点击锚点。',
            truncated: false
          }}
          loading={false}
          error={null}
        />
      </StyleProvider>
    )

    const body = document.querySelector('.markdown-render')
    expect(body).not.toBeNull()

    // react-markdown 默认 urlTransform 把 javascript: 净化为空串，叠加本组件的
    // span 降级构成双保险：危险协议不产生任何可点击元素，链接文本仍如实展示。
    expect(body?.querySelector('a')).toBeNull()
    expect(body?.textContent).toContain('点我')
  })

  it('actions 插槽渲染在板块内部下方（复制/导出动作区）', () => {
    render(
      <StyleProvider>
        <MarkdownPreview
          artifact={artifact}
          content={{ text: '正文', truncated: false }}
          loading={false}
          error={null}
          actions={<button type="button">导出 Markdown v2</button>}
        />
      </StyleProvider>
    )

    const actionsArea = document.querySelector('.markdown-preview__actions')
    expect(actionsArea).not.toBeNull()
    expect(actionsArea).toHaveTextContent('导出 Markdown v2')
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
    expect(screen.getByText('按 Markdown 语法渲染预览。')).toBeInTheDocument()
  })
})
