import { FileText } from 'lucide-react'
import { Link } from 'react-router-dom'
import styled from 'styled-components'
import type { Evidence } from '@shared/contracts/task'

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.md};

  .task-review__evidence {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .task-review__evidence-meta {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.link};
  }

  .task-review__evidence-kind,
  .task-review__evidence-location,
  .task-review__evidence-excerpt {
    margin: 0;
  }

  .task-review__evidence-link {
    width: fit-content;
    color: ${({ theme }) => theme.colors.text.link};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    text-decoration: none;
  }

  .task-review__evidence-kind {
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .task-review__evidence-location {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-review__evidence-excerpt {
    padding-left: ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-left: 2px solid ${({ theme }) => theme.colors.border.focus};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }
`

interface EvidenceListProps {
  evidence: Evidence[]
}

// 审核来源保持只读，避免抽屉展示逻辑与筛选表格状态相互耦合。
export function EvidenceList({ evidence }: EvidenceListProps): React.JSX.Element {
  return (
    <Wrapper>
      {evidence.map((item) => (
        <article className="task-review__evidence" key={item.refId}>
          <div className="task-review__evidence-meta">
            <FileText size={16} strokeWidth={1.9} aria-hidden="true" />
            <p className="task-review__evidence-kind">
              {item.kind === 'fact' ? '结构化 Fact' : 'DocumentUnit'}
            </p>
          </div>
          <p className="task-review__evidence-location">
            {item.fileName ?? '本次审核'} · {item.location ?? item.refId}
          </p>
          <p className="task-review__evidence-excerpt">{item.excerpt ?? '没有可展示的原文片段'}</p>
          {item.fileId ? (
            <Link
              className="task-review__evidence-link"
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
