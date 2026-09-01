import { useEffect, useState } from 'react'
import {
  Bot,
  CheckCircle2,
  CircleAlert,
  CircleHelp,
  CircleX,
  ClipboardList,
  HardDrive,
  LogOut,
  Settings,
  ShieldCheck,
  X,
  type LucideIcon
} from 'lucide-react'
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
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
  { to: '/tasks', label: '填表任务', icon: ClipboardList },
  { to: '/settings', label: '系统设置', icon: Settings }
] as const

const serviceStatusLabels: Record<ProviderDescriptor['health'], string> = {
  unknown: '正在检查',
  healthy: '可用',
  degraded: '受限',
  unavailable: '不可用'
}

const serviceStatusIcons: Record<ProviderDescriptor['health'], LucideIcon> = {
  unknown: CircleHelp,
  healthy: CheckCircle2,
  degraded: CircleAlert,
  unavailable: CircleX
}

function ServiceStatusIcon({
  status
}: {
  status: ProviderDescriptor['health']
}): React.JSX.Element {
  const StatusIcon = serviceStatusIcons[status]
  return <StatusIcon size={16} strokeWidth={2.1} aria-hidden="true" />
}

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
    transition:
      color ${({ theme }) => theme.motion.normal},
      background ${({ theme }) => theme.motion.normal},
      transform ${({ theme }) => theme.motion.fast};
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

  .app-shell__nav-link:active {
    transform: translateY(1px);
  }

  .app-shell__nav-link--active {
    color: ${({ theme }) => theme.colors.text.link};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  /* 当前路由保留浅蓝纸签语义，悬停只加深底色，不改变当前项的文字层级。 */
  .app-shell__nav-link--active:hover {
    color: ${({ theme }) => theme.colors.text.link};
    background: ${({ theme }) => theme.colors.action.secondaryHover};
  }

  .app-shell__sidebar-status {
    margin-top: auto;
    padding: ${({ theme }) => theme.spacing.md};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .app-shell__status-label {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.primary};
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

  .app-shell__service-state {
    min-height: 36px;
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    white-space: nowrap;
    padding: 0 ${({ theme }) => theme.spacing.md};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .app-shell__service-state--healthy {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .app-shell__service-state--degraded,
  .app-shell__service-state--unknown {
    color: ${({ theme }) => theme.colors.text.warning};
    background: ${({ theme }) => theme.colors.surface.warning};
  }

  .app-shell__service-state--unavailable {
    color: ${({ theme }) => theme.colors.text.danger};
    background: ${({ theme }) => theme.colors.surface.danger};
  }

  .app-shell__service-name {
    min-width: 0;
    max-width: 18ch;
    overflow: hidden;
    color: ${({ theme }) => theme.colors.text.link};
    text-overflow: ellipsis;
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
    width: 32px;
    height: 32px;
    flex: 0 0 auto;
    display: grid;
    place-items: center;
    color: currentColor;
    border: 0;
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.transparent};
    font-weight: ${({ theme }) => theme.typography.weightBold};
    transition:
      background ${({ theme }) => theme.motion.normal},
      transform ${({ theme }) => theme.motion.fast};
  }

  .app-shell__notice-dismiss:hover {
    background: ${({ theme }) => theme.colors.statusSurface.inferred};
  }

  .app-shell__notice-dismiss:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .app-shell__notice-dismiss:active {
    transform: translateY(1px);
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
  const location = useLocation()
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
  const taskStorageHealth: ProviderDescriptor['health'] = localService
    ? localService.status === 'ready'
      ? 'healthy'
      : localService.status === 'failed'
        ? 'unavailable'
        : 'degraded'
    : 'unknown'
  const providerName = provider?.displayName ?? 'Provider'
  const routeState = location.state as { libraryMigration?: boolean } | null
  const migrationNotice = routeState?.libraryMigration
    ? '资料库入口已移除。请在填表任务中为每次任务选择目标表和来源材料。'
    : null
  const activeNotice = migrationNotice ?? notice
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
            任务数据边界
          </p>
          <p className="app-shell__status-detail">
            任务草稿由 Main 进程维护；当前为确定性 Mock，尚未接入真实本地数据库。
          </p>
        </div>
      </aside>

      <div className="app-shell__workspace">
        <header className="app-shell__header">
          <div className="app-shell__service-list" aria-label="当前服务状态">
            <span
              className={`app-shell__service-state app-shell__service-state--${taskStorageHealth}`}
            >
              <HardDrive size={16} strokeWidth={2} aria-hidden="true" />
              <span className="app-shell__service-name">任务存储</span>
              <ServiceStatusIcon status={taskStorageHealth} />
              {serviceStatusLabels[taskStorageHealth]}
            </span>
            <span
              className={`app-shell__service-state app-shell__service-state--${providerHealth}`}
            >
              <Bot size={16} strokeWidth={2} aria-hidden="true" />
              <span className="app-shell__service-name" title={providerName}>
                {providerName}
              </span>
              <ServiceStatusIcon status={providerHealth} />
              {serviceStatusLabels[providerHealth]}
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

        {activeNotice ? (
          <div className="app-shell__notice" role="status">
            <span>{activeNotice}</span>
            <button
              className="app-shell__notice-dismiss"
              type="button"
              onClick={
                migrationNotice
                  ? () => navigate(location.pathname, { replace: true, state: null })
                  : dismissNotice
              }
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
