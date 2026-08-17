import { useEffect, useState } from 'react'
import {
  ArrowRight,
  CheckCircle2,
  CircleX,
  RefreshCw,
  TriangleAlert,
  UserPlus,
  type LucideIcon
} from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import styled from 'styled-components'
import type { StartupCheckResult, StartupServiceStatus } from '@shared/contracts/startup'
import type { EasyFillError } from '@shared/errors'
import { useSession } from '../../app/providers/session-context'
import { easyFillLogoUrl } from '../../assets/brand'
import { Button } from '../../components/Button/Button'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { LoadingState } from '../../components/LoadingState/LoadingState'
import { easyfillApi } from '../../services/easyfill-api'

const statusLabels: Record<StartupServiceStatus, string> = {
  ready: '已就绪',
  degraded: '受限可用',
  failed: '初始化失败'
}

// 启动检查状态使用统一的 Lucide 图标，图标与中文状态文案同时呈现。
const statusIcons: Record<StartupServiceStatus, LucideIcon> = {
  ready: CheckCircle2,
  degraded: TriangleAlert,
  failed: CircleX
}

function StartupStatusIcon({ status }: { status: StartupServiceStatus }): React.JSX.Element {
  const StatusIcon = statusIcons[status]
  return <StatusIcon size={17} strokeWidth={2.1} aria-hidden="true" />
}

const Wrapper = styled.div`
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: ${({ theme }) => theme.spacing.xxxl};
  background: ${({ theme }) => theme.colors.surface.canvas};

  .startup-view__workspace {
    width: min(980px, 100%);
    display: grid;
    grid-template-columns: minmax(300px, 0.72fr) minmax(440px, 1.28fr);
    overflow: hidden;
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
    box-shadow: ${({ theme }) => theme.shadows.raised};
  }

  .startup-view__intro,
  .startup-view__checks {
    padding: ${({ theme }) => theme.spacing.xxl};
  }

  .startup-view__intro {
    display: flex;
    flex-direction: column;
    color: ${({ theme }) => theme.colors.text.inverse};
    background: ${({ theme }) => theme.colors.surface.inverted};
  }

  .startup-view__eyebrow,
  .startup-view__title,
  .startup-view__description,
  .startup-view__privacy,
  .startup-view__check-label,
  .startup-view__check-message,
  .startup-view__summary,
  .startup-view__time {
    margin: 0;
  }

  .startup-view__brand {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    margin-bottom: ${({ theme }) => theme.spacing.xl};
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeMd};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .startup-view__brand-logo {
    width: 36px;
    height: 36px;
    object-fit: cover;
    border-radius: ${({ theme }) => theme.radii.md};
  }

  .startup-view__eyebrow {
    color: ${({ theme }) => theme.colors.action.secondaryHover};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightBold};
    letter-spacing: 0.14em;
  }

  .startup-view__title {
    margin-top: ${({ theme }) => theme.spacing.md};
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: 36px;
    line-height: 1.3;
  }

  .startup-view__description {
    margin-top: ${({ theme }) => theme.spacing.lg};
    color: ${({ theme }) => theme.colors.border.subtle};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }

  .startup-view__privacy {
    margin-top: auto;
    padding-top: ${({ theme }) => theme.spacing.xxl};
    color: ${({ theme }) => theme.colors.border.subtle};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .startup-view__checks {
    display: grid;
    align-content: start;
    gap: ${({ theme }) => theme.spacing.xl};
  }

  .startup-view__checks-header {
    display: flex;
    align-items: end;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .startup-view__checks-title {
    margin: 0;
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeLg};
  }

  .startup-view__time {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-family: monospace;
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .startup-view__check-list {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .startup-view__check {
    display: grid;
    grid-template-columns: auto 1fr auto;
    gap: ${({ theme }) => theme.spacing.md};
    align-items: center;
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
  }

  .startup-view__check-mark {
    width: 30px;
    height: 30px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.field.confirmed};
    border: 1px solid currentColor;
    border-radius: 50%;
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .startup-view__check--degraded .startup-view__check-mark,
  .startup-view__check--degraded .startup-view__check-status {
    color: ${({ theme }) => theme.colors.field.inferred};
  }

  .startup-view__check--failed .startup-view__check-mark,
  .startup-view__check--failed .startup-view__check-status {
    color: ${({ theme }) => theme.colors.field.conflict};
  }

  .startup-view__check-label {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .startup-view__check-message,
  .startup-view__check-status {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .startup-view__check-status {
    color: ${({ theme }) => theme.colors.field.confirmed};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .startup-view__summary {
    padding: ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-left: 3px solid ${({ theme }) => theme.colors.action.primary};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .startup-view__summary--blocked {
    color: ${({ theme }) => theme.colors.text.danger};
    border-left-color: ${({ theme }) => theme.colors.action.danger};
    background: ${({ theme }) => theme.colors.surface.danger};
  }

  .startup-view__actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .startup-view__actions > div {
    display: flex;
    gap: ${({ theme }) => theme.spacing.sm};
  }
`

