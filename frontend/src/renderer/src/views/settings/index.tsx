import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { Settings2, ShieldCheck } from 'lucide-react'
import styled from 'styled-components'
import type { ProviderDescriptor } from '@shared/contracts/provider'
import { flaskBaseUrlSchema, type AppSettings } from '@shared/contracts/settings'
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

  .settings-view__resource {
    min-width: 0;
    /* flex 纵向栈：错误/加载面板按内容高度排列，末位子项（表单/诊断面板）
       撑满网格列剩余高度——grid 的 auto 行 + height:100% 无法传导等高，
       左右两张设置卡片才能在同一行内保持一致的卡片边缘。 */
    display: flex;
    flex-direction: column;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .settings-view__resource > * {
    flex: 0 0 auto;
  }

  .settings-view__resource > :last-child {
    flex: 1 1 auto;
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

// 设置、模型和诊断分别加载，任一服务失败不会移除其他区域的可用操作。
export function SettingsView(): React.JSX.Element {
  const { handleApiError, clearLocalSession } = useSession()
  const navigate = useNavigate()
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [provider, setProvider] = useState<ProviderDescriptor | null>(null)
  const [diagnostics, setDiagnostics] = useState<SystemDiagnostics | null>(null)
  const [settingsError, setSettingsError] = useState<EasyFillError | null>(null)
  const [providerError, setProviderError] = useState<EasyFillError | null>(null)
  const [diagnosticsError, setDiagnosticsError] = useState<EasyFillError | null>(null)
  const [saveError, setSaveError] = useState<EasyFillError | null>(null)
  const [exportError, setExportError] = useState<EasyFillError | null>(null)
  const [settingsLoading, setSettingsLoading] = useState(true)
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(true)
  const [checking, setChecking] = useState(true)
  const [urlError, setUrlError] = useState('')
  const [saving, setSaving] = useState(false)
  const [savedMessage, setSavedMessage] = useState('')
  const [exportingDiagnostics, setExportingDiagnostics] = useState(false)
  const [diagnosticsMessage, setDiagnosticsMessage] = useState('')

  // 只比较已保存的服务器地址；编辑、复制以及自动更新开关均不改变连接基线。
  const connectionBaselineRef = useRef<string | null>(null)
  // 各资源独立作废过期请求，防止卸载或后一次重试后，旧响应回写页面。
  const requestRef = useRef({ settings: 0, provider: 0, diagnostics: 0 })

  const loadSettings = useCallback((): Promise<void> => {
    const requestId = ++requestRef.current.settings
    return easyfillApi.settings
      .get()
      .then((nextSettings) => {
        if (requestId !== requestRef.current.settings) return
        setSettings(nextSettings)
        connectionBaselineRef.current = nextSettings.flaskBaseUrl
      })
      .catch((caughtError: unknown) => {
        if (requestId === requestRef.current.settings) {
          setSettingsError(handleApiError(caughtError))
        }
      })
      .finally(() => {
        if (requestId === requestRef.current.settings) setSettingsLoading(false)
      })
  }, [handleApiError])

  const checkProvider = useCallback((): Promise<void> => {
    const requestId = ++requestRef.current.provider
    return easyfillApi.provider
      .getStatus()
      .then((nextProvider) => {
        if (requestId === requestRef.current.provider) setProvider(nextProvider)
      })
      .catch((caughtError: unknown) => {
        if (requestId === requestRef.current.provider) {
          setProviderError(handleApiError(caughtError))
        }
      })
      .finally(() => {
        if (requestId === requestRef.current.provider) setChecking(false)
      })
  }, [handleApiError])

  const loadDiagnostics = useCallback((): Promise<void> => {
    const requestId = ++requestRef.current.diagnostics
    return easyfillApi.system
      .getDiagnostics()
      .then((nextDiagnostics) => {
        if (requestId === requestRef.current.diagnostics) setDiagnostics(nextDiagnostics)
      })
      .catch((caughtError: unknown) => {
        if (requestId === requestRef.current.diagnostics) {
          setDiagnosticsError(handleApiError(caughtError))
        }
      })
      .finally(() => {
        if (requestId === requestRef.current.diagnostics) setDiagnosticsLoading(false)
      })
  }, [handleApiError])

  useEffect(() => {
    // 三项读取并发开始，各自完成即可展示，不等待模型服务恢复。
    void loadSettings()
    void checkProvider()
    void loadDiagnostics()
    const requests = requestRef.current
    return () => {
      requests.settings += 1
      requests.provider += 1
      requests.diagnostics += 1
    }
  }, [checkProvider, loadDiagnostics, loadSettings])

  // 初始加载态由 state 默认值提供，重试仅在用户操作中切换，避免 effect 级联渲染。
  function retrySettings(): void {
    setSettingsLoading(true)
    setSettingsError(null)
    void loadSettings()
  }

  function refreshProvider(): Promise<void> {
    setChecking(true)
    setProviderError(null)
    return checkProvider()
  }

  function retryDiagnostics(): void {
    setDiagnosticsLoading(true)
    setDiagnosticsError(null)
    void loadDiagnostics()
  }

  async function saveSettings(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (!settings || saving) return
    const flaskBaseUrl = settings.flaskBaseUrl.trim()
    // 预检与 Shared 契约同源（快速反馈内嵌凭据/协议/长度问题），避免第三套口径漂移。
    if (!flaskBaseUrlSchema.safeParse(flaskBaseUrl).success) {
      setUrlError('请输入不含认证凭据的完整 http:// 或 https:// 服务地址')
      return
    }
    setUrlError('')

    setSaving(true)
    setSaveError(null)
    setSavedMessage('')
    try {
      // 只提交可编辑的公开设置，本地目录由应用计算，不能随表单写回。
      await easyfillApi.settings.update({
        flaskBaseUrl,
        autoCheckUpdates: settings.autoCheckUpdates
      })

      const connectionChanged = connectionBaselineRef.current !== flaskBaseUrl
      if (connectionChanged) {
        // 设置保存已完成旧凭据与任务流隔离；这里只清本地会话，不向新服务器登出。
        requestRef.current.provider += 1
        requestRef.current.diagnostics += 1
        await clearLocalSession('设置已保存，请重新登录。')
        navigate('/login', { replace: true })
        return
      }
      connectionBaselineRef.current = flaskBaseUrl
      setSettings({ ...settings, flaskBaseUrl })
      setSavedMessage('设置已保存。')
    } catch (caughtError) {
      setSaveError(handleApiError(caughtError))
    } finally {
      setSaving(false)
    }
  }

  async function exportDiagnostics(): Promise<void> {
    setExportingDiagnostics(true)
    setExportError(null)
    setDiagnosticsMessage('')
    try {
      const exportPath = await easyfillApi.system.exportDiagnostics()
      setDiagnosticsMessage(`诊断已导出：${exportPath}`)
    } catch (caughtError) {
      setExportError(handleApiError(caughtError))
    } finally {
      setExportingDiagnostics(false)
    }
  }

  function updateSettings(nextSettings: AppSettings): void {
    setSettings(nextSettings)
    setUrlError('')
    setSaveError(null)
    setSavedMessage('')
  }

  return (
    <Wrapper>
      <header className="settings-view__header">
        <div>
          <h1 className="settings-view__title">系统设置</h1>
          <p className="settings-view__description">
            管理服务器地址与应用偏好，查看当前模型和本地任务诊断。
          </p>
        </div>
        <span className="settings-view__header-mark" aria-hidden="true">
          <Settings2 size={22} strokeWidth={1.9} />
        </span>
      </header>

      <div className="settings-view__grid">
        <div className="settings-view__resource" aria-busy={settingsLoading}>
          {settingsLoading ? <LoadingState label="正在读取客户端设置" /> : null}
          {settingsError ? <ErrorPanel error={settingsError} onRetry={retrySettings} /> : null}
          {saveError ? <ErrorPanel error={saveError} /> : null}
          {settings ? (
            <ClientSettingsForm
              settings={settings}
              urlError={urlError}
              saving={saving}
              savedMessage={savedMessage}
              onChange={updateSettings}
              onSubmit={saveSettings}
            />
          ) : null}
        </div>
        <ProviderStatusPanel
          provider={provider}
          error={providerError}
          checking={checking}
          onCheck={refreshProvider}
        />
      </div>

      <div className="settings-view__resource" aria-busy={diagnosticsLoading}>
        {diagnosticsLoading ? <LoadingState label="正在读取本地诊断" /> : null}
        {diagnosticsError ? (
          <ErrorPanel error={diagnosticsError} onRetry={retryDiagnostics} />
        ) : null}
        {exportError ? <ErrorPanel error={exportError} /> : null}
        {diagnostics ? (
          <SystemDiagnosticsPanel
            diagnostics={diagnostics}
            exporting={exportingDiagnostics}
            exportMessage={diagnosticsMessage}
            onExport={() => void exportDiagnostics()}
          />
        ) : null}
      </div>

      <aside className="settings-view__security">
        <span className="settings-view__security-mark" aria-hidden="true">
          <ShieldCheck size={19} strokeWidth={2} />
        </span>
        <div>
          <p className="settings-view__security-title">敏感凭据不在此页面处理</p>
          <p className="settings-view__security-copy">
            认证凭据由应用安全保存，此页面仅展示认证状态，不能查看或编辑凭据内容。
          </p>
        </div>
      </aside>
    </Wrapper>
  )
}
