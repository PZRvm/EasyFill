import type { ReactNode } from 'react'
import { FolderPlus } from 'lucide-react'
import styled from 'styled-components'

export interface EmptyStateProps {
  title: string
  description: string
  action?: ReactNode
}

const Wrapper = styled.div`
  .empty-state__content {
    display: grid;
    justify-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.xxxl} ${({ theme }) => theme.spacing.xl};
    text-align: center;
    border: 1px dashed ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .empty-state__mark {
    width: 44px;
    height: 44px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.link};
    border: 1px solid ${({ theme }) => theme.colors.border.focus};
    border-radius: 50%;
    font-size: ${({ theme }) => theme.typography.sizeLg};
  }

  .empty-state__title,
  .empty-state__description {
    margin: 0;
  }

  .empty-state__title {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .empty-state__description {
    max-width: 420px;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .empty-state__action {
    margin-top: ${({ theme }) => theme.spacing.sm};
  }
`

// EmptyState 为无资料、无任务和无筛选结果提供一致的下一步引导。
export function EmptyState({ title, description, action }: EmptyStateProps): React.JSX.Element {
  return (
    <Wrapper>
      <section className="empty-state__content" aria-label={title}>
        <span className="empty-state__mark" aria-hidden="true">
          <FolderPlus size={22} strokeWidth={1.8} />
        </span>
        <h2 className="empty-state__title">{title}</h2>
        <p className="empty-state__description">{description}</p>
        {action ? <div className="empty-state__action">{action}</div> : null}
      </section>
    </Wrapper>
  )
}
