import { useState, type FormEvent } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import styled from 'styled-components'
import type { EasyFillError } from '@shared/errors'
import { useSession } from '../../app/providers/session-context'
import { AuthLayout } from '../../components/AuthLayout/AuthLayout'
import { Button } from '../../components/Button/Button'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { TextField } from '../../components/TextField/TextField'
import { validateRegisterInput, type RegisterField } from '../../features/session/auth-validation'

const Wrapper = styled.div`
  .register-view__form {
    display: grid;
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .register-view__password-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .register-view__terms {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: ${({ theme }) => theme.spacing.sm};
    align-items: start;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .register-view__terms input {
    width: 16px;
    height: 16px;
    margin-top: 3px;
    accent-color: ${({ theme }) => theme.colors.action.primary};
  }

  .register-view__terms-error {
    grid-column: 2;
    margin: 0;
    color: ${({ theme }) => theme.colors.text.danger};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .register-view__submit > div,
  .register-view__submit button {
    width: 100%;
  }
`

// index.tsx 直接承载注册页，成功后由 Mock Main 直接建立会话。
export function RegisterView(): React.JSX.Element {
  const navigate = useNavigate()
  const { register, handleApiError } = useSession()
  const [account, setAccount] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [acceptedTerms, setAcceptedTerms] = useState(false)
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<RegisterField, string>>>({})
  const [submitError, setSubmitError] = useState<EasyFillError | null>(null)
  const [submitting, setSubmitting] = useState(false)

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    const input = { account, displayName, password, confirmPassword, acceptedTerms }
    const nextErrors = validateRegisterInput(input)
    setFieldErrors(nextErrors)
    setSubmitError(null)
    if (Object.keys(nextErrors).length > 0 || !acceptedTerms) {
      if (!acceptedTerms) {
        setFieldErrors((current) => ({ ...current, acceptedTerms: '请先确认本地数据使用说明' }))
      }
      return
    }

    setSubmitting(true)
    try {
      await register({ ...input, acceptedTerms: true })
      navigate('/library', { replace: true })
    } catch (error) {
      setSubmitError(handleApiError(error))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <AuthLayout
      eyebrow="CREATE ACCOUNT"
      title="建立本地演示身份"
      description="阶段 1 只创建 Mock 会话，不保存真实密码或签发真实 Token。"
      footer={
        <span>
          已有账号？ <Link to="/login">返回登录</Link>
        </span>
      }
    >
      <Wrapper>
        <form
          className="register-view__form"
          onSubmit={(event) => void handleSubmit(event)}
          noValidate
        >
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
            label="显示名称"
            value={displayName}
            autoComplete="name"
            error={fieldErrors.displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            required
          />
          <div className="register-view__password-grid">
            <TextField
              label="密码"
              type="password"
              value={password}
              autoComplete="new-password"
              description="至少 8 个字符"
              error={fieldErrors.password}
              onChange={(event) => setPassword(event.target.value)}
              required
            />
            <TextField
              label="确认密码"
              type="password"
              value={confirmPassword}
              autoComplete="new-password"
              error={fieldErrors.confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              required
            />
          </div>
          <label className="register-view__terms">
            <input
              type="checkbox"
              checked={acceptedTerms}
              onChange={(event) => setAcceptedTerms(event.target.checked)}
              aria-describedby={fieldErrors.acceptedTerms ? 'register-terms-error' : undefined}
            />
            <span>我了解当前为 Mock 环境，原始资料将在后续阶段仅保存于本地安全目录。</span>
            {fieldErrors.acceptedTerms ? (
              <span id="register-terms-error" className="register-view__terms-error" role="alert">
                {fieldErrors.acceptedTerms}
              </span>
            ) : null}
          </label>
          <div className="register-view__submit">
            <Button
              type="submit"
              variant="primary"
              isLoading={submitting}
              loadingLabel="正在创建账号"
            >
              创建账号并继续
            </Button>
          </div>
        </form>
      </Wrapper>
    </AuthLayout>
  )
}
