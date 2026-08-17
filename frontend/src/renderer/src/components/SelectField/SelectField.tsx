import { useId, type SelectHTMLAttributes } from 'react'
import { ChevronDown } from 'lucide-react'
import styled from 'styled-components'

export interface SelectOption {
  label: string
  value: string
}

export interface SelectFieldProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'id'> {
  id?: string
  label: string
  options: readonly SelectOption[]
  error?: string
}

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.xs};

  .select-field__label {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .select-field__control-wrap {
    position: relative;
  }

  .select-field__control {
    width: 100%;
    min-height: 40px;
    padding: 0 ${({ theme }) => theme.spacing.xxxl} 0 ${({ theme }) => theme.spacing.md};
    appearance: none;
    color: ${({ theme }) => theme.colors.text.primary};
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .select-field__chevron {
    position: absolute;
    top: 50%;
    right: ${({ theme }) => theme.spacing.lg};
    display: inline-flex;
    color: ${({ theme }) => theme.colors.text.secondary};
    pointer-events: none;
    transform: translateY(-50%);
  }

  .select-field__control:focus {
    outline: none;
    border-color: ${({ theme }) => theme.colors.border.focus};
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .select-field__control--error {
    border-color: ${({ theme }) => theme.colors.border.danger};
  }

  .select-field__error {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.danger};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }
`

// SelectField 统一原生下拉框的标签、错误提示和键盘焦点样式。
export function SelectField({
  id,
  label,
  options,
  error,
  className,
  ...selectProps
}: SelectFieldProps): React.JSX.Element {
  const generatedId = useId()
  const selectId = id ?? generatedId
  const errorId = error ? `${selectId}-error` : undefined

  return (
    <Wrapper>
      <label className="select-field__label" htmlFor={selectId}>
        {label}
      </label>
      <div className="select-field__control-wrap">
        <select
          {...selectProps}
          id={selectId}
          className={[
            'select-field__control',
            error ? 'select-field__control--error' : '',
            className
          ]
            .filter(Boolean)
            .join(' ')}
          aria-invalid={Boolean(error)}
          aria-describedby={errorId}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        {/* 自定义图标替代系统箭头，便于统一线宽并精确控制右侧间距。 */}
        <span className="select-field__chevron" aria-hidden="true">
          <ChevronDown size={16} strokeWidth={2} />
        </span>
      </div>
      {error ? (
        <p id={errorId} className="select-field__error" role="alert">
          {error}
        </p>
      ) : null}
    </Wrapper>
  )
}
