import type { ReactNode } from 'react'
import styled from 'styled-components'
import { easyFillLogoUrl } from '../../assets/brand'

export interface AuthLayoutProps {
  eyebrow: string
  title: string
  description: string
  children: ReactNode
  footer?: ReactNode
}

const Wrapper = styled.div`
  min-height: 100vh;
  display: grid;
  grid-template-columns: minmax(320px, 0.9fr) minmax(520px, 1.1fr);
  background: ${({ theme }) => theme.colors.surface.canvas};

  .auth-layout__story {
    position: relative;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    overflow: hidden;
    padding: ${({ theme }) => theme.spacing.xxxl};
    color: ${({ theme }) => theme.colors.text.inverse};
    background: ${({ theme }) => theme.colors.surface.inverted};
  }

  .auth-layout__story::after {
    position: absolute;
    right: -88px;
    bottom: -88px;
    width: 280px;
    height: 280px;
    border: 1px solid ${({ theme }) => theme.colors.action.secondaryHover};
    border-radius: 50%;
    content: '';
  }

  .auth-layout__brand,
  .auth-layout__eyebrow,
  .auth-layout__statement,
  .auth-layout__story-note,
  .auth-layout__title,
  .auth-layout__description {
    margin: 0;
  }

  .auth-layout__brand {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeLg};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .auth-layout__brand-logo {
    width: 36px;
    height: 36px;
    object-fit: cover;
    border-radius: ${({ theme }) => theme.radii.md};
  }

  .auth-layout__story-copy {
    position: relative;
    z-index: 1;
    max-width: 440px;
  }

  .auth-layout__eyebrow {
    color: ${({ theme }) => theme.colors.action.secondaryHover};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightBold};
    letter-spacing: 0.14em;
  }

  .auth-layout__statement {
    margin-top: ${({ theme }) => theme.spacing.md};
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: 36px;
    line-height: 1.35;
  }

  .auth-layout__story-note {
    max-width: 380px;
    color: ${({ theme }) => theme.colors.border.subtle};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }

  .auth-layout__workspace {
    display: grid;
    place-items: center;
    padding: ${({ theme }) => theme.spacing.xxxl};
  }

  .auth-layout__panel {
    width: min(460px, 100%);
    padding: ${({ theme }) => theme.spacing.xxl};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
    box-shadow: ${({ theme }) => theme.shadows.raised};
  }

  .auth-layout__title {
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .auth-layout__description {
    margin-top: ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }

  .auth-layout__body {
    margin-top: ${({ theme }) => theme.spacing.xl};
  }

  .auth-layout__footer {
    margin-top: ${({ theme }) => theme.spacing.xl};
    padding-top: ${({ theme }) => theme.spacing.lg};
    text-align: center;
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }
`

// 登录与注册共享同一可信档案视觉框架，但表单状态仍由各自页面独立管理。
export function AuthLayout({
  eyebrow,
  title,
  description,
  children,
  footer
}: AuthLayoutProps): React.JSX.Element {
  return (
    <Wrapper>
      <aside className="auth-layout__story">
        <div className="auth-layout__brand">
          <img
            className="auth-layout__brand-logo"
            src={easyFillLogoUrl}
            alt=""
            aria-hidden="true"
          />
          <span>易填通</span>
        </div>
        <div className="auth-layout__story-copy">
          <p className="auth-layout__eyebrow">LOCAL · TRACEABLE · CONTROLLED</p>
          <p className="auth-layout__statement">让每一个填写结果，都能回到可信来源。</p>
        </div>
        <p className="auth-layout__story-note">
          原始资料保存在本地，远程服务仅接收完成当前字段所必需的证据片段。
        </p>
      </aside>
      <main className="auth-layout__workspace">
        <section className="auth-layout__panel" aria-labelledby="auth-layout-title">
          <p className="auth-layout__eyebrow">{eyebrow}</p>
          <h1 id="auth-layout-title" className="auth-layout__title">
            {title}
          </h1>
          <p className="auth-layout__description">{description}</p>
          <div className="auth-layout__body">{children}</div>
          {footer ? <footer className="auth-layout__footer">{footer}</footer> : null}
        </section>
      </main>
    </Wrapper>
  )
}
