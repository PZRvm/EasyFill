import { useState, type FormEvent } from 'react'
import { Check, Copy, Save, Server } from 'lucide-react'
import styled from 'styled-components'
import type { AppSettings } from '@shared/contracts/settings'
import { Button } from '../../../components/Button/Button'
import { TextField } from '../../../components/TextField/TextField'
import { easyfillApi } from '../../../services/easyfill-api'

interface ClientSettingsFormProps {
  settings: AppSettings
  urlError: string
  saving: boolean
  savedMessage: string
  onChange: (settings: AppSettings) => void
  onSubmit: (event: FormEvent<HTMLFormElement>) => Promise<void>
}

type CopyStatus = 'idle' | 'copied' | 'failed'

const Wrapper = styled.div`
  /* 让左侧配置卡片跟随父级网格高度，与右侧状态卡片保持对称。 */
  height: 100%;

  .client-settings-form__card {
    height: 100%;
    overflow: hidden;
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .client-settings-form__header,
  .client-settings-form__actions {
    display: flex;
    align-items: center;
  }

  .client-settings-form__check-row {
    width: fit-content;
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .client-settings-form__check {
    width: 18px;
    height: 18px;
    margin: 0;
    accent-color: ${({ theme }) => theme.colors.action.primary};
  }

  .client-settings-form__check:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .client-settings-form__header {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .client-settings-form__title,
  .client-settings-form__note,
  .client-settings-form__saved-message {
    margin: 0;
  }

  .client-settings-form__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .client-settings-form__note {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .client-settings-form__form {
    display: grid;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
  }

  .client-settings-form__actions {
    justify-content: flex-end;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .client-settings-form__saved-message {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }
`

// 客户端配置表单只接收公开设置，敏感凭据不会通过组件属性进入 Renderer。
export function ClientSettingsForm({
  settings,
  urlError,
  saving,
  savedMessage,
  onChange,
  onSubmit
}: ClientSettingsFormProps): React.JSX.Element {
  const [copyStatus, setCopyStatus] = useState<CopyStatus>('idle')

  // 仅复制已经展示的只读路径（由 Main 派生），并通过白名单 Preload 能力交给 Main 写入剪贴板。
  async function copyLocalDataPath(): Promise<void> {
    try {
      await easyfillApi.system.copyText(settings.localDataPath)
      setCopyStatus('copied')
    } catch {
      setCopyStatus('failed')
    }
  }

  const copyButtonLabel =
    copyStatus === 'copied' ? '已复制' : copyStatus === 'failed' ? '复制失败' : '复制'

  return (
    <Wrapper>
      <section className="client-settings-form__card" aria-labelledby="client-settings-title">
        <header className="client-settings-form__header">
          <div>
            <h2 id="client-settings-title" className="client-settings-form__title">
              客户端配置
            </h2>
            <p className="client-settings-form__note">仅包含可安全展示和编辑的非敏感设置。</p>
          </div>
          <Server size={20} strokeWidth={1.9} aria-hidden="true" />
        </header>
        <form className="client-settings-form__form" onSubmit={(event) => void onSubmit(event)}>
          <TextField
            label="服务器地址"
            value={settings.flaskBaseUrl}
            error={urlError}
            required
            onChange={(event) => onChange({ ...settings, flaskBaseUrl: event.target.value })}
          />
          <label className="client-settings-form__check-row">
            <input
              className="client-settings-form__check"
              type="checkbox"
              checked={settings.autoCheckUpdates}
              onChange={(event) =>
                onChange({ ...settings, autoCheckUpdates: event.target.checked })
              }
            />
            自动检查应用更新
          </label>
          <TextField
            label="本地存储位置"
            value={settings.localDataPath}
            description="由主进程按应用数据目录派生，此处只读展示。"
            readOnly
            trailingAction={
              <Button
                variant="outlined"
                aria-label="复制本地存储位置"
                leadingIcon={
                  copyStatus === 'copied' ? (
                    <Check size={16} strokeWidth={2} aria-hidden="true" />
                  ) : (
                    <Copy size={16} strokeWidth={2} aria-hidden="true" />
                  )
                }
                onClick={() => void copyLocalDataPath()}
              >
                {copyButtonLabel}
              </Button>
            }
          />
          <div className="client-settings-form__actions">
            {savedMessage ? (
              <p className="client-settings-form__saved-message" role="status">
                {savedMessage}
              </p>
            ) : null}
            <Button
              type="submit"
              variant="primary"
              isLoading={saving}
              loadingLabel="正在保存"
              leadingIcon={<Save size={16} strokeWidth={2} aria-hidden="true" />}
            >
              保存设置
            </Button>
          </div>
        </form>
      </section>
    </Wrapper>
  )
}
