import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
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

// 连接配置摘要：保存成功后与表单当前值比对，只有这两项实际变化才使会话失效。
type ConnectionConfig = Pick<AppSettings, 'flaskBaseUrl' | 'backendConnection'>

export function SettingsView(): React.JSX.Element {
  const { handleApiError, logout } = useSession()
  const navigate = useNavigate()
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

  // 修改前的连接配置基线（首次加载/重试加载时快照）：保存时据此判断连接目标是否
  // 变化。仅改自动更新等设置时保存不应打断会话，避免不必要的强制重新登录。
  const connectionBaselineRef = useRef<ConnectionConfig | null>(null)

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
      // 快照加载到的连接配置，作为保存时"是否变化"的比对基线。
      connectionBaselineRef.current = {
        flaskBaseUrl: nextSettings.flaskBaseUrl,
        backendConnection: nextSettings.backendConnection
      }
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
        // 快照加载到的连接配置，作为保存时"是否变化"的比对基线。
        connectionBaselineRef.current = {
          flaskBaseUrl: nextSettings.flaskBaseUrl,
          backendConnection: nextSettings.backendConnection
        }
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
    // 开始新的保存前清空上一次的页内成功提示，避免失败后残留过期反馈。
    setSavedMessage('')
    try {
      // 更新输入契约只接受三项可编辑设置（含阶段 5 的连接模式）；localDataPath 为
      // Main 派生的只读展示项，绝不随表单提交。
      await easyfillApi.settings.update({
        flaskBaseUrl: settings.flaskBaseUrl,
        backendConnection: settings.backendConnection,
        autoCheckUpdates: settings.autoCheckUpdates
      })

      // 仅当连接配置（服务器地址或连接模式）实际变化时，当前会话 Token 才可能对
      // 新后端失效：此时清除会话并跳转登录页，让用户基于新配置重新登录（登出与
      // AppShell 共用同一流程）。基线缺失时按"可能已变化"从严处理，保持旧行为。
      // 其余设置（如自动更新开关）保存不打断当前会话，仅在页内提示保存成功。
      const baseline = connectionBaselineRef.current
      const connectionChanged =
        baseline === null ||
        baseline.flaskBaseUrl !== settings.flaskBaseUrl ||
        baseline.backendConnection !== settings.backendConnection
      if (connectionChanged) {
        await logout('设置已保存，请重新登录。')
        navigate('/login', { replace: true })
        return
      }
      setSavedMessage('设置已保存。')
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
    // 表单再次被编辑后，上一次"保存成功"的提示不再准确，随之清空。
    setSavedMessage('')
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
        {/* 客户端配置与后端连接共用左侧卡片，随同一次"保存设置"提交；仅连接配置
            实际变化时才清除会话并跳转登录页，其余保存留在当前页并给出成功提示。 */}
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
            认证凭据由主进程安全管理，Renderer 只能读取脱敏状态，不能查看或编辑凭据内容。
          </p>
        </div>
      </aside>
    </Wrapper>
  )
}
