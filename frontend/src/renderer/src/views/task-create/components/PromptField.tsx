import { useId, type TextareaHTMLAttributes } from 'react'
import styled from 'styled-components'
import { TASK_PROMPT_MAX_LENGTH } from '@shared/contracts/task'

// 任务提示词输入（PRD §0.8 / §13【3.7/3.8 修订】）：提供给 AI 的提示词，与上传文件
// 同为模型核心输入。生成任务必填（由页面按类型派生错误文案），填表任务选填。
// 本组件只负责受控展示——多行输入、字符计数器、必填标识与错误提示；
// 校验口径（何时必填、何时显示错误）由调用方（use-task-draft）决定。

export interface PromptFieldProps extends Omit<
  TextareaHTMLAttributes<HTMLTextAreaElement>,
  'id' | 'value' | 'onChange' | 'maxLength' | 'placeholder'
> {
  id?: string
  label?: string
  /** 受控值：组件原样回显，计数器按原始长度统计（与 maxLength 同一口径）。 */
  value: string
  /** 只回传原始输入；trim 与落库时机由调用方负责。 */
  onChange: (value: string) => void
  /** 长度上限，默认取契约常量 TASK_PROMPT_MAX_LENGTH（4000）。 */
  maxLength?: number
  /** 空状态提示文案；默认对齐 PRD §13 的任务提示词空状态文案。 */
  placeholder?: string
  /** 字段级说明（如必填/选填口径），展示在输入框下方。 */
  description?: string
  error?: string
}

const DEFAULT_PLACEHOLDER = '告诉 AI 怎么处理这些文件：填写口径、评定标准或特殊要求。'

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.xs};

  .prompt-field__label {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .prompt-field__required {
    margin-left: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.danger};
  }

  .prompt-field__textarea {
    width: 100%;
    min-height: 116px;
    padding: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.md};
    font: inherit;
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
    color: ${({ theme }) => theme.colors.text.primary};
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
    resize: vertical;
    transition:
      border-color ${({ theme }) => theme.motion.fast},
      box-shadow ${({ theme }) => theme.motion.fast};
  }

  .prompt-field__textarea::placeholder {
    color: ${({ theme }) => theme.colors.text.secondary};
  }

  .prompt-field__textarea:focus {
    outline: none;
    border-color: ${({ theme }) => theme.colors.border.focus};
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .prompt-field__textarea--error {
    border-color: ${({ theme }) => theme.colors.border.danger};
  }

  .prompt-field__textarea:disabled {
    color: ${({ theme }) => theme.colors.text.disabled};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  /* 底部行：错误文案靠左、字符计数器靠右，二者互不挤占。 */
  .prompt-field__footer {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .prompt-field__description,
  .prompt-field__error {
    margin: 0;
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .prompt-field__description {
    color: ${({ theme }) => theme.colors.text.secondary};
  }

  .prompt-field__error {
    color: ${({ theme }) => theme.colors.text.danger};
  }

  .prompt-field__counter {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  /* 已达上限时计数器转为警示色，提示不能再继续输入。 */
  .prompt-field__counter--full {
    color: ${({ theme }) => theme.colors.text.danger};
  }
`

// PromptField 自动关联标签、说明与错误信息；必填星号沿用 TextField 的
// aria-hidden 约定（必填语义由 textarea 的 required 属性表达）。
export function PromptField({
  id,
  label = '任务提示词',
  value,
  onChange,
  maxLength = TASK_PROMPT_MAX_LENGTH,
  placeholder = DEFAULT_PLACEHOLDER,
  error,
  description,
  required,
  className,
  ...textareaProps
}: PromptFieldProps): React.JSX.Element {
  const generatedId = useId()
  const inputId = id ?? generatedId
  const descriptionId = description ? `${inputId}-description` : undefined
  const errorId = error ? `${inputId}-error` : undefined
  const describedBy = [descriptionId, errorId].filter(Boolean).join(' ') || undefined
  const counterFull = value.length >= maxLength

  return (
    <Wrapper>
      <label className="prompt-field__label" htmlFor={inputId}>
        {label}
        {required ? (
          <span className="prompt-field__required" aria-hidden="true">
            *
          </span>
        ) : null}
      </label>
      <textarea
        {...textareaProps}
        id={inputId}
        className={[
          'prompt-field__textarea',
          error ? 'prompt-field__textarea--error' : '',
          className
        ]
          .filter(Boolean)
          .join(' ')}
        value={value}
        maxLength={maxLength}
        placeholder={placeholder}
        required={required}
        aria-invalid={Boolean(error)}
        aria-describedby={describedBy}
        onChange={(event) => onChange(event.target.value)}
      />
      {description ? (
        <p id={descriptionId} className="prompt-field__description">
          {description}
        </p>
      ) : null}
      <div className="prompt-field__footer">
        {error ? (
          <p id={errorId} className="prompt-field__error" role="alert">
            {error}
          </p>
        ) : (
          // 占位元素维持计数器始终右对齐，错误出现/消失不引起横向跳动。
          <span />
        )}
        <span
          className={`prompt-field__counter${counterFull ? ' prompt-field__counter--full' : ''}`}
        >{`${value.length} / ${maxLength}`}</span>
      </div>
    </Wrapper>
  )
}
