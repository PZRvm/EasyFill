import { FileText } from 'lucide-react'
import { Link } from 'react-router-dom'
import styled from 'styled-components'
import type { Evidence } from '@shared/contracts/task'

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.md};

  .task-resolve__evidence {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .task-resolve__evidence-meta {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.link};
  }

  .task-resolve__evidence-kind,
  .task-resolve__evidence-location,
  .task-resolve__evidence-excerpt {
    margin: 0;
  }

  .task-resolve__evidence-link {
    width: fit-content;
    color: ${({ theme }) => theme.colors.text.link};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    text-decoration: none;
  }

  .task-resolve__evidence-kind {
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .task-resolve__evidence-location {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-resolve__evidence-excerpt {
    padding-left: ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-left: 2px solid ${({ theme }) => theme.colors.border.focus};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }
`

interface EvidenceListProps {
  evidence: Evidence[]
}

// 来源抽屉内容保持纯展示，便于风险字段切换时复用同一个抽屉容器。
export function EvidenceList({ evidence }: EvidenceListProps): React.JSX.Element {
  return (
    <Wrapper>
      {evidence.map((item) => (
        <article className="task-resolve__evidence" key={item.refId}>
          <div className="task-resolve__evidence-meta">
            <FileText size={16} strokeWidth={1.9} aria-hidden="true" />
            <p className="task-resolve__evidence-kind">
              {item.kind === 'fact'
                ? '结构化 Fact'
                : item.kind === 'document_unit'
                  ? 'DocumentUnit'
                  : '用户补充'}
            </p>
          </div>
          <p className="task-resolve__evidence-location">
            {item.fileName ?? '本次审核'} · {item.location ?? item.refId}
          </p>
          <p className="task-resolve__evidence-excerpt">{item.excerpt ?? '没有可展示的原文片段'}</p>
          {item.fileId ? (
            <Link
              className="task-resolve__evidence-link"
              to={`/library/${encodeURIComponent(item.fileId)}`}
            >
              在资料详情中打开
            </Link>
          ) : null}
        </article>
      ))}
    </Wrapper>
  )
}
