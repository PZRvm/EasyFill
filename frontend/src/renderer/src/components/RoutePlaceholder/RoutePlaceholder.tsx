import { Link } from 'react-router-dom'
import styled from 'styled-components'

export interface RoutePlaceholderProps {
  eyebrow: string
  title: string
  description: string
}

const Wrapper = styled.div`
  min-height: 420px;
  display: grid;
  place-items: center;
  padding: ${({ theme }) => theme.spacing.xxxl};
  text-align: center;
  border: 1px dashed ${({ theme }) => theme.colors.border.default};
  border-radius: ${({ theme }) => theme.radii.lg};
  background: ${({ theme }) => theme.colors.surface.raised};

  .route-placeholder__content {
    max-width: 520px;
  }

  .route-placeholder__eyebrow,
  .route-placeholder__title,
  .route-placeholder__description {
    margin: 0;
  }

  .route-placeholder__eyebrow {
    color: ${({ theme }) => theme.colors.text.link};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightBold};
    letter-spacing: 0.12em;
  }

  .route-placeholder__title {
    margin-top: ${({ theme }) => theme.spacing.sm};
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .route-placeholder__description {
    margin: ${({ theme }) => theme.spacing.md} 0 ${({ theme }) => theme.spacing.xl};
    color: ${({ theme }) => theme.colors.text.secondary};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }

  .route-placeholder__link {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }
`

// 后续步骤的路由先使用明确占位，保证刷新任意已规划 URL 时不会落入 404。
export function RoutePlaceholder({
  eyebrow,
  title,
  description
}: RoutePlaceholderProps): React.JSX.Element {
  return (
    <Wrapper>
      <section className="route-placeholder__content" aria-labelledby="route-placeholder-title">
        <p className="route-placeholder__eyebrow">{eyebrow}</p>
        <h1 id="route-placeholder-title" className="route-placeholder__title">
          {title}
        </h1>
        <p className="route-placeholder__description">{description}</p>
        <Link className="route-placeholder__link" to="/library">
          返回本地资料库
        </Link>
      </section>
    </Wrapper>
  )
}
