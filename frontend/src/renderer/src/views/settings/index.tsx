import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Settings2, ShieldCheck } from 'lucide-react'
import styled from 'styled-components'
import type { ProviderDescriptor } from '@shared/contracts/provider'
import type { AppSettings, BackendConnection } from '@shared/contracts/settings'
import type { SystemDiagnostics } from '@shared/contracts/system'
import type { EasyFillError } from '@shared/errors'
import { useSession } from '../../app/providers/session-context'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { LoadingState } from '../../components/LoadingState/LoadingState'
import { easyfillApi } from '../../services/easyfill-api'
import { ClientSettingsForm } from './components/ClientSettingsForm'
import { ProviderStatusPanel } from './components/ProviderStatusPanel'
import { SystemDiagnosticsPanel } from './components/SystemDiagnosticsPanel'

const Wrapper = styled.div`
  max-width: 980px;
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};
  margin: 0 auto;

  .settings-view__header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.xl};
  }

  .settings-view__title,
  .settings-view__description,
  .settings-view__security-title,
  .settings-view__security-copy {
    margin: 0;
  }

  .settings-view__title {
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .settings-view__description {
    max-width: 70ch;
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .settings-view__header-mark {
    width: 44px;
    height: 44px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.link};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .settings-view__grid {
    display: grid;
    /* 两张设置卡片使用完全一致的列宽，并在同一行内拉伸为等高布局。 */
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: ${({ theme }) => theme.spacing.lg};
    align-items: stretch;
  }

  .settings-view__security {
    display: grid;
    grid-template-columns: 38px 1fr;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .settings-view__connection {
    display: grid;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .settings-view__connection-title,
  .settings-view__connection-note,
  .settings-view__connection-option-title,
  .settings-view__connection-option-copy {
    margin: 0;
  }

  .settings-view__connection-title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .settings-view__connection-note {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .settings-view__connection-options {
    display: grid;
    /* 两张模式卡片并排等宽，窄屏退化为单列。 */
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: ${({ theme }) => theme.spacing.md};
  }

  .settings-view__connection-option {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.md};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    cursor: pointer;
  }

  .settings-view__connection-option--active {
    border-color: ${({ theme }) => theme.colors.action.primary};
  }

  .settings-view__connection-radio {
    width: 18px;
    height: 18px;
    margin: 0;
    accent-color: ${({ theme }) => theme.colors.action.primary};
  }

  .settings-view__connection-radio:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .settings-view__connection-option-title {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .settings-view__connection-option-copy {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .settings-view__security-mark {
    width: 38px;
    height: 38px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .settings-view__security-title {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .settings-view__security-copy {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  @media (max-width: 980px) {
    .settings-view__grid {
      grid-template-columns: 1fr;
    }

    .settings-view__connection-options {
      grid-template-columns: 1fr;
    }
  }
`

