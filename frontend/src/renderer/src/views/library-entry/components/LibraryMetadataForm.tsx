import { useId, type FormEvent } from 'react'
import { CircleCheck, PenLine, Save } from 'lucide-react'
import styled from 'styled-components'
import { LIBRARY_DESCRIPTION_MAX_LENGTH, LIBRARY_NAME_MAX_LENGTH } from '@shared/contracts/library'
import { Button } from '../../../components/Button/Button'
import { TextField } from '../../../components/TextField/TextField'
import { TagEditor } from './TagEditor'

export interface LibraryMetadataFormProps {
  name: string
  description: string
  tags: string[]
  nameError?: string
  saving: boolean
  savedMessage: string
  disabled?: boolean
  onNameChange: (value: string) => void
  onDescriptionChange: (value: string) => void
  onTagsChange: (tags: string[]) => void
  onSubmit: (event: FormEvent<HTMLFormElement>) => void
}

const Wrapper = styled.div`
  /* 跟随父级网格高度，与右侧文件信息卡片保持对称。 */
  height: 100%;

  .library-metadata-form__card {
    height: 100%;
    display: flex;
    flex-direction: column;
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .library-metadata-form__header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .library-metadata-form__title,
  .library-metadata-form__note {
    margin: 0;
  }

  .library-metadata-form__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .library-metadata-form__note {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .library-metadata-form__header-mark {
    color: ${({ theme }) => theme.colors.text.link};
  }

  .library-metadata-form__form {
    flex: 1;
    display: grid;
    align-content: start;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
  }

  .library-metadata-form__description-label {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .library-metadata-form__description {
    display: grid;
    gap: ${({ theme }) => theme.spacing.xs};
  }

  .library-metadata-form__textarea {
    min-height: 96px;
    padding: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.primary};
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
    font-family: inherit;
    font-size: ${({ theme }) => theme.typography.sizeSm};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
    resize: vertical;
    transition:
      border-color ${({ theme }) => theme.motion.fast},
      box-shadow ${({ theme }) => theme.motion.fast};
  }

  .library-metadata-form__textarea::placeholder {
    color: ${({ theme }) => theme.colors.text.secondary};
  }

  .library-metadata-form__textarea:focus {
    outline: none;
    border-color: ${({ theme }) => theme.colors.border.focus};
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .library-metadata-form__textarea:disabled {
    color: ${({ theme }) => theme.colors.text.disabled};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .library-metadata-form__description-hint {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .library-metadata-form__actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: ${({ theme }) => theme.spacing.md};
    padding-top: ${({ theme }) => theme.spacing.sm};
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .library-metadata-form__saved-message {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin: 0;
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }
`

// 条目元数据表单：只编辑名称、描述与标签三类信息，
// 长度边界全部取自共享 LIBRARY_* 常量，避免页面自设第二套上限。
export function LibraryMetadataForm({
  name,
  description,
  tags,
  nameError,
  saving,
  savedMessage,
  disabled = false,
  onNameChange,
  onDescriptionChange,
  onTagsChange,
  onSubmit
}: LibraryMetadataFormProps): React.JSX.Element {
  const descriptionId = useId()

  return (
    <Wrapper>
      <section className="library-metadata-form__card" aria-labelledby="library-metadata-title">
        <header className="library-metadata-form__header">
          <div>
            <h2 id="library-metadata-title" className="library-metadata-form__title">
              条目信息
            </h2>
            <p className="library-metadata-form__note">
              名称、描述与标签只用于你在资料库内检索整理，不会用于任何分析。
            </p>
          </div>
          <span className="library-metadata-form__header-mark" aria-hidden="true">
            <PenLine size={20} strokeWidth={1.9} />
          </span>
        </header>
        {/* noValidate 关闭浏览器默认气泡，名称校验统一走中文行内提示（与登录/注册一致）。 */}
        <form className="library-metadata-form__form" onSubmit={onSubmit} noValidate>
          <TextField
            label="名称"
            value={name}
            required
            maxLength={LIBRARY_NAME_MAX_LENGTH}
            error={nameError}
            description={`不超过 ${LIBRARY_NAME_MAX_LENGTH} 个字符`}
            disabled={disabled}
            onChange={(event) => onNameChange(event.target.value)}
          />
          <div className="library-metadata-form__description">
            <label className="library-metadata-form__description-label" htmlFor={descriptionId}>
              描述
            </label>
            <textarea
              id={descriptionId}
              className="library-metadata-form__textarea"
              value={description}
              maxLength={LIBRARY_DESCRIPTION_MAX_LENGTH}
              placeholder="补充这份资料的用途或备注（可选）"
              disabled={disabled}
              onChange={(event) => onDescriptionChange(event.target.value)}
            />
            <p className="library-metadata-form__description-hint">
              不超过 {LIBRARY_DESCRIPTION_MAX_LENGTH} 个字符
            </p>
          </div>
          <TagEditor value={tags} onChange={onTagsChange} disabled={disabled} />
          <div className="library-metadata-form__actions">
            {savedMessage ? (
              <p className="library-metadata-form__saved-message" role="status">
                <CircleCheck size={14} strokeWidth={2.1} aria-hidden="true" />
                {savedMessage}
              </p>
            ) : null}
            <Button
              type="submit"
              variant="primary"
              isLoading={saving}
              loadingLabel="正在保存"
              disabled={disabled}
              leadingIcon={<Save size={16} strokeWidth={2} aria-hidden="true" />}
            >
              保存修改
            </Button>
          </div>
        </form>
      </section>
    </Wrapper>
  )
}
