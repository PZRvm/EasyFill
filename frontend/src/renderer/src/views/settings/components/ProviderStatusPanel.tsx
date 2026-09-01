import {
  Check,
  CircleAlert,
  CircleHelp,
  Cpu,
  RefreshCw,
  ShieldCheck,
  X,
  type LucideIcon
} from 'lucide-react'
import styled from 'styled-components'
import type { ProviderDescriptor } from '@shared/contracts/provider'
import { Button } from '../../../components/Button/Button'
import { formatBytes } from '../../../features/format'

interface ProviderStatusPanelProps {
  provider: ProviderDescriptor
  checking: boolean
  onCheck: () => Promise<void>
}

interface CapabilityFlag {
  id: string
  label: string
  supported: boolean
}

const healthPresentation: Record<
  ProviderDescriptor['health'],
  { label: string; note: string; tone: string; icon: LucideIcon }
> = {
  healthy: {
    label: '服务可用',
    note: '可进行阶段 1 Mock 流程',
    tone: 'success',
    icon: ShieldCheck
  },
  degraded: { label: '服务受限', note: '部分能力暂不可用', tone: 'warning', icon: CircleAlert },
  unavailable: { label: '服务不可用', note: '请稍后重新检查', tone: 'danger', icon: CircleAlert },
  unknown: { label: '尚未确认', note: '等待 Main 完成检查', tone: 'neutral', icon: CircleHelp }
}

const authStatusLabels: Record<ProviderDescriptor['authStatus'], string> = {
  valid: '认证有效',
  expired: '认证已过期',
  invalid: '认证无效',
  unknown: '尚未确认'
}

const mimeTypeLabels: Readonly<Record<string, string>> = {
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'XLSX',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOCX',
  'application/pdf': 'PDF',
  'text/plain': 'TXT',
  'image/png': 'PNG',
  'image/jpeg': 'JPEG'
}

const Wrapper = styled.div`
  height: 100%;

  .provider-status-panel__card {
    height: 100%;
    overflow: hidden;
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .provider-status-panel__header,
  .provider-status-panel__health,
  .provider-status-panel__row,
  .provider-status-panel__flag {
    display: flex;
    align-items: center;
  }

  .provider-status-panel__header {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .provider-status-panel__title,
  .provider-status-panel__note,
  .provider-status-panel__health-label,
  .provider-status-panel__health-note,
  .provider-status-panel__row-label,
  .provider-status-panel__row-value,
  .provider-status-panel__section-title,
  .provider-status-panel__flag-label,
  .provider-status-panel__mock-title,
  .provider-status-panel__mock-copy {
    margin: 0;
  }

  .provider-status-panel__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .provider-status-panel__note,
  .provider-status-panel__health-note,
  .provider-status-panel__row-label,
  .provider-status-panel__mock-copy {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .provider-status-panel__note,
  .provider-status-panel__health-note,
  .provider-status-panel__mock-copy {
    margin-top: ${({ theme }) => theme.spacing.xs};
  }

  .provider-status-panel__body {
    display: grid;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
  }

  .provider-status-panel__health {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.md};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .provider-status-panel__health--warning {
    background: ${({ theme }) => theme.colors.surface.warning};
  }

  .provider-status-panel__health--danger {
    background: ${({ theme }) => theme.colors.surface.danger};
  }

  .provider-status-panel__health--neutral {
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .provider-status-panel__health-copy {
    display: grid;
    grid-template-columns: 28px minmax(0, 1fr);
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .provider-status-panel__health-mark {
    width: 28px;
    height: 28px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .provider-status-panel__health--warning .provider-status-panel__health-mark {
    color: ${({ theme }) => theme.colors.text.warning};
  }

  .provider-status-panel__health--danger .provider-status-panel__health-mark {
    color: ${({ theme }) => theme.colors.text.danger};
  }

  .provider-status-panel__health--neutral .provider-status-panel__health-mark {
    color: ${({ theme }) => theme.colors.text.secondary};
  }

  .provider-status-panel__health-label,
  .provider-status-panel__section-title,
  .provider-status-panel__mock-title {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .provider-status-panel__identity,
  .provider-status-panel__capacity {
    display: grid;
  }

  .provider-status-panel__row {
    min-height: 36px;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .provider-status-panel__row:last-child {
    border-bottom: 0;
  }

  .provider-status-panel__row-value {
    max-width: 230px;
    overflow: hidden;
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    text-align: right;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .provider-status-panel__section-title {
    margin-bottom: ${({ theme }) => theme.spacing.sm};
  }

  .provider-status-panel__flag-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .provider-status-panel__flag {
    min-height: 38px;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: 0 ${({ theme }) => theme.spacing.sm};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
  }

  .provider-status-panel__flag-mark {
    width: 22px;
    height: 22px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .provider-status-panel__flag-mark--disabled {
    color: ${({ theme }) => theme.colors.text.secondary};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .provider-status-panel__flag-label {
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .provider-status-panel__mock {
    padding: ${({ theme }) => theme.spacing.md};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }
`

// 单文件上限未随能力快照提供时，与其他能力字段一致显示“未提供”占位，而非字节数值。
function formatMaxFileBytes(value: number | undefined): string {
  return value === undefined ? '未提供' : formatBytes(value)
}

function formatCapacity(value: number | undefined, unit: string | undefined): string {
  if (value === undefined) return '未提供'
  const unitLabel = unit === 'token' ? 'token' : unit === 'provider_unit' ? 'Provider 单位' : '单位'
  return `${value.toLocaleString('zh-CN')} ${unitLabel}`
}

function formatMimeTypes(values: string[] | undefined): string {
  if (!values || values.length === 0) return '未提供'
  return values.map((value) => mimeTypeLabels[value] ?? value).join(' / ')
}

