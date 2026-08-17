import { ShieldAlert } from 'lucide-react'
import styled from 'styled-components'
import type { FieldDecision } from '@shared/contracts/task'

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.sm};
  padding: ${({ theme }) => theme.spacing.lg};
  color: ${({ theme }) => theme.colors.text.danger};
  border-left: 4px solid ${({ theme }) => theme.colors.border.danger};
  border-radius: ${({ theme }) => theme.radii.md};
  background: ${({ theme }) => theme.colors.surface.danger};

  .task-review__issue {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    margin: 0;
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }
`

interface ReviewBlockersProps {
  blockers: FieldDecision[]
}

// 阻断提示集中描述无法提交的字段，实际提交校验仍由页面入口执行。
export function ReviewBlockers({ blockers }: ReviewBlockersProps): React.JSX.Element {
  return (
    <Wrapper as="section" aria-label="提交阻断项">
      {blockers.map((field) => (
        <p className="task-review__issue" key={field.fieldId}>
          <ShieldAlert size={16} strokeWidth={2} aria-hidden="true" />
          {field.status === 'Conflict'
            ? `“${field.label}”尚未选择冲突候选或填写结果`
            : `必填字段“${field.label}”仍为空`}
        </p>
      ))}
    </Wrapper>
  )
}
