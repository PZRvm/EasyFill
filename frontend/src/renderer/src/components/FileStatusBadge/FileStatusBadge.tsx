import {
  CircleAlert,
  CircleCheck,
  Clock3,
  LoaderCircle,
  ScanText,
  type LucideIcon
} from 'lucide-react'
import styled from 'styled-components'
import type { ParseStatus } from '@shared/contracts/library'

const statusLabels: Record<ParseStatus, string> = {
  queued: '等待解析',
  parsing: '解析中',
  parsed: '已解析',
  empty: '已处理 · 无文本',
  failed: '解析失败'
}

// 解析状态使用固定的 Lucide 图标映射，保证表格内的图标线宽和尺寸一致。
const statusIcons: Record<ParseStatus, LucideIcon> = {
  queued: Clock3,
  parsing: LoaderCircle,
  parsed: CircleCheck,
  empty: ScanText,
  failed: CircleAlert
}

const Wrapper = styled.div`
  display: inline-flex;

  .file-status__label {
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.xs};
    min-height: 26px;
    padding: 0 ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .file-status__label--parsed {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .file-status__label--parsing {
    color: ${({ theme }) => theme.colors.fileStatus.processing};
    background: ${({ theme }) => theme.colors.fileStatus.processingSurface};
  }

  .file-status__label--failed {
    color: ${({ theme }) => theme.colors.field.conflict};
    background: ${({ theme }) => theme.colors.statusSurface.conflict};
  }

  .file-status__symbol {
    display: inline-flex;
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .file-status__label--parsing .file-status__symbol {
    animation: file-status-spin 1s linear infinite;
  }

  @keyframes file-status-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .file-status__label--parsing .file-status__symbol {
      animation: none;
    }
  }
`

// 文件状态同时显示符号与中文文案，空内容图片属于成功处理而不是系统错误。
export function FileStatusBadge({ status }: { status: ParseStatus }): React.JSX.Element {
  const StatusIcon = statusIcons[status]

  return (
    <Wrapper>
      <span className={`file-status__label file-status__label--${status}`}>
        <span className="file-status__symbol" aria-hidden="true">
          <StatusIcon size={14} strokeWidth={2.2} />
        </span>
        {statusLabels[status]}
      </span>
    </Wrapper>
  )
}
