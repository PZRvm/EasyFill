import { Component, type ReactNode } from 'react'
import styled from 'styled-components'
import { Button } from '../components/Button/Button'

interface AppErrorBoundaryProps {
  children: ReactNode
}

interface AppErrorBoundaryState {
  hasError: boolean
}

const Wrapper = styled.div`
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: ${({ theme }) => theme.spacing.xxxl};

  .app-error__panel {
    width: min(560px, 100%);
    padding: ${({ theme }) => theme.spacing.xxl};
    border-left: 4px solid ${({ theme }) => theme.colors.border.danger};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
    box-shadow: ${({ theme }) => theme.shadows.raised};
  }

  .app-error__eyebrow,
  .app-error__title,
  .app-error__description {
    margin: 0;
  }

  .app-error__eyebrow {
    color: ${({ theme }) => theme.colors.text.danger};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightBold};
    letter-spacing: 0.12em;
  }

  .app-error__title {
    margin-top: ${({ theme }) => theme.spacing.sm};
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .app-error__description {
    margin: ${({ theme }) => theme.spacing.md} 0 ${({ theme }) => theme.spacing.xl};
    color: ${({ theme }) => theme.colors.text.secondary};
  }
`

// React Error Boundary 只展示安全文案，不把可能包含敏感数据的异常详情渲染到页面。
export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  state: AppErrorBoundaryState = { hasError: false }

  static getDerivedStateFromError(): AppErrorBoundaryState {
    return { hasError: true }
  }

  componentDidCatch(): void {
    // 真实日志接入前不输出组件参数或用户资料，避免敏感内容进入开发控制台。
  }

  render(): ReactNode {
    if (!this.state.hasError) return this.props.children

    return (
      <Wrapper>
        <main className="app-error__panel">
          <p className="app-error__eyebrow">SAFE RECOVERY</p>
          <h1 className="app-error__title">界面暂时无法继续</h1>
          <p className="app-error__description">
            本地资料没有被修改。你可以重新加载界面，若问题持续出现，请保留当前任务并稍后重试。
          </p>
          <Button variant="primary" onClick={() => window.location.reload()}>
            重新加载界面
          </Button>
        </main>
      </Wrapper>
    )
  }
}
