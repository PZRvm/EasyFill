import { FileText, TriangleAlert } from 'lucide-react'
import styled from 'styled-components'
import type { TaskArtifact, TaskArtifactContent } from '@shared/contracts/task'
import type { EasyFillError } from '@shared/errors'
import { ErrorPanel } from '../../../components/ErrorPanel/ErrorPanel'

interface MarkdownPreviewProps {
  /** 当前选中的 markdown 产物（用于标注预览对象），无产物时为 null */
  artifact: TaskArtifact | null
  /** readArtifactContent 返回的正文（text + truncated），读取中或失败时为 null */
  content: TaskArtifactContent | null
  loading: boolean
  error: EasyFillError | null
  onRetry?: () => void
}

const Wrapper = styled.div`
  overflow: hidden;
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.lg};
  background: ${({ theme }) => theme.colors.surface.raised};

  .markdown-preview__header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .markdown-preview__title,
  .markdown-preview__note {
    margin: 0;
  }

  .markdown-preview__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .markdown-preview__note {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .markdown-preview__truncated {
    display: flex;
    align-items: flex-start;
    gap: ${({ theme }) => theme.spacing.sm};
    margin: ${({ theme }) => theme.spacing.lg} ${({ theme }) => theme.spacing.lg} 0;
    padding: ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.warning};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.warning};
  }

  .markdown-preview__truncated-copy {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .markdown-preview__body {
    padding: ${({ theme }) => theme.spacing.lg};
  }

  // 等宽原文预览：刻意不做 Markdown 渲染（无渲染引擎依赖），保留换行并长行折行。
  .markdown-preview__pre {
    max-height: 460px;
    overflow: auto;
    margin: 0;
    padding: ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.primary};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.default};
    font-family:
      ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace;
    font-size: ${({ theme }) => theme.typography.sizeXs};
    line-height: 1.7;
    white-space: pre-wrap;
    overflow-wrap: break-word;
  }

  .markdown-preview__state {
    margin: 0;
    padding: ${({ theme }) => theme.spacing.xl};
    color: ${({ theme }) => theme.colors.text.secondary};
    border: 1px dashed ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    text-align: center;
  }
`

// Markdown 预览是 task-result 的私有展示组件：只渲染 readArtifactContent 的正文原文
// （等宽 <pre> 块），明确不做 Markdown 渲染引擎；数据拉取与版本切换由页面负责。
export function MarkdownPreview({
  artifact,
  content,
  loading,
  error,
  onRetry
}: MarkdownPreviewProps): React.JSX.Element {
  const note = artifact
    ? `${artifact.fileName} · 等宽原文预览，不做 Markdown 渲染。`
    : '等宽原文预览，不做 Markdown 渲染。'

  return (
    <Wrapper>
      <section aria-labelledby="markdown-preview-title">
        <header className="markdown-preview__header">
          <div>
            <h2 id="markdown-preview-title" className="markdown-preview__title">
              Markdown 预览
            </h2>
            <p className="markdown-preview__note">{note}</p>
          </div>
          <FileText size={20} strokeWidth={1.9} aria-hidden="true" />
        </header>

        {content?.truncated ? (
          // 截断如实提示：预览与复制都只能拿到截断后的正文，完整内容需导出 .md。
          <div className="markdown-preview__truncated" role="alert">
            <TriangleAlert size={16} strokeWidth={2} aria-hidden="true" />
            <p className="markdown-preview__truncated-copy">
              正文超过读取上限（1MB），预览与复制均为截断内容；导出 .md 可获得完整文件。
            </p>
          </div>
        ) : null}

        <div className="markdown-preview__body">
          {error ? (
            <ErrorPanel error={error} onRetry={error.retryable ? onRetry : undefined} />
          ) : loading ? (
            <p className="markdown-preview__state" role="status">
              正在读取 Markdown 正文…
            </p>
          ) : content ? (
            <pre className="markdown-preview__pre">{content.text}</pre>
          ) : (
            <p className="markdown-preview__state">暂无生成结果正文。</p>
          )}
        </div>
      </section>
    </Wrapper>
  )
}
