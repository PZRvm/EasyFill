import { useEffect, useState } from 'react'
import { ClipboardList, LibraryBig, LogOut, Settings, ShieldCheck, X } from 'lucide-react'
import { NavLink, Outlet, useNavigate } from 'react-router-dom'
import styled from 'styled-components'
import type { ProviderDescriptor } from '@shared/contracts/provider'
import type { StartupCheckResult } from '@shared/contracts/startup'
import type { EasyFillError } from '@shared/errors'
import { easyFillLogoUrl } from '../assets/brand'
import { Button } from '../components/Button/Button'
import { ErrorPanel } from '../components/ErrorPanel/ErrorPanel'
import { easyfillApi } from '../services/easyfill-api'
import { useSession } from './providers/session-context'
import type { AppShellContextValue } from './app-shell-context'

const primaryNavigation = [
  { to: '/library', label: '资料库', icon: LibraryBig },
  { to: '/tasks', label: '填表任务', icon: ClipboardList },
  { to: '/settings', label: '系统设置', icon: Settings }
] as const

const Wrapper = styled.div`
  /* 登录后的应用外壳始终与视口等高，禁止页面内容将窗口本身撑出滚动条。 */
  height: 100vh;
  display: grid;
  grid-template-columns: 224px minmax(0, 1fr);
  overflow: hidden;
  background: ${({ theme }) => theme.colors.surface.canvas};

  .app-shell__sidebar {
    height: 100%;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    padding: ${({ theme }) => theme.spacing.lg} ${({ theme }) => theme.spacing.md};
    border-right: 1px solid ${({ theme }) => theme.colors.border.subtle};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .app-shell__brand {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.md};
    min-height: 52px;
    padding: 0 ${({ theme }) => theme.spacing.md} ${({ theme }) => theme.spacing.lg};
  }

  .app-shell__brand-mark {
    width: 28px;
    height: 28px;
    flex: 0 0 auto;
    object-fit: cover;
    border-radius: ${({ theme }) => theme.radii.sm};
  }

  .app-shell__brand-name,
  .app-shell__brand-note,
  .app-shell__status-label,
  .app-shell__status-detail,
  .app-shell__user-name,
  .app-shell__user-account {
    margin: 0;
  }

  .app-shell__brand-name {
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    color: ${({ theme }) => theme.colors.text.link};
    font-size: ${({ theme }) => theme.typography.sizeMd};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .app-shell__brand-note {
    display: none;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .app-shell__nav {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    margin-top: ${({ theme }) => theme.spacing.sm};
  }

  .app-shell__nav-link {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.md};
    min-height: 48px;
    padding: 0 ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-radius: ${({ theme }) => theme.radii.md};
    font-size: ${({ theme }) => theme.typography.sizeMd};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    text-decoration: none;
  }

  .app-shell__nav-link:hover,
  .app-shell__nav-link:focus-visible {
    color: ${({ theme }) => theme.colors.text.primary};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .app-shell__nav-link:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .app-shell__nav-link--active {
    color: ${({ theme }) => theme.colors.text.inverse};
    background: ${({ theme }) => theme.colors.action.primary};
    box-shadow: ${({ theme }) => theme.shadows.raised};
  }

  /* 当前路由已由蓝色高亮表达，悬停时不再叠加第二种视觉状态。 */
  .app-shell__nav-link--active:hover {
    color: ${({ theme }) => theme.colors.text.inverse};
    background: ${({ theme }) => theme.colors.action.primary};
  }

  .app-shell__sidebar-status {
    margin-top: auto;
    padding: ${({ theme }) => theme.spacing.md};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .app-shell__status-dot {
    width: 8px;
    height: 8px;
    flex: 0 0 auto;
    background: ${({ theme }) => theme.colors.action.primary};
    border-radius: 50%;
  }

  .app-shell__status-dot--degraded,
  .app-shell__status-dot--unknown {
    background: ${({ theme }) => theme.colors.action.tertiary};
  }

  .app-shell__status-dot--healthy {
    background: ${({ theme }) => theme.colors.fileStatus.parsed};
  }

  .app-shell__status-dot--unavailable {
    background: ${({ theme }) => theme.colors.action.danger};
  }

  .app-shell__status-label {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.link};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .app-shell__status-detail {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .app-shell__workspace {
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .app-shell__header {
    height: 68px;
    flex: 0 0 68px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.xl};
    padding: 0 ${({ theme }) => theme.spacing.xl};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .app-shell__service-list {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .app-shell__service-pill {
    min-height: 34px;
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: 0 ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.primary};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: 999px;
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .app-shell__service-pill--provider {
    color: ${({ theme }) => theme.colors.text.link};
    border-color: ${({ theme }) => theme.colors.border.focus};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .app-shell__user {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .app-shell__user-copy {
    text-align: right;
  }

  .app-shell__user-name {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .app-shell__user-account {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .app-shell__notice {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.xl};
    color: ${({ theme }) => theme.colors.text.warning};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
    background: ${({ theme }) => theme.colors.surface.warning};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .app-shell__notice-dismiss {
    color: currentColor;
    border: 0;
    background: ${({ theme }) => theme.colors.transparent};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .app-shell__main {
    /* 顶栏、提示和侧边栏保持固定，只允许路由页面所在的 main 区域滚动。 */
    min-height: 0;
    flex: 1 1 auto;
    overflow: auto;
    scrollbar-gutter: stable;
    padding: ${({ theme }) => theme.spacing.xl} ${({ theme }) => theme.spacing.xxl};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .app-shell__global-error {
    flex: 0 0 auto;
    padding: ${({ theme }) => theme.spacing.lg} ${({ theme }) => theme.spacing.xl} 0;
  }
`

