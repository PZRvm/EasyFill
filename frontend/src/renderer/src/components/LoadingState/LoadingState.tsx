import styled from 'styled-components'

export interface LoadingStateProps {
  label?: string
  compact?: boolean
}

const Wrapper = styled.div`
  .loading-state__content {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: ${({ theme }) => theme.spacing.md};
    min-height: 160px;
    color: ${({ theme }) => theme.colors.text.secondary};
  }

  .loading-state__content--compact {
    min-height: auto;
    justify-content: flex-start;
  }

  .loading-state__spinner {
    width: 22px;
    height: 22px;
    border: 3px solid ${({ theme }) => theme.colors.border.subtle};
    border-top-color: ${({ theme }) => theme.colors.action.primary};
    border-radius: 50%;
    animation: loading-state-spin 800ms linear infinite;
  }

  .loading-state__label {
    margin: 0;
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  @keyframes loading-state-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .loading-state__spinner {
      animation-duration: 1600ms;
    }
  }
`

// LoadingState 使用明确动作文本，避免只显示无法解释的旋转图标。
export function LoadingState({
  label = '正在准备数据',
  compact = false
}: LoadingStateProps): React.JSX.Element {
  return (
    <Wrapper>
      <div
        className={`loading-state__content${compact ? ' loading-state__content--compact' : ''}`}
        role="status"
        aria-live="polite"
      >
        <span className="loading-state__spinner" aria-hidden="true" />
        <p className="loading-state__label">{label}</p>
      </div>
    </Wrapper>
  )
}
