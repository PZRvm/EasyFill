import { useState, type FormEvent } from 'react'
import { X } from 'lucide-react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import styled from 'styled-components'
import type { EasyFillError } from '@shared/errors'
import { AuthLayout } from '../../components/AuthLayout/AuthLayout'
import { Button } from '../../components/Button/Button'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { TextField } from '../../components/TextField/TextField'
import { validateLoginInput, type LoginField } from '../../features/session/auth-validation'
import { useSession } from '../../app/providers/session-context'

const Wrapper = styled.div`
  .login-view__form {
    display: grid;
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .login-view__notice {
    display: flex;
    align-items: start;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.warning};
    background: ${({ theme }) => theme.colors.surface.warning};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .login-view__notice-dismiss {
    color: currentColor;
    border: 0;
    background: ${({ theme }) => theme.colors.transparent};
  }

  .login-view__demo {
    margin: 0;
    padding: ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }

  .login-view__submit > div,
  .login-view__submit button {
    width: 100%;
  }
`

interface LoginLocationState {
  from?: string
}

function getPostLoginPath(from?: string): string {
  // 已退役 URL 不再作为会话恢复目的地，避免用户登录后短暂进入旧业务入口。
  if (from === '/library' || from?.startsWith('/library/')) return '/tasks'
  return from?.startsWith('/') ? from : '/tasks'
}

// index.tsx 直接承载登录页，仅在提交事件中调用鉴权 API。
export function LoginView(): React.JSX.Element {
  const navigate = useNavigate()
  const location = useLocation()
  const { login, notice, dismissNotice, handleApiError } = useSession()
  const [account, setAccount] = useState('demo@easyfill.local')
  const [password, setPassword] = useState('password123')
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<LoginField, string>>>({})
  const [submitError, setSubmitError] = useState<EasyFillError | null>(null)
  const [submitting, setSubmitting] = useState(false)

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    const input = { account, password }
    const nextErrors = validateLoginInput(input)
    setFieldErrors(nextErrors)
    setSubmitError(null)
    if (Object.keys(nextErrors).length > 0) return

    setSubmitting(true)
    try {
      await login(input)
      const state = location.state as LoginLocationState | null
      navigate(getPostLoginPath(state?.from), { replace: true })
    } catch (error) {
      setSubmitError(handleApiError(error))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <AuthLayout
      eyebrow="欢迎回来"
      title="继续你的本地工作"
      description="登录只用于恢复任务归属。密码不会写入日志、URL 或 Renderer 存储。"
      footer={
        <span>
          还没有账号？ <Link to="/register">创建本地演示账号</Link>
        </span>
      }
    >
      <Wrapper>
        <form
          className="login-view__form"
          onSubmit={(event) => void handleSubmit(event)}
          noValidate
        >
          {notice ? (
            <div className="login-view__notice" role="status">
              <span>{notice}</span>
              <button
                className="login-view__notice-dismiss"
                type="button"
                onClick={dismissNotice}
                aria-label="关闭提示"
              >
                <X size={16} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
          ) : null}
          {submitError ? <ErrorPanel error={submitError} /> : null}
          <TextField
            label="账号"
            type="email"
            value={account}
            autoComplete="username"
            error={fieldErrors.account}
            onChange={(event) => setAccount(event.target.value)}
            required
          />
          <TextField
            label="密码"
            type="password"
            value={password}
            autoComplete="current-password"
            error={fieldErrors.password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
          <p className="login-view__demo">
            演示账号：demo@easyfill.local
            <br />
            演示密码：password123
          </p>
          <div className="login-view__submit">
            <Button type="submit" variant="primary" isLoading={submitting} loadingLabel="正在登录">
              登录并查看任务
            </Button>
          </div>
        </form>
      </Wrapper>
    </AuthLayout>
  )
}
