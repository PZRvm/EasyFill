import { useId, useState, type KeyboardEvent } from 'react'
import { X } from 'lucide-react'
import styled from 'styled-components'
import { LIBRARY_TAG_MAX_COUNT, libraryTagSchema } from '@shared/contracts/library'
import { Button } from '../../../components/Button/Button'

export interface TagEditorProps {
  value: string[]
  onChange: (nextTags: string[]) => void
  disabled?: boolean
}

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.xs};

  .tag-editor__label-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .tag-editor__label {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .tag-editor__counter {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
  }

  .tag-editor__list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-wrap: wrap;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .tag-editor__empty {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .tag-editor__chip {
    min-height: 26px;
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.xs};
    padding: 0 ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.primary};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    transition:
      border-color ${({ theme }) => theme.motion.fast},
      background ${({ theme }) => theme.motion.fast};
  }

  .tag-editor__chip:hover:not(:disabled) {
    border-color: ${({ theme }) => theme.colors.border.default};
    background: ${({ theme }) => theme.colors.surface.canvas};
  }

  .tag-editor__chip:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .tag-editor__chip:disabled {
    color: ${({ theme }) => theme.colors.text.disabled};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .tag-editor__chip-mark {
    display: inline-flex;
    color: ${({ theme }) => theme.colors.text.secondary};
  }

  .tag-editor__input-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: stretch;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .tag-editor__input {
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

  .tag-editor__input::placeholder {
    color: ${({ theme }) => theme.colors.text.secondary};
  }

  .tag-editor__input:focus {
    outline: none;
    border-color: ${({ theme }) => theme.colors.border.focus};
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .tag-editor__input:disabled {
    color: ${({ theme }) => theme.colors.text.disabled};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .tag-editor__input-row .button__control {
    min-height: 40px;
  }

  .tag-editor__hint,
  .tag-editor__error {
    margin: 0;
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .tag-editor__hint {
    color: ${({ theme }) => theme.colors.text.secondary};
  }

  .tag-editor__error {
    color: ${({ theme }) => theme.colors.text.danger};
  }
`

// 标签编辑器：chip 形态增删，输入校验复用共享 libraryTagSchema，
// 保证页面行内提示与 IPC 边界的非法标签口径完全一致。
export function TagEditor({
  value,
  onChange,
  disabled = false
}: TagEditorProps): React.JSX.Element {
  const inputId = useId()
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')

  // 提交单个标签：先过 Schema（空值、空格、控制字符、超长），
  // 再查重与数量上限；任一失败都停留在输入框并给出中文行内提示。
  function submitDraft(): void {
    if (disabled) return
    if (draft.length === 0) {
      setError('')
      return
    }

    const parsedTag = libraryTagSchema.safeParse(draft)
    if (!parsedTag.success) {
      setError(parsedTag.error.issues[0]?.message ?? '标签不合法')
      return
    }
    const tag = parsedTag.data
    if (value.includes(tag)) {
      setError('标签已存在')
      return
    }
    if (value.length >= LIBRARY_TAG_MAX_COUNT) {
      setError(`标签最多 ${LIBRARY_TAG_MAX_COUNT} 个`)
      return
    }

    onChange([...value, tag])
    setDraft('')
    setError('')
  }

  function removeTag(tag: string): void {
    if (disabled) return
    onChange(value.filter((item) => item !== tag))
    setError('')
  }

  function handleInputKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key !== 'Enter') return
    // 回车只用于提交标签，不能触发表单的隐式提交（保存）。
    event.preventDefault()
    submitDraft()
  }

  return (
    <Wrapper>
      <div className="tag-editor__label-row">
        <label className="tag-editor__label" htmlFor={inputId}>
          标签
        </label>
        <span className="tag-editor__counter" aria-hidden="true">
          {value.length}/{LIBRARY_TAG_MAX_COUNT}
        </span>
      </div>
      {value.length > 0 ? (
        <ul className="tag-editor__list" aria-label="已有标签">
          {value.map((tag) => (
            <li key={tag}>
              <button
                type="button"
                className="tag-editor__chip"
                disabled={disabled}
                aria-label={`移除标签 ${tag}`}
                onClick={() => removeTag(tag)}
              >
                {tag}
                <span className="tag-editor__chip-mark" aria-hidden="true">
                  <X size={12} strokeWidth={2.2} />
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="tag-editor__empty">尚未添加标签，可在输入框中输入后回车添加。</p>
      )}
      <div className="tag-editor__input-row">
        <input
          id={inputId}
          className="tag-editor__input"
          type="text"
          value={draft}
          disabled={disabled}
          placeholder="输入标签后按回车添加"
          aria-invalid={Boolean(error)}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleInputKeyDown}
        />
        <Button
          type="button"
          variant="secondary"
          disabled={disabled || draft.length === 0}
          onClick={submitDraft}
        >
          添加
        </Button>
      </div>
      {error ? (
        <p className="tag-editor__error" role="alert">
          {error}
        </p>
      ) : (
        <p className="tag-editor__hint">
          每个标签最长 24 个字符，不能包含空格；标签仅用于资料库内筛选。
        </p>
      )}
    </Wrapper>
  )
}
