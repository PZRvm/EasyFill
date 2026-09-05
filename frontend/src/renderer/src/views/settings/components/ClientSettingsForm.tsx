import { useState, type FormEvent } from 'react'
import { Check, Copy, Save, Server } from 'lucide-react'
import styled from 'styled-components'
import type { AppSettings, BackendConnection } from '@shared/contracts/settings'
import { Button } from '../../../components/Button/Button'
import { TextField } from '../../../components/TextField/TextField'
import { easyfillApi } from '../../../services/easyfill-api'

interface ClientSettingsFormProps {
  settings: AppSettings
  urlError: string
  saving: boolean
  /** 保存成功且未触发重登时的页内反馈文案；连接配置变化的保存会直接跳登录页，不经过此提示。 */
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

  .client-settings-form__check:focus-visible,
  .client-settings-form__connection-radio:focus-visible {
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
  .client-settings-form__connection-title,
  .client-settings-form__connection-note,
  .client-settings-form__connection-option-title,
  .client-settings-form__connection-option-copy,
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

  /* 后端连接与客户端配置共用同一张卡片与同一次"保存设置"提交。 */
  .client-settings-form__connection {
    display: grid;
    gap: ${({ theme }) => theme.spacing.md};
    margin: 0;
    padding: 0;
    border: none;
  }

  .client-settings-form__connection-title {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .client-settings-form__connection-note {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .client-settings-form__connection-options {
    display: grid;
    /* 两张模式卡片并排等宽，窄屏退化为单列。 */
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: ${({ theme }) => theme.spacing.md};
  }

  .client-settings-form__connection-option {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.md};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    cursor: pointer;
  }

  .client-settings-form__connection-option--active {
    border-color: ${({ theme }) => theme.colors.action.primary};
  }

  .client-settings-form__connection-radio {
    width: 18px;
    height: 18px;
    margin: 0;
    accent-color: ${({ theme }) => theme.colors.action.primary};
  }

  .client-settings-form__connection-option-title {
    display: block;
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .client-settings-form__connection-option-copy {
    display: block;
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .client-settings-form__actions {
    justify-content: flex-end;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  /* 保存成功提示占据操作行剩余空间并单行截断，保持"保存设置"按钮右对齐。 */
  .client-settings-form__saved-message {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  @media (max-width: 980px) {
    .client-settings-form__connection-options {
      grid-template-columns: 1fr;
    }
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

  /** 切换后端连接模式【阶段 5 步骤 9】：只改本地表单态，经"保存设置"随表单持久。 */
  function updateBackendConnection(connection: BackendConnection): void {
    onChange({ ...settings, backendConnection: connection })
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
          {/* 后端连接模式选择：与上方服务器地址同卡片展示，随"保存设置"一次提交生效。 */}
          <fieldset className="client-settings-form__connection">
            <div>
              <legend className="client-settings-form__connection-title">后端连接</legend>
              <p className="client-settings-form__connection-note">
                选择客户端的运行模式：修改后需点击“保存设置”生效；真实模式将连接上方“服务器地址”指向的
                Flask 后端，启动检查也会真实探测后端健康状态。
              </p>
            </div>
            <div className="client-settings-form__connection-options">
              <label
                className={`client-settings-form__connection-option${
                  settings.backendConnection === 'mock'
                    ? ' client-settings-form__connection-option--active'
                    : ''
                }`}
              >
                <input
                  className="client-settings-form__connection-radio"
                  type="radio"
                  name="backend-connection"
                  value="mock"
                  checked={settings.backendConnection === 'mock'}
                  onChange={() => updateBackendConnection('mock')}
                />
                <span>
                  <span className="client-settings-form__connection-option-title">
                    Mock 模式（默认）
                  </span>
                  <span className="client-settings-form__connection-option-copy">
                    使用内置 Mock 数据运行全部功能，不连接真实后端；适合演示与离线使用。
                  </span>
                </span>
              </label>
              <label
                className={`client-settings-form__connection-option${
                  settings.backendConnection === 'real'
                    ? ' client-settings-form__connection-option--active'
                    : ''
                }`}
              >
                <input
                  className="client-settings-form__connection-radio"
                  type="radio"
                  name="backend-connection"
                  value="real"
                  checked={settings.backendConnection === 'real'}
                  onChange={() => updateBackendConnection('real')}
                />
                <span>
                  <span className="client-settings-form__connection-option-title">真实后端</span>
                  <span className="client-settings-form__connection-option-copy">
                    连接上方服务器地址的真实 Flask 后端；连接失败时会如实展示错误，不会退回 Mock
                    数据。
                  </span>
                </span>
              </label>
            </div>
          </fieldset>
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
            {/* 连接配置未变化的保存在当前页给出成功反馈；变化时由父级清除会话并跳登录页。 */}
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
