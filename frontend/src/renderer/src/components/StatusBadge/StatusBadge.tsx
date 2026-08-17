import { CircleAlert, CircleCheck, CircleDashed, Sparkles, type LucideIcon } from 'lucide-react'
import styled from 'styled-components'
import type { FieldStatus } from '@shared/contracts/task'

const statusLabels: Record<FieldStatus, string> = {
  Confirmed: '已确认',
  Inferred: 'AI 推断',
  Conflict: '存在冲突',
  Missing: '信息缺失'
}

// 字段状态的图标和文案同时呈现，确保不只依赖颜色传达风险。
const statusIcons: Record<FieldStatus, LucideIcon> = {
  Confirmed: CircleCheck,
  Inferred: Sparkles,
  Conflict: CircleAlert,
  Missing: CircleDashed
}

const Wrapper = styled.div`
  display: inline-flex;

  .status-badge__label {
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.xs};
    min-height: 26px;
    padding: 0 ${({ theme }) => theme.spacing.sm};
    border-radius: ${({ theme }) => theme.radii.sm};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .status-badge__label--confirmed {
    color: ${({ theme }) => theme.colors.field.confirmed};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .status-badge__label--inferred {
    color: ${({ theme }) => theme.colors.field.inferred};
    background: ${({ theme }) => theme.colors.statusSurface.inferred};
  }

  .status-badge__label--conflict {
    color: ${({ theme }) => theme.colors.field.conflict};
    background: ${({ theme }) => theme.colors.statusSurface.conflict};
  }

  .status-badge__label--missing {
    color: ${({ theme }) => theme.colors.field.missing};
    background: ${({ theme }) => theme.colors.statusSurface.missing};
  }

  .status-badge__symbol {
    display: inline-flex;
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }
`

// StatusBadge 同时使用符号和中文文字表达状态，避免只依赖颜色区分风险。
export function StatusBadge({ status }: { status: FieldStatus }): React.JSX.Element {
  const StatusIcon = statusIcons[status]

  return (
    <Wrapper>
      <span className={`status-badge__label status-badge__label--${status.toLocaleLowerCase()}`}>
        <span className="status-badge__symbol" aria-hidden="true">
          <StatusIcon size={14} strokeWidth={2.2} />
        </span>
        {statusLabels[status]}
      </span>
    </Wrapper>
  )
}
