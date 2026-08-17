import { Link } from 'react-router-dom'
import styled from 'styled-components'

const Wrapper = styled.div`
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: ${({ theme }) => theme.spacing.xxxl};

  .not-found__content {
    max-width: 560px;
    text-align: center;
  }

  .not-found__code,
  .not-found__title,
  .not-found__description {
    margin: 0;
  }

  .not-found__code {
    color: ${({ theme }) => theme.colors.text.link};
    font-family: monospace;
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .not-found__title {
    margin-top: ${({ theme }) => theme.spacing.sm};
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .not-found__description {
    margin: ${({ theme }) => theme.spacing.md} 0 ${({ theme }) => theme.spacing.xl};
    color: ${({ theme }) => theme.colors.text.secondary};
  }

  .not-found__link {
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }
`

// index.tsx 直接承载 404 页面，为未知路由提供明确恢复入口。
export function NotFoundView(): React.JSX.Element {
  return (
    <Wrapper>
      <main className="not-found__content">
        <p className="not-found__code">ROUTE / 404</p>
        <h1 className="not-found__title">没有找到这个界面</h1>
        <p className="not-found__description">地址可能已失效，或者该功能尚未加入当前版本。</p>
        <Link className="not-found__link" to="/startup">
          返回启动检查
        </Link>
      </main>
    </Wrapper>
  )
}
