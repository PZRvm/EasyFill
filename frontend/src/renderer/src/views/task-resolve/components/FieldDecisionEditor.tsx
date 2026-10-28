import { PencilLine, Save, Sparkles } from 'lucide-react'
import styled from 'styled-components'
import { REVIEW_INPUT_MAX_LENGTH } from '@shared/contracts/task'
import type { FieldDecision, ReviewDecisionInput } from '@shared/contracts/task'
import { Button } from '../../../components/Button/Button'

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.sm};

  .task-resolve__editor-label {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-resolve__input,
  .task-resolve__textarea {
    width: 100%;
    padding: ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.primary};
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .task-resolve__input {
    min-height: 42px;
  }

  .task-resolve__textarea {
    min-height: 104px;
    resize: vertical;
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }

  .task-resolve__input:focus-visible,
  .task-resolve__textarea:focus-visible {
    outline: none;
    border-color: ${({ theme }) => theme.colors.border.focus};
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-resolve__field-error {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.danger};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-resolve__editor-help {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-resolve__actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: ${({ theme }) => theme.spacing.sm};
  }
`

interface FieldDecisionEditorProps {
  field: FieldDecision
  draft: string
  error?: string
  saving: boolean
  /** 本字段是否处于 AI 草稿流式生成中（页面级会话：同一时刻至多一个字段在生成）。 */
  generating?: boolean
  /** 生成中逐字累积的草稿文本：Provider 推送增量原文，不预置不加工（进度不撒谎）。 */
  streamedDraft?: string
  /** 传入且字段为 Missing 时才渲染「AI生成」按钮；生成期间其它字段由页面传 undefined 隐藏。 */
  onGenerateDraft?: () => void
  onDraftChange: (value: string) => void
  onSave: (input: ReviewDecisionInput) => void
}

// 编辑区每次只上送一个结构化人工动作，草稿文本由页面从 Main 快照恢复。
// AI 草稿只负责流式呈现与锁定：完成回填、失败回滚均由页面驱动，编辑器自身无终态逻辑。
export function FieldDecisionEditor({
  field,
  draft,
  error,
  saving,
  generating = false,
  streamedDraft,
  onGenerateDraft,
  onDraftChange,
  onSave
}: FieldDecisionEditorProps): React.JSX.Element {
  const inputId = `draft-${field.fieldId}`
  // 生成性 Confirmed（服务端 generative 字段：Confirmed+requiresReview）按"可接受
  // 或编辑的 AI 产出"呈现——多行文本、接受动作与"保存修改"口径与 Inferred 一致；
  // 无需把关的普通 Confirmed 字段不进风险卡列表，不经过本编辑器。
  const reviewableGenerated =
    field.status === 'Inferred' || (field.status === 'Confirmed' && field.requiresReview)
  // 生成中输入框只读：显示内容由流事件驱动（streamedDraft），人工输入被禁用。
  const inputValue = generating ? (streamedDraft ?? '') : draft
  // 生成中本字段全部按钮禁用（保存/保持为空/接受推断），AI生成 按钮经 isLoading 转加载态。
  const actionsDisabled = saving || generating

  return (
    <Wrapper>
      <label className="task-resolve__editor-label" htmlFor={inputId}>
        {reviewableGenerated ? '推断结果（可接受或编辑）' : '手动填写'}
      </label>
      {reviewableGenerated ? (
        <textarea
          id={inputId}
          className="task-resolve__textarea"
          value={inputValue}
          disabled={saving || generating}
          maxLength={REVIEW_INPUT_MAX_LENGTH}
          aria-invalid={Boolean(error)}
          onChange={(event) => onDraftChange(event.target.value)}
        />
      ) : (
        <input
          id={inputId}
          className="task-resolve__input"
          value={inputValue}
          disabled={saving || generating}
          maxLength={REVIEW_INPUT_MAX_LENGTH}
          aria-invalid={Boolean(error)}
          placeholder={field.status === 'Missing' ? '补充字段内容' : '输入可信结果'}
          onChange={(event) => onDraftChange(event.target.value)}
        />
      )}
      <p className="task-resolve__editor-help">
        {field.required
          ? '必填字段必须保存一个非空值，不能保持为空。'
          : '如果没有合适内容，可明确选择保持为空。'}
      </p>
      {error ? (
        <p className="task-resolve__field-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="task-resolve__actions">
        {field.status === 'Missing' && onGenerateDraft ? (
          <Button
            variant="outlined"
            isLoading={generating}
            loadingLabel="正在生成"
            leadingIcon={<Sparkles size={15} strokeWidth={2} aria-hidden="true" />}
            onClick={onGenerateDraft}
          >
            AI生成
          </Button>
        ) : null}
        {reviewableGenerated && field.proposedValue !== undefined ? (
          <Button
            variant="outlined"
            disabled={actionsDisabled}
            leadingIcon={<Sparkles size={15} strokeWidth={2} aria-hidden="true" />}
            onClick={() => onSave({ fieldId: field.fieldId, action: 'accept' })}
          >
            {field.status === 'Confirmed' ? '接受生成内容' : '接受推断'}
          </Button>
        ) : null}
        {!field.required ? (
          <Button
            variant="outlined"
            disabled={actionsDisabled}
            onClick={() => onSave({ fieldId: field.fieldId, action: 'keep_empty' })}
          >
            明确保持为空
          </Button>
        ) : null}
        <Button
          variant="primary"
          disabled={actionsDisabled}
          isLoading={saving}
          loadingLabel="正在保存"
          leadingIcon={
            reviewableGenerated ? (
              <PencilLine size={15} strokeWidth={2} aria-hidden="true" />
            ) : (
              <Save size={15} strokeWidth={2} aria-hidden="true" />
            )
          }
          onClick={() => onSave({ fieldId: field.fieldId, action: 'manual_input', value: draft })}
        >
          {reviewableGenerated ? '保存修改' : '保存内容'}
        </Button>
      </div>
    </Wrapper>
  )
}
