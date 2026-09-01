import type { ButtonHTMLAttributes, ReactNode } from 'react'
import styled from 'styled-components'

export type ButtonVariant = 'primary' | 'secondary' | 'outlined' | 'tertiary' | 'danger'

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  isLoading?: boolean
  loadingLabel?: string
  leadingIcon?: ReactNode
}

const Wrapper = styled.div`
  display: inline-flex;

  .button__control {
    min-height: 36px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: 0 ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.transparent};
    border-radius: ${({ theme }) => theme.radii.sm};
    white-space: nowrap;
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    line-height: 1;
    transition:
      background ${({ theme }) => theme.motion.fast},
      border-color ${({ theme }) => theme.motion.fast},
      transform ${({ theme }) => theme.motion.fast};
  }

  .button__control:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .button__control:active:not(:disabled) {
    transform: translateY(1px);
  }

  .button__control--primary {
    color: ${({ theme }) => theme.colors.text.inverse};
    background: ${({ theme }) => theme.colors.action.primary};
  }

  .button__control--primary:hover:not(:disabled) {
    background: ${({ theme }) => theme.colors.action.primaryHover};
  }

  .button__control--secondary {
    color: ${({ theme }) => theme.colors.text.primary};
    background: ${({ theme }) => theme.colors.action.secondary};
  }

  .button__control--secondary:hover:not(:disabled) {
    background: ${({ theme }) => theme.colors.action.secondaryHover};
  }

  .button__control--outlined {
    color: ${({ theme }) => theme.colors.text.primary};
    border-color: ${({ theme }) => theme.colors.border.default};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .button__control--outlined:hover:not(:disabled) {
    border-color: ${({ theme }) => theme.colors.border.focus};
  }

  .button__control--tertiary {
    color: ${({ theme }) => theme.colors.text.inverse};
    background: ${({ theme }) => theme.colors.action.tertiary};
  }

  .button__control--danger {
    color: ${({ theme }) => theme.colors.text.inverse};
    background: ${({ theme }) => theme.colors.action.danger};
  }

  .button__control:disabled {
    color: ${({ theme }) => theme.colors.text.disabled};
    border-color: ${({ theme }) => theme.colors.transparent};
    background: ${({ theme }) => theme.colors.action.disabled};
  }

  .button__spinner {
    width: 14px;
    height: 14px;
    border: 2px solid currentColor;
    border-right-color: ${({ theme }) => theme.colors.transparent};
    border-radius: 50%;
    animation: button-spin 700ms linear infinite;
  }

  @keyframes button-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .button__control {
      transition: none;
    }

    .button__spinner {
      animation-duration: 1400ms;
    }
  }
`

// Button 统一处理视觉层级、加载状态和重复点击保护。
export function Button({
  variant = 'secondary',
  isLoading = false,
  loadingLabel = '正在处理',
  leadingIcon,
  disabled,
  type = 'button',
  children,
  className,
  ...buttonProps
}: ButtonProps): React.JSX.Element {
  const controlClassName = ['button__control', `button__control--${variant}`, className]
    .filter(Boolean)
    .join(' ')

  return (
    <Wrapper>
      <button
        {...buttonProps}
        type={type}
        className={controlClassName}
        disabled={disabled || isLoading}
        aria-busy={isLoading}
      >
        {isLoading ? <span className="button__spinner" aria-hidden="true" /> : leadingIcon}
        <span>{isLoading ? loadingLabel : children}</span>
      </button>
    </Wrapper>
  )
}
