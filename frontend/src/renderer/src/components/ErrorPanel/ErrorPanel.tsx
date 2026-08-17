import { CircleAlert } from 'lucide-react'
import styled from 'styled-components'
import type { EasyFillError } from '@shared/errors'
import { Button } from '../Button/Button'

export interface ErrorPanelProps {
  error: EasyFillError
  onRetry?: () => void
}

const Wrapper = styled.div`
  .error-panel__content {
    display: grid;
    grid-template-columns: auto 1fr auto;
    align-items: start;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    color: ${({ theme }) => theme.colors.text.danger};
    border-left: 4px solid ${({ theme }) => theme.colors.border.danger};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.danger};
  }

  .error-panel__mark {
    width: 24px;
    height: 24px;
    display: grid;
    place-items: center;
    border: 1px solid currentColor;
    border-radius: 50%;
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .error-panel__message,
  .error-panel__code {
    margin: 0;
  }

  .error-panel__message {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .error-panel__code {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .error-panel__code-value {
    font-family: monospace;
  }
`

// ErrorPanel 只消费统一 EasyFillError，并根据 retryable 决定是否提供恢复动作。
export function ErrorPanel({ error, onRetry }: ErrorPanelProps): React.JSX.Element {
  const canRetry = error.retryable && onRetry !== undefined

  return (
    <Wrapper>
      <section className="error-panel__content" role="alert" aria-live="assertive">
        <span className="error-panel__mark" aria-hidden="true">
          <CircleAlert size={18} strokeWidth={2.2} />
        </span>
        <div>
          <p className="error-panel__message">{error.message}</p>
          <p className="error-panel__code">
            错误码：<span className="error-panel__code-value">{error.code}</span>
          </p>
        </div>
        {canRetry ? (
          <Button type="button" variant="outlined" onClick={onRetry}>
            重试
          </Button>
        ) : null}
      </section>
    </Wrapper>
  )
}