// Provider 区域只展示 Main 返回的脱敏直连能力，不提供 URL 或认证凭据编辑入口。
export function ProviderStatusPanel({
  provider,
  checking,
  onCheck
}: ProviderStatusPanelProps): React.JSX.Element {
  const health = healthPresentation[provider.health]
  const HealthIcon = health.icon
  const capabilities = provider.capabilities
  const contextUnit =
    capabilities.contextUnit ?? (capabilities.maxContextTokens !== undefined ? 'token' : undefined)
  const maxContext = capabilities.maxContext ?? capabilities.maxContextTokens
  const flags: CapabilityFlag[] = [
    {
      id: 'native-file-input',
      label: '原生文件输入',
      supported: capabilities.nativeFileInput ?? false
    },
    {
      id: 'structured-output',
      label: '结构化输出',
      supported: capabilities.structuredOutput
    },
    {
      id: 'cancellation',
      label: '任务取消',
      supported: capabilities.supportsCancellation ?? false
    },
    {
      id: 'temporary-file-delete',
      label: '临时文件清理',
      supported: capabilities.supportsTemporaryFileDelete ?? false
    }
  ]

  return (
    <Wrapper>
      <section className="provider-status-panel__card" aria-labelledby="provider-title">
        <header className="provider-status-panel__header">
          <div>
            <h2 id="provider-title" className="provider-status-panel__title">
              模型能力
            </h2>
            <p className="provider-status-panel__note">来自 Main 的脱敏能力快照。</p>
          </div>
          <Cpu size={20} strokeWidth={1.9} aria-hidden="true" />
        </header>
        <div className="provider-status-panel__body">
          <div
            className={`provider-status-panel__health provider-status-panel__health--${health.tone}`}
          >
            <div className="provider-status-panel__health-copy">
              <span className="provider-status-panel__health-mark" aria-hidden="true">
                <HealthIcon size={16} strokeWidth={2} />
              </span>
              <div>
                <p className="provider-status-panel__health-label">{health.label}</p>
                <p className="provider-status-panel__health-note">
                  {health.note} · {authStatusLabels[provider.authStatus]}
                </p>
              </div>
            </div>
            <Button
              variant="outlined"
              isLoading={checking}
              loadingLabel="检查中"
              leadingIcon={<RefreshCw size={15} strokeWidth={2} aria-hidden="true" />}
              onClick={() => void onCheck()}
            >
              重新检查
            </Button>
          </div>

          <div className="provider-status-panel__mock" role="note">
            <p className="provider-status-panel__mock-title">当前为阶段 1 Mock Provider</p>
            <p className="provider-status-panel__mock-copy">
              用于验证直接上下文流程与界面状态；真实模型连接尚未接入。
            </p>
          </div>

          <div className="provider-status-panel__identity">
            <div className="provider-status-panel__row">
              <p className="provider-status-panel__row-label">Provider</p>
              <p className="provider-status-panel__row-value">{provider.displayName}</p>
            </div>
            <div className="provider-status-panel__row">
              <p className="provider-status-panel__row-label">模型</p>
              <p className="provider-status-panel__row-value">{provider.modelId}</p>
            </div>
            <div className="provider-status-panel__row">
              <p className="provider-status-panel__row-label">能力版本</p>
              <p className="provider-status-panel__row-value">
                {provider.capabilityVersion ?? '未提供'}
              </p>
            </div>
          </div>

          <div>
            <h3 className="provider-status-panel__section-title">直接分析能力</h3>
            <div className="provider-status-panel__flag-grid" aria-label="直接分析能力开关">
              {flags.map((flag) => (
                <div className="provider-status-panel__flag" key={flag.id}>
                  <span
                    className={`provider-status-panel__flag-mark${
                      flag.supported ? '' : ' provider-status-panel__flag-mark--disabled'
                    }`}
                    aria-hidden="true"
                  >
                    {flag.supported ? (
                      <Check size={14} strokeWidth={2.2} />
                    ) : (
                      <X size={14} strokeWidth={2.2} />
                    )}
                  </span>
                  <p className="provider-status-panel__flag-label">
                    {flag.label} · {flag.supported ? '支持' : '不支持'}
                  </p>
                </div>
              ))}
            </div>
          </div>

          <div className="provider-status-panel__capacity">
            <h3 className="provider-status-panel__section-title">请求边界</h3>
            <div className="provider-status-panel__row">
              <p className="provider-status-panel__row-label">支持格式</p>
              <p
                className="provider-status-panel__row-value"
                title={formatMimeTypes(capabilities.supportedMimeTypes)}
              >
                {formatMimeTypes(capabilities.supportedMimeTypes)}
              </p>
            </div>
            <div className="provider-status-panel__row">
              <p className="provider-status-panel__row-label">单次文件数</p>
              <p className="provider-status-panel__row-value">
                {capabilities.maxFilesPerRequest ?? '未提供'}
              </p>
            </div>
            <div className="provider-status-panel__row">
              <p className="provider-status-panel__row-label">单文件上限</p>
              <p className="provider-status-panel__row-value">
                {formatMaxFileBytes(capabilities.maxFileBytes)}
              </p>
            </div>
            <div className="provider-status-panel__row">
              <p className="provider-status-panel__row-label">上下文上限</p>
              <p className="provider-status-panel__row-value">
                {formatCapacity(maxContext, contextUnit)}
              </p>
            </div>
            <div className="provider-status-panel__row">
              <p className="provider-status-panel__row-label">输出预留上限</p>
              <p className="provider-status-panel__row-value">
                {formatCapacity(capabilities.maxOutput, contextUnit)}
              </p>
            </div>
          </div>
        </div>
      </section>
    </Wrapper>
  )
}
