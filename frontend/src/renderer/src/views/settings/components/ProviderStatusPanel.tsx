import { Check, CircleAlert, Database, RefreshCw, ShieldCheck, X } from 'lucide-react'
import styled from 'styled-components'
import type { ProviderDescriptor } from '@shared/contracts/provider'
import { Button } from '../../../components/Button/Button'

const capabilityLabels: ReadonlyArray<{
  key: keyof ProviderDescriptor['capabilities']
  label: string
}> = [
  { key: 'structuredOutput', label: '结构化输出' },
  { key: 'textInput', label: '文本输入' },
  { key: 'imageInput', label: '图片输入' },
  { key: 'fileInput', label: '文件输入' },
  { key: 'streaming', label: '流式响应' }
]

interface ProviderStatusPanelProps {
  provider: ProviderDescriptor
  checking: boolean
  onCheck: () => Promise<void>
}

const Wrapper = styled.div`
  /* 让右侧状态卡片占满网格单元，维持两侧一致的外轮廓。 */
  height: 100%;

  .provider-status-panel__card {
    height: 100%;
    overflow: hidden;
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .provider-status-panel__header,
  .provider-status-panel__service,
  .provider-status-panel__health,
  .provider-status-panel__capability {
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
  .provider-status-panel__service-label,
  .provider-status-panel__service-value,
  .provider-status-panel__health-label,
  .provider-status-panel__health-note,
  .provider-status-panel__capability-label {
    margin: 0;
  }

  .provider-status-panel__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .provider-status-panel__note,
  .provider-status-panel__health-note {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .provider-status-panel__body,
  .provider-status-panel__capabilities {
    display: grid;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
  }

  .provider-status-panel__health {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.md};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .provider-status-panel__health--limited {
    background: ${({ theme }) => theme.colors.surface.warning};
  }

  .provider-status-panel__health-copy {
    display: grid;
    grid-template-columns: 28px 1fr;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .provider-status-panel__health-mark {
    width: 28px;
    height: 28px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .provider-status-panel__health--limited .provider-status-panel__health-mark {
    color: ${({ theme }) => theme.colors.text.warning};
  }

  .provider-status-panel__health-label {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .provider-status-panel__service {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding-bottom: ${({ theme }) => theme.spacing.md};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .provider-status-panel__service:last-of-type {
    padding-bottom: 0;
    border-bottom: 0;
  }

  .provider-status-panel__service-label {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .provider-status-panel__service-value {
    max-width: 210px;
    overflow: hidden;
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    text-align: right;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .provider-status-panel__capabilities {
    padding-top: 0;
  }

  .provider-status-panel__capability-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .provider-status-panel__capability {
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.sm};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
  }

  .provider-status-panel__capability-mark {
    width: 24px;
    height: 24px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .provider-status-panel__capability-mark--disabled {
    color: ${({ theme }) => theme.colors.text.secondary};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .provider-status-panel__capability-label {
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }
`

// Provider 区域只展示 Main 返回的脱敏描述，并通过页面回调触发健康检查。
export function ProviderStatusPanel({
  provider,
  checking,
  onCheck
}: ProviderStatusPanelProps): React.JSX.Element {
  const healthy = provider.health === 'healthy'

  return (
    <Wrapper>
      <section className="provider-status-panel__card" aria-labelledby="provider-title">
        <header className="provider-status-panel__header">
          <div>
            <h2 id="provider-title" className="provider-status-panel__title">
              当前 Provider
            </h2>
            <p className="provider-status-panel__note">来自 Main 的脱敏连接摘要。</p>
          </div>
          <Database size={20} strokeWidth={1.9} aria-hidden="true" />
        </header>
        <div className="provider-status-panel__body">
          <div
            className={`provider-status-panel__health${
              healthy ? '' : ' provider-status-panel__health--limited'
            }`}
          >
            <div className="provider-status-panel__health-copy">
              <span className="provider-status-panel__health-mark" aria-hidden="true">
                {healthy ? (
                  <ShieldCheck size={16} strokeWidth={2} />
                ) : (
                  <CircleAlert size={16} strokeWidth={2} />
                )}
              </span>
              <div>
                <p className="provider-status-panel__health-label">
                  {healthy ? '连接正常' : '连接受限'}
                </p>
                <p className="provider-status-panel__health-note">
                  认证状态：{provider.authStatus}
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
          <div className="provider-status-panel__service">
            <p className="provider-status-panel__service-label">Provider</p>
            <p className="provider-status-panel__service-value">{provider.displayName}</p>
          </div>
          <div className="provider-status-panel__service">
            <p className="provider-status-panel__service-label">模型</p>
            <p className="provider-status-panel__service-value">{provider.modelId}</p>
          </div>
          <div className="provider-status-panel__service">
            <p className="provider-status-panel__service-label">Adapter 版本</p>
            <p className="provider-status-panel__service-value">{provider.adapterVersion}</p>
          </div>
          <div className="provider-status-panel__service">
            <p className="provider-status-panel__service-label">最近检查</p>
            <p className="provider-status-panel__service-value">
              {provider.checkedAt
                ? new Date(provider.checkedAt).toLocaleString('zh-CN')
                : '尚未检查'}
            </p>
          </div>
        </div>
        <div className="provider-status-panel__capabilities">
          <div className="provider-status-panel__capability-grid" aria-label="Provider 能力">
            {capabilityLabels.map((capability) => {
              const supported = Boolean(provider.capabilities[capability.key])
              return (
                <div className="provider-status-panel__capability" key={capability.key}>
                  <span
                    className={`provider-status-panel__capability-mark${
                      supported ? '' : ' provider-status-panel__capability-mark--disabled'
                    }`}
                    aria-hidden="true"
                  >
                    {supported ? (
                      <Check size={14} strokeWidth={2.2} />
                    ) : (
                      <X size={14} strokeWidth={2.2} />
                    )}
                  </span>
                  <p className="provider-status-panel__capability-label">{capability.label}</p>
                </div>
              )
            })}
          </div>
        </div>
      </section>
    </Wrapper>
  )
}
