import { CircleAlert, CircleHelp, Cpu, RefreshCw, ShieldCheck, type LucideIcon } from 'lucide-react'
import styled from 'styled-components'
import type { ProviderDescriptor } from '@shared/contracts/provider'
import type { EasyFillError } from '@shared/errors'
import { Button } from '../../../components/Button/Button'
import { ErrorPanel } from '../../../components/ErrorPanel/ErrorPanel'
import { formatBytes } from '../../../features/format'

interface ProviderStatusPanelProps {
  provider: ProviderDescriptor | null
  error?: EasyFillError | null
  checking: boolean
  onCheck: () => Promise<void>
}

const healthPresentation: Record<
  ProviderDescriptor['health'],
  { label: string; note: string; tone: string; icon: LucideIcon }
> = {
  healthy: {
    label: '服务可用',
    note: '可以提交分析任务',
    tone: 'success',
    icon: ShieldCheck
  },
  degraded: { label: '服务受限', note: '部分能力暂不可用', tone: 'warning', icon: CircleAlert },
  unavailable: { label: '服务不可用', note: '请稍后重新检查', tone: 'danger', icon: CircleAlert },
  unknown: { label: '尚未确认', note: '请重新检查服务状态', tone: 'neutral', icon: CircleHelp }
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
  min-width: 0;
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
  .provider-status-panel__row {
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
  .provider-status-panel__stale-note {
    margin: 0;
  }

  .provider-status-panel__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .provider-status-panel__note,
  .provider-status-panel__health-note,
  .provider-status-panel__row-label,
  .provider-status-panel__stale-note {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .provider-status-panel__note,
  .provider-status-panel__health-note {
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
  .provider-status-panel__section-title {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .provider-status-panel__identity,
  .provider-status-panel__capacity {
    display: grid;
  }

  .provider-status-panel__row {
    min-width: 0;
    min-height: 36px;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .provider-status-panel__row:last-child {
    border-bottom: 0;
  }

  .provider-status-panel__row-value {
    min-width: 0;
    max-width: 65%;
    padding: ${({ theme }) => theme.spacing.xs} 0;
    overflow-wrap: anywhere;
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    text-align: right;
  }

  .provider-status-panel__section-title {
    margin-bottom: ${({ theme }) => theme.spacing.sm};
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

// 模型身份与请求边界以服务器响应为准；状态未返回时不补造默认模型。
export function ProviderStatusPanel({
  provider,
  error,
  checking,
  onCheck
}: ProviderStatusPanelProps): React.JSX.Element {
  const health = healthPresentation[provider?.health ?? 'unknown']
  const HealthIcon = health.icon
  const capabilities = provider?.capabilities

  return (
    <Wrapper>
      <section className="provider-status-panel__card" aria-labelledby="provider-title">
        <header className="provider-status-panel__header">
          <div>
            <h2 id="provider-title" className="provider-status-panel__title">
              模型服务
            </h2>
            <p className="provider-status-panel__note">查看当前服务器返回的模型与服务状态。</p>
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
                <p className="provider-status-panel__health-label">
                  {provider ? health.label : checking ? '正在检查服务' : '尚未获取服务状态'}
                </p>
                <p className="provider-status-panel__health-note">
                  {provider
                    ? `${health.note} · ${authStatusLabels[provider.authStatus]}`
                    : '请确认服务器地址后重新检查'}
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

          {error ? <ErrorPanel error={error} /> : null}
          {error && provider ? (
            <p className="provider-status-panel__stale-note" role="status">
              刷新失败，以下为上次检查结果。
            </p>
          ) : null}

          {provider && capabilities ? (
            <>
              <div className="provider-status-panel__identity">
                <div className="provider-status-panel__row">
                  <p className="provider-status-panel__row-label">服务商</p>
                  <p className="provider-status-panel__row-value" title={provider.displayName}>
                    {provider.displayName}
                  </p>
                </div>
                <div className="provider-status-panel__row">
                  <p className="provider-status-panel__row-label">模型</p>
                  <p className="provider-status-panel__row-value" title={provider.modelId}>
                    {provider.modelId}
                  </p>
                </div>
                <div className="provider-status-panel__row">
                  <p className="provider-status-panel__row-label">能力版本</p>
                  <p className="provider-status-panel__row-value">
                    {provider.capabilityVersion ?? '未提供'}
                  </p>
                </div>
                <div className="provider-status-panel__row">
                  <p className="provider-status-panel__row-label">最近检查</p>
                  <p className="provider-status-panel__row-value">
                    {provider.checkedAt
                      ? new Date(provider.checkedAt).toLocaleString('zh-CN')
                      : '尚未检查'}
                  </p>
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
                    {formatCapacity(capabilities.maxContext, capabilities.contextUnit)}
                  </p>
                </div>
                <div className="provider-status-panel__row">
                  <p className="provider-status-panel__row-label">输出预留上限</p>
                  <p className="provider-status-panel__row-value">
                    {formatCapacity(capabilities.maxOutput, capabilities.contextUnit)}
                  </p>
                </div>
              </div>
            </>
          ) : null}
        </div>
      </section>
    </Wrapper>
  )
}
