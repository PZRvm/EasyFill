import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Settings2, ShieldCheck } from 'lucide-react'
import styled from 'styled-components'
import type { ProviderDescriptor } from '@shared/contracts/provider'
import type { AppSettings } from '@shared/contracts/settings'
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

  .settings-view__eyebrow,
  .settings-view__title,
  .settings-view__description,
  .settings-view__security-title,
  .settings-view__security-copy {
    margin: 0;
  }

  .settings-view__eyebrow {
    color: ${({ theme }) => theme.colors.text.link};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightBold};
    letter-spacing: 0.08em;
  }

  .settings-view__title {
    margin-top: ${({ theme }) => theme.spacing.xs};
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .settings-view__description {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .settings-view__header-mark {
    width: 52px;
    height: 52px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.lg};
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
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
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
      await easyfillApi.settings.update(settings)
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
      setDiagnosticsMessage(`诊断包已准备：${exportPath}`)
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
          <p className="settings-view__eyebrow">CLIENT SETTINGS</p>
          <h1 className="settings-view__title">系统设置</h1>
          <p className="settings-view__description">
            管理公开连接地址、本地存储摘要和 Provider 能力状态。
          </p>
        </div>
        <span className="settings-view__header-mark" aria-hidden="true">
          <Settings2 size={25} strokeWidth={1.8} />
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
            Provider Key、Token 和密码不会进入 Renderer、URL、日志或公开设置 DTO。
          </p>
        </div>
      </aside>
    </Wrapper>
  )
}
