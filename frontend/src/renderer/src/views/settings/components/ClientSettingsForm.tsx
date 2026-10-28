import { useState, type FormEvent } from 'react'
import { Check, Copy, Save, Server } from 'lucide-react'
import styled from 'styled-components'
import { FLASK_BASE_URL_MAX_LENGTH, type AppSettings } from '@shared/contracts/settings'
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
  min-width: 0;
  height: 100%;

  .client-settings-form__card {
    height: 100%;
    display: flex;
    flex-direction: column;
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
  .client-settings-form__copy-feedback,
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
    flex: 1;
    display: grid;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
  }

  .client-settings-form__copy-feedback {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    overflow-wrap: anywhere;
  }

  .client-settings-form__copy-feedback--failed {
    color: ${({ theme }) => theme.colors.text.danger};
  }

  .client-settings-form__actions {
    justify-content: flex-end;
    gap: ${({ theme }) => theme.spacing.sm};
    /* 与右侧模型服务卡片等高时，保存操作沉到卡片底缘（grid 行 auto margin），
       内容顶部对齐、操作底部对齐，两张卡片视觉节奏一致。 */
    margin-top: auto;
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
  const [pathCopyStatus, setPathCopyStatus] = useState<CopyStatus>('idle')
  const [addressCopyResult, setAddressCopyResult] = useState<{
    value: string
    status: CopyStatus
  }>({ value: '', status: 'idle' })
  // 复制结果与当次可见地址绑定，编辑期间完成的旧复制不能误报新地址已经复制。
  const addressCopyStatus =
    addressCopyResult.value === settings.flaskBaseUrl ? addressCopyResult.status : 'idle'

  /** 复制当前表单中的地址，包括尚未保存的编辑；复制不触发设置提交。 */
  async function copyServerAddress(): Promise<void> {
    const value = settings.flaskBaseUrl
    try {
      await easyfillApi.system.copyText(value)
      setAddressCopyResult({ value, status: 'copied' })
    } catch {
      setAddressCopyResult({ value, status: 'failed' })
    }
  }

  // 只读路径来自公开设置，剪贴板写入统一经过受控能力，反馈与地址复制互不覆盖。
  async function copyLocalDataPath(): Promise<void> {
    try {
      await easyfillApi.system.copyText(settings.localDataPath)
      setPathCopyStatus('copied')
    } catch {
      setPathCopyStatus('failed')
    }
  }

  function copyButtonLabel(status: CopyStatus): string {
    return status === 'copied' ? '已复制' : status === 'failed' ? '复制失败' : '复制'
  }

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
          <div>
            <TextField
              label="服务器地址"
              value={settings.flaskBaseUrl}
              title={settings.flaskBaseUrl}
              description="更改服务器地址并保存后，需要重新登录。"
              error={urlError}
              required
              disabled={saving}
              // 与三层校验共用同一上限，防止整段粘贴的超大字符串进表单状态。
              maxLength={FLASK_BASE_URL_MAX_LENGTH}
              onChange={(event) => onChange({ ...settings, flaskBaseUrl: event.target.value })}
              trailingAction={
                <Button
                  type="button"
                  variant="outlined"
                  aria-label="复制服务器地址"
                  // 契约：空值（含仅空白）禁用复制，避免点击后落入"复制失败"反馈。
                  disabled={!settings.flaskBaseUrl.trim()}
                  leadingIcon={
                    addressCopyStatus === 'copied' ? (
                      <Check size={16} strokeWidth={2} aria-hidden="true" />
                    ) : (
                      <Copy size={16} strokeWidth={2} aria-hidden="true" />
                    )
                  }
                  onClick={() => void copyServerAddress()}
                >
                  {copyButtonLabel(addressCopyStatus)}
                </Button>
              }
            />
            {addressCopyStatus !== 'idle' ? (
              <p
                className={`client-settings-form__copy-feedback${
                  addressCopyStatus === 'failed'
                    ? ' client-settings-form__copy-feedback--failed'
                    : ''
                }`}
                role="status"
              >
                {addressCopyStatus === 'copied'
                  ? '已复制服务器地址。'
                  : '复制服务器地址失败，请重试。'}
              </p>
            ) : null}
          </div>
          <label className="client-settings-form__check-row">
            <input
              className="client-settings-form__check"
              type="checkbox"
              checked={settings.autoCheckUpdates}
              disabled={saving}
              onChange={(event) =>
                onChange({ ...settings, autoCheckUpdates: event.target.checked })
              }
            />
            自动检查应用更新
          </label>
          <TextField
            label="本地存储位置"
            value={settings.localDataPath}
            description="应用数据保存在此目录，此处只读展示。"
            title={settings.localDataPath}
            readOnly
            trailingAction={
              <Button
                type="button"
                variant="outlined"
                aria-label="复制本地存储位置"
                leadingIcon={
                  pathCopyStatus === 'copied' ? (
                    <Check size={16} strokeWidth={2} aria-hidden="true" />
                  ) : (
                    <Copy size={16} strokeWidth={2} aria-hidden="true" />
                  )
                }
                onClick={() => void copyLocalDataPath()}
              >
                {copyButtonLabel(pathCopyStatus)}
              </Button>
            }
          />
          {pathCopyStatus !== 'idle' ? (
            <p
              className={`client-settings-form__copy-feedback${
                pathCopyStatus === 'failed' ? ' client-settings-form__copy-feedback--failed' : ''
              }`}
              role="status"
            >
              {pathCopyStatus === 'copied'
                ? '已复制本地存储位置。'
                : '复制本地存储位置失败，请重试。'}
            </p>
          ) : null}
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