// 设置页编排公开配置与 Provider 状态，密钥和 Token 从不进入 Renderer DTO。
export function SettingsView(): React.JSX.Element {
  const { handleApiError } = useSession()
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [provider, setProvider] = useState<ProviderDescriptor | null>(null)
  const [diagnostics, setDiagnostics] = useState<SystemDiagnostics | null>(null)
  const [urlError, setUrlError] = useState('')
  const [error, setError] = useState<EasyFillError | null>(null)
  const [loading, setLoading] = useState(true)
  const [checking, setChecking] = useState(false)
  const [saving, setSaving] = useState(false)
  const [savedMessage, setSavedMessage] = useState('')
  const [exportingDiagnostics, setExportingDiagnostics] = useState(false)
  const [diagnosticsMessage, setDiagnosticsMessage] = useState('')

  const loadSettings = useCallback(async (): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      const [nextSettings, nextProvider, nextDiagnostics] = await Promise.all([
        easyfillApi.settings.get(),
        easyfillApi.provider.getStatus(),
        easyfillApi.system.getDiagnostics()
      ])
      setSettings(nextSettings)
      setProvider(nextProvider)
      setDiagnostics(nextDiagnostics)
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setLoading(false)
    }
  }, [handleApiError])

  useEffect(() => {
    let active = true
    void Promise.all([
      easyfillApi.settings.get(),
      easyfillApi.provider.getStatus(),
      easyfillApi.system.getDiagnostics()
    ])
      .then(([nextSettings, nextProvider, nextDiagnostics]) => {
        if (!active) return
        setSettings(nextSettings)
        setProvider(nextProvider)
        setDiagnostics(nextDiagnostics)
      })
      .catch((caughtError: unknown) => {
        if (active) setError(handleApiError(caughtError))
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [handleApiError])

  async function checkProvider(): Promise<void> {
    setChecking(true)
    setError(null)
    try {
      setProvider(await easyfillApi.provider.getStatus())
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setChecking(false)
    }
  }

  async function saveSettings(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (!settings) return
    try {
      const serviceUrl = new URL(settings.flaskBaseUrl)
      if (!['http:', 'https:'].includes(serviceUrl.protocol)) throw new Error('不支持的协议')
      setUrlError('')
    } catch {
      setUrlError('请输入完整的 http:// 或 https:// 服务地址')
      return
    }

    setSaving(true)
    setError(null)
    setSavedMessage('')
    try {
      // 更新输入契约只接受三项可编辑设置（含阶段 5 的连接模式）；localDataPath 为
      // Main 派生的只读展示项，绝不随表单提交。
      await easyfillApi.settings.update({
        flaskBaseUrl: settings.flaskBaseUrl,
        backendConnection: settings.backendConnection,
        autoCheckUpdates: settings.autoCheckUpdates
      })
      setSavedMessage('公开客户端设置已保存')
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setSaving(false)
    }
  }

  async function exportDiagnostics(): Promise<void> {
    setExportingDiagnostics(true)
    setError(null)
    setDiagnosticsMessage('')
    try {
      const exportPath = await easyfillApi.system.exportDiagnostics()
      setDiagnosticsMessage(`诊断已导出：${exportPath}`)
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setExportingDiagnostics(false)
    }
  }

  function updateSettings(nextSettings: AppSettings): void {
    setSettings(nextSettings)
    setUrlError('')
  }

  /** 切换后端连接模式【阶段 5 步骤 9】：只改本地表单态，经"保存设置"随表单持久。 */
  function updateBackendConnection(connection: BackendConnection): void {
    if (settings) updateSettings({ ...settings, backendConnection: connection })
  }

  if (loading) return <LoadingState label="正在读取客户端设置" />

  if (!settings || !provider || !diagnostics) {
    return (
      <Wrapper>
        {error ? <ErrorPanel error={error} onRetry={() => void loadSettings()} /> : null}
      </Wrapper>
    )
  }

  return (
    <Wrapper>
      <header className="settings-view__header">
        <div>
          <h1 className="settings-view__title">系统设置</h1>
          <p className="settings-view__description">
            管理客户端公开配置，并核对直接分析所需的脱敏模型能力与任务诊断。
          </p>
        </div>
        <span className="settings-view__header-mark" aria-hidden="true">
          <Settings2 size={22} strokeWidth={1.9} />
        </span>
      </header>

      {error ? <ErrorPanel error={error} onRetry={() => void loadSettings()} /> : null}

      <div className="settings-view__grid">
        <ClientSettingsForm
          settings={settings}
          urlError={urlError}
          saving={saving}
          savedMessage={savedMessage}
          onChange={updateSettings}
          onSubmit={saveSettings}
        />
        <ProviderStatusPanel provider={provider} checking={checking} onCheck={checkProvider} />
      </div>

      {/* 后端连接模式选择【阶段 5 步骤 9】：与"保存设置"共用一次提交，切换后立即生效。 */}
      <section className="settings-view__connection" aria-labelledby="backend-connection-title">
        <div>
          <h2 id="backend-connection-title" className="settings-view__connection-title">
            后端连接
          </h2>
          <p className="settings-view__connection-note">
            选择客户端的运行模式：修改后需点击“保存设置”生效；真实模式将连接左侧“服务器地址”指向的
            Flask 后端，启动检查也会真实探测后端健康状态。
          </p>
        </div>
        <div
          className="settings-view__connection-options"
          role="radiogroup"
          aria-label="后端连接模式"
        >
          <label
            className={`settings-view__connection-option${
              settings.backendConnection === 'mock'
                ? ' settings-view__connection-option--active'
                : ''
            }`}
          >
            <input
              className="settings-view__connection-radio"
              type="radio"
              name="backend-connection"
              value="mock"
              checked={settings.backendConnection === 'mock'}
              onChange={() => updateBackendConnection('mock')}
            />
            <span>
              <span className="settings-view__connection-option-title">Mock 模式（默认）</span>
              <span className="settings-view__connection-option-copy">
                使用内置 Mock 数据运行全部功能，不连接真实后端；适合演示与离线使用。
              </span>
            </span>
          </label>
          <label
            className={`settings-view__connection-option${
              settings.backendConnection === 'real'
                ? ' settings-view__connection-option--active'
                : ''
            }`}
          >
            <input
              className="settings-view__connection-radio"
              type="radio"
              name="backend-connection"
              value="real"
              checked={settings.backendConnection === 'real'}
              onChange={() => updateBackendConnection('real')}
            />
            <span>
              <span className="settings-view__connection-option-title">真实后端</span>
              <span className="settings-view__connection-option-copy">
                连接上方服务器地址的真实 Flask 后端；连接失败时会如实展示错误，不会退回 Mock 数据。
              </span>
            </span>
          </label>
        </div>
      </section>

      <SystemDiagnosticsPanel
        diagnostics={diagnostics}
        exporting={exportingDiagnostics}
        exportMessage={diagnosticsMessage}
        onExport={() => void exportDiagnostics()}
      />

      <aside className="settings-view__security">
        <span className="settings-view__security-mark" aria-hidden="true">
          <ShieldCheck size={19} strokeWidth={2} />
        </span>
        <div>
          <p className="settings-view__security-title">敏感凭据不在此页面处理</p>
          <p className="settings-view__security-copy">
            认证凭据由主进程安全管理，Renderer 只能读取脱敏状态，不能查看或编辑凭据内容。
          </p>
        </div>
      </aside>
    </Wrapper>
  )
}
