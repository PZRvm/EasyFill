import type { ReactNode } from 'react'
import { FileText, TriangleAlert } from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import type { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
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
  /** 板块内部下方的动作区（复制正文/导出等按钮，用户实测反馈 2026-09-06
   * 从页面底部移入本板块）；缺省不渲染动作区。 */
  actions?: ReactNode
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

  // 渲染视口：与主题排版对齐的 Markdown 排版（react-markdown 输出语义标签，
  // 样式经 .markdown-render 作用域收敛，不污染页面其他区块）。
  .markdown-render {
    max-height: 720px;
    overflow: auto;
    padding: ${({ theme }) => theme.spacing.md};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.default};
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    line-height: 1.75;
    overflow-wrap: break-word;

    > :first-child {
      margin-top: 0;
    }

    > :last-child {
      margin-bottom: 0;
    }

    h1,
    h2,
    h3,
    h4,
    h5,
    h6 {
      margin: ${({ theme }) => theme.spacing.lg} 0 ${({ theme }) => theme.spacing.sm};
      color: ${({ theme }) => theme.colors.text.primary};
      font-weight: ${({ theme }) => theme.typography.weightBold};
      line-height: 1.4;
    }

    h1 {
      font-size: ${({ theme }) => theme.typography.sizeXl};
    }

    h2 {
      font-size: ${({ theme }) => theme.typography.sizeLg};
    }

    h3 {
      font-size: ${({ theme }) => theme.typography.sizeMd};
    }

    h4,
    h5,
    h6 {
      font-size: ${({ theme }) => theme.typography.sizeSm};
    }

    p {
      margin: ${({ theme }) => theme.spacing.sm} 0;
    }

    ul,
    ol {
      margin: ${({ theme }) => theme.spacing.sm} 0;
      padding-left: ${({ theme }) => theme.spacing.xl};
    }

    li {
      margin: ${({ theme }) => theme.spacing.xs} 0;

      > ul,
      > ol {
        margin: ${({ theme }) => theme.spacing.xs} 0;
      }
    }

    // 链接降级样式：白名单为空期间正文不渲染 <a>（原因见组件注释），
    // span 默认无下划线，仅保留链接色区分正文，cursor 回落为默认非交互。
    .markdown-render__link-plain {
      color: ${({ theme }) => theme.colors.text.link};
      cursor: default;
    }

    blockquote {
      margin: ${({ theme }) => theme.spacing.sm} 0;
      padding: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.md};
      border-left: 3px solid ${({ theme }) => theme.colors.border.default};
      color: ${({ theme }) => theme.colors.text.secondary};

      p {
        margin: ${({ theme }) => theme.spacing.xs} 0;
      }
    }

    code {
      padding: 1px 5px;
      border-radius: ${({ theme }) => theme.radii.sm};
      background: ${({ theme }) => theme.colors.surface.default};
      font-family: ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace;
      font-size: ${({ theme }) => theme.typography.sizeXs};
    }

    pre {
      margin: ${({ theme }) => theme.spacing.sm} 0;
      padding: ${({ theme }) => theme.spacing.md};
      overflow: auto;
      border: 1px solid ${({ theme }) => theme.colors.border.subtle};
      border-radius: ${({ theme }) => theme.radii.md};
      background: ${({ theme }) => theme.colors.surface.default};

      code {
        padding: 0;
        background: none;
      }
    }

    table {
      margin: ${({ theme }) => theme.spacing.sm} 0;
      border-collapse: collapse;
      width: 100%;

      th,
      td {
        padding: ${({ theme }) => theme.spacing.xs} ${({ theme }) => theme.spacing.sm};
        border: 1px solid ${({ theme }) => theme.colors.border.subtle};
        text-align: left;
      }

      th {
        background: ${({ theme }) => theme.colors.surface.raised};
        font-weight: ${({ theme }) => theme.typography.weightMedium};
      }
    }

    hr {
      margin: ${({ theme }) => theme.spacing.md} 0;
      border: none;
      border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
    }

    strong {
      font-weight: ${({ theme }) => theme.typography.weightBold};
    }
  }

  // 动作区插槽样式：反馈文案的 margin 归零由页面级 .task-result__copy-feedback
  // 规则统一承担（styled-components 后代选择器跨组件生效），此处不再重复覆写。
  .markdown-preview__actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.md} ${({ theme }) => theme.spacing.lg};
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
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

// 链接降级为非交互文本：外链白名单（window-security.ts EXTERNAL_LINK_HOST_ALLOWLIST）
// 当前为空，且主窗口 will-navigate 守卫会拦截一切外域跳转，正文里渲染 <a> 点击后
// 既不导航也不转交系统浏览器，用户只会感知"链接坏了"。这里把链接降级为 span 纯
// 文本，保留链接色并经 title 悬浮提示完整 href，避免死链接误导；待产品定义外链
// 白名单后，可恢复渲染 <a> 并经 shell.openExternal 白名单通道交给系统浏览器。
const markdownComponents: Components = {
  a({ href, children }) {
    return (
      <span className="markdown-render__link-plain" title={href}>
        {children}
      </span>
    )
  }
}

// Markdown 预览是 task-result 的私有展示组件：把 readArtifactContent 的正文经
// react-markdown 渲染为排版内容（remark-gfm 支持表格/删除线等 GitHub 方言）。
// react-markdown 默认不渲染原始 HTML（无 rehype-raw），模型输出不会被当作 HTML
// 执行；数据拉取与版本切换由页面负责。
export function MarkdownPreview({
  artifact,
  content,
  loading,
  error,
  onRetry,
  actions
}: MarkdownPreviewProps): React.JSX.Element {
  const note = artifact
    ? `${artifact.fileName} · 按 Markdown 语法渲染预览。`
    : '按 Markdown 语法渲染预览。'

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
            <div className="markdown-render">
              <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                {content.text}
              </ReactMarkdown>
            </div>
          ) : (
            <p className="markdown-preview__state">暂无生成结果正文。</p>
          )}
        </div>

        {actions ? <div className="markdown-preview__actions">{actions}</div> : null}
      </section>
    </Wrapper>
  )
}