// index.tsx 直接承载启动页，只消费 Main 返回的统一检查结果。
export function StartupView(): React.JSX.Element {
  const navigate = useNavigate()
  const { status, handleApiError } = useSession()
  const [result, setResult] = useState<StartupCheckResult | null>(null)
  const [error, setError] = useState<EasyFillError | null>(null)
  const [checking, setChecking] = useState(true)

  async function checkStartup(): Promise<void> {
    setChecking(true)
    setError(null)
    try {
      setResult(await easyfillApi.system.checkStartup())
    } catch (nextError) {
      setResult(null)
      setError(handleApiError(nextError))
    } finally {
      setChecking(false)
    }
  }

  useEffect(() => {
    let active = true

    // 首次检查直接订阅异步结果，加载状态由初始值提供，避免 Effect 产生额外同步渲染。
    void easyfillApi.system
      .checkStartup()
      .then((nextResult) => {
        if (active) setResult(nextResult)
      })
      .catch((nextError: unknown) => {
        if (active) setError(handleApiError(nextError))
      })
      .finally(() => {
        if (active) setChecking(false)
      })

    return () => {
      active = false
    }
  }, [handleApiError])

  const hasDegradedService = result?.services.some((service) => service.status === 'degraded')
  const checkedTime = result
    ? new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' }).format(
        new Date(result.checkedAt)
      )
    : null

  function continueToWorkspace(): void {
    navigate(status === 'authenticated' ? '/library' : '/login')
  }

  return (
    <Wrapper>
      <main className="startup-view__workspace">
        <section className="startup-view__intro">
          <div className="startup-view__brand">
            <img
              className="startup-view__brand-logo"
              src={easyFillLogoUrl}
              alt=""
              aria-hidden="true"
            />
            <span>易填通</span>
          </div>
          <p className="startup-view__eyebrow">易填通 / 启动检查</p>
          <h1 className="startup-view__title">先确认环境，再开始填写。</h1>
          <p className="startup-view__description">
            易填通会在进入工作台前检查本地目录、资料服务、检索索引与远程 AI 状态。
          </p>
          <p className="startup-view__privacy">检查不会上传原始文件、密码或本地绝对路径。</p>
        </section>

        <section className="startup-view__checks" aria-labelledby="startup-check-title">
          <header className="startup-view__checks-header">
            <h2 id="startup-check-title" className="startup-view__checks-title">
              环境检查
            </h2>
            {checkedTime ? <p className="startup-view__time">CHECKED {checkedTime}</p> : null}
          </header>

          {checking ? <LoadingState label="正在检查本地与远程服务" /> : null}
          {error ? <ErrorPanel error={error} onRetry={() => void checkStartup()} /> : null}
          {result && !checking ? (
            <>
              <ul className="startup-view__check-list">
                {result.services.map((service) => (
                  <li
                    key={service.id}
                    className={`startup-view__check startup-view__check--${service.status}`}
                  >
                    <span className="startup-view__check-mark" aria-hidden="true">
                      <StartupStatusIcon status={service.status} />
                    </span>
                    <div>
                      <p className="startup-view__check-label">{service.label}</p>
                      <p className="startup-view__check-message">{service.message}</p>
                    </div>
                    <span className="startup-view__check-status">
                      {statusLabels[service.status]}
                    </span>
                  </li>
                ))}
              </ul>
              <p
                className={`startup-view__summary${
                  result.canContinue ? '' : ' startup-view__summary--blocked'
                }`}
                role="status"
              >
                {result.canContinue
                  ? hasDegradedService
                    ? '远程能力暂时受限，但仍可进入资料库管理本地资料。'
                    : '所有基础服务已就绪，可以进入工作台。'
                  : '本地基础能力初始化失败，请修复后重试，当前不能进入工作台。'}
              </p>
              <div className="startup-view__actions">
                <Button
                  variant="outlined"
                  leadingIcon={<RefreshCw size={16} strokeWidth={2} aria-hidden="true" />}
                  onClick={() => void checkStartup()}
                >
                  重新检查
                </Button>
                <div>
                  {status === 'unauthenticated' ? (
                    <Button
                      variant="secondary"
                      leadingIcon={<UserPlus size={16} strokeWidth={2} aria-hidden="true" />}
                      onClick={() => navigate('/register')}
                    >
                      创建账号
                    </Button>
                  ) : null}
                  <Button
                    variant="primary"
                    leadingIcon={<ArrowRight size={16} strokeWidth={2} aria-hidden="true" />}
                    disabled={!result.canContinue || status === 'restoring'}
                    onClick={continueToWorkspace}
                  >
                    {status === 'authenticated' ? '进入资料库' : '继续登录'}
                  </Button>
                </div>
              </div>
            </>
          ) : null}
        </section>
      </main>
    </Wrapper>
  )
}
