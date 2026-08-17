import { useId, type InputHTMLAttributes, type ReactNode } from 'react'
import styled from 'styled-components'

export interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'id'> {
  id?: string
  label: string
  description?: string
  error?: string
  trailingAction?: ReactNode
}

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.xs};

  .text-field__label {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .text-field__required {
    margin-left: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.danger};
  }

  .text-field__input {
    width: 100%;
    min-height: 40px;
    padding: 0 ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.primary};
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
    transition:
      border-color ${({ theme }) => theme.motion.fast},
      box-shadow ${({ theme }) => theme.motion.fast};
  }

  .text-field__control {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: stretch;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .text-field__action {
    display: flex;
    align-items: stretch;
  }

  .text-field__action button {
    min-height: 40px;
  }

  .text-field__input::placeholder {
    color: ${({ theme }) => theme.colors.text.secondary};
  }

  .text-field__input:focus {
    outline: none;
    border-color: ${({ theme }) => theme.colors.border.focus};
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .text-field__input--error {
    border-color: ${({ theme }) => theme.colors.border.danger};
  }

  .text-field__input:disabled {
    color: ${({ theme }) => theme.colors.text.disabled};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .text-field__description,
  .text-field__error {
    margin: 0;
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .text-field__description {
    color: ${({ theme }) => theme.colors.text.secondary};
  }

  .text-field__error {
    color: ${({ theme }) => theme.colors.text.danger};
  }
`

// TextField 自动关联标签、说明和错误信息，确保读屏软件能够获得完整上下文。
export function TextField({
  id,
  label,
  description,
  error,
  required,
  className,
  trailingAction,
  ...inputProps
}: TextFieldProps): React.JSX.Element {
  const generatedId = useId()
  const inputId = id ?? generatedId
  const descriptionId = description ? `${inputId}-description` : undefined
  const errorId = error ? `${inputId}-error` : undefined
  const describedBy = [descriptionId, errorId].filter(Boolean).join(' ') || undefined

  return (
    <Wrapper>
      <label className="text-field__label" htmlFor={inputId}>
        {label}
        {required ? (
          <span className="text-field__required" aria-hidden="true">
            *
          </span>
        ) : null}
      </label>
      <div className="text-field__control">
        <input
          {...inputProps}
          id={inputId}
          className={['text-field__input', error ? 'text-field__input--error' : '', className]
            .filter(Boolean)
            .join(' ')}
          required={required}
          aria-invalid={Boolean(error)}
          aria-describedby={describedBy}
        />
        {/* 尾部操作与输入框共享一行，适合复制等不改变字段值的辅助动作。 */}
        {trailingAction ? <span className="text-field__action">{trailingAction}</span> : null}
      </div>
      {description ? (
        <p id={descriptionId} className="text-field__description">
          {description}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} className="text-field__error" role="alert">
          {error}
        </p>
      ) : null}
    </Wrapper>
  )
}