// AppShell 提供所有登录后页面共享的导航、服务状态、用户信息和全局提示区域。
export function AppShell(): React.JSX.Element {
  const navigate = useNavigate()
  const { session, notice, dismissNotice, logout, handleApiError } = useSession()
  const [provider, setProvider] = useState<ProviderDescriptor | null>(null)
  const [startup, setStartup] = useState<StartupCheckResult | null>(null)
  const [loggingOut, setLoggingOut] = useState(false)
  const [shellError, setShellError] = useState<EasyFillError | null>(null)

  useEffect(() => {
    let active = true
    // 两类服务状态相互独立，并行读取可避免 AppShell 出现串行等待。
    void Promise.all([easyfillApi.provider.getStatus(), easyfillApi.system.checkStartup()])
      .then(([nextProvider, nextStartup]) => {
        if (active) {
          setProvider(nextProvider)
          setStartup(nextStartup)
        }
      })
      .catch((error: unknown) => {
        if (active) setShellError(handleApiError(error))
      })

    return () => {
      active = false
    }
  }, [handleApiError])

  async function handleLogout(): Promise<void> {
    setLoggingOut(true)
    try {
      await logout()
      navigate('/login', { replace: true })
    } catch (error) {
      setShellError(handleApiError(error))
    } finally {
      setLoggingOut(false)
    }
  }

  const providerHealth = provider?.health ?? 'unknown'
  const localService = startup?.services.find((service) => service.id === 'local-service')
  const localServiceHealthy = localService?.status === 'ready'
  const providerDetail = provider
    ? `AI 通道：${provider.displayName} · ${provider.health === 'healthy' ? '连接正常' : '状态受限'}`
    : 'AI 通道：正在检查'
  const outletContext: AppShellContextValue = {
    provider,
    startup,
    aiTaskAvailable: provider?.health === 'healthy' && localServiceHealthy
  }

  return (
    <Wrapper>
      <aside className="app-shell__sidebar">
        <div className="app-shell__brand">
          <img className="app-shell__brand-mark" src={easyFillLogoUrl} alt="" aria-hidden="true" />
          <div>
            <p className="app-shell__brand-name">易填通</p>
            <p className="app-shell__brand-note">本地可信填表工作台</p>
          </div>
        </div>

        <nav className="app-shell__nav" aria-label="主要导航">
          {primaryNavigation.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }) =>
                `app-shell__nav-link${isActive ? ' app-shell__nav-link--active' : ''}`
              }
            >
              <item.icon size={20} strokeWidth={1.9} aria-hidden="true" />
              {item.label}
            </NavLink>
          ))}
        </nav>

        <div className="app-shell__sidebar-status" aria-label="服务状态">
          <p className="app-shell__status-label">
            <ShieldCheck size={14} strokeWidth={2} aria-hidden="true" />
            LOCAL-ONLY
          </p>
          <p className="app-shell__status-detail">本地加密环境内运行，原始资料不离开设备。</p>
        </div>
      </aside>

      <div className="app-shell__workspace">
        <header className="app-shell__header">
          <div className="app-shell__service-list" aria-label="当前服务状态">
            <span className="app-shell__service-pill">
              <span
                className={`app-shell__status-dot app-shell__status-dot--${
                  localServiceHealthy ? 'healthy' : localService ? 'degraded' : 'unknown'
                }`}
                aria-hidden="true"
              />
              本地服务：
              {localServiceHealthy ? '运行中' : localService ? '状态受限' : '正在检查'}
            </span>
            <span className="app-shell__service-pill app-shell__service-pill--provider">
              <span
                className={`app-shell__status-dot app-shell__status-dot--${providerHealth}`}
                aria-hidden="true"
              />
              {providerDetail}
            </span>
          </div>
          <div className="app-shell__user">
            <div className="app-shell__user-copy">
              <p className="app-shell__user-name">{session?.user.displayName}</p>
              <p className="app-shell__user-account">{session?.user.account}</p>
            </div>
            <Button
              variant="outlined"
              isLoading={loggingOut}
              loadingLabel="正在退出"
              leadingIcon={<LogOut size={16} strokeWidth={2} aria-hidden="true" />}
              onClick={() => void handleLogout()}
            >
              退出
            </Button>
          </div>
        </header>

        {notice ? (
          <div className="app-shell__notice" role="status">
            <span>{notice}</span>
            <button
              className="app-shell__notice-dismiss"
              type="button"
              onClick={dismissNotice}
              aria-label="关闭提示"
            >
              <X size={16} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
        ) : null}

        {shellError ? (
          <div className="app-shell__global-error">
            <ErrorPanel error={shellError} />
          </div>
        ) : null}

        <main className="app-shell__main">
          <Outlet context={outletContext} />
        </main>
      </div>
    </Wrapper>
  )
}
