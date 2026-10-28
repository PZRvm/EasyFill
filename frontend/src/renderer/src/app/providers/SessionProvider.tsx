import { useCallback, useEffect, useMemo, useState, type PropsWithChildren } from 'react'
import type { LoginInput, RegisterInput, Session } from '@shared/contracts/auth'
import type { EasyFillError } from '@shared/errors'
import { easyfillApi } from '../../services/easyfill-api'
import { toRendererError } from '../../services/error'
import { SessionContext, type SessionContextValue, type SessionStatus } from './session-context'

// SessionProvider 只管理会话生命周期，不承载任务等业务数据。
export function SessionProvider({ children }: PropsWithChildren): React.JSX.Element {
  const [session, setSession] = useState<Session | null>(null)
  const [status, setStatus] = useState<SessionStatus>('restoring')
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    let active = true

    // 首次渲染只读取受控 Preload 会话，Renderer 不使用 localStorage 保存认证信息。
    void easyfillApi.auth
      .getSession()
      .then((restoredSession) => {
        if (!active) return
        setSession(restoredSession)
        setStatus(restoredSession ? 'authenticated' : 'unauthenticated')
      })
      .catch((error: unknown) => {
        if (!active) return
        const normalizedError = toRendererError(error)
        setSession(null)
        setStatus('unauthenticated')
        setNotice(
          normalizedError.code === 'AUTH_TOKEN_EXPIRED'
            ? '登录状态已过期，请重新登录。未完成的本地任务仍会保留。'
            : normalizedError.message
        )
      })

    return () => {
      active = false
    }
  }, [])

  const login = useCallback(async (input: LoginInput): Promise<Session> => {
    const nextSession = await easyfillApi.auth.login(input)
    setSession(nextSession)
    setStatus('authenticated')
    setNotice(null)
    return nextSession
  }, [])

  const register = useCallback(async (input: RegisterInput): Promise<Session> => {
    const nextSession = await easyfillApi.auth.register(input)
    setSession(nextSession)
    setStatus('authenticated')
    setNotice(null)
    return nextSession
  }, [])

  const logout = useCallback(async (notice = '已安全退出当前账号。'): Promise<void> => {
    await easyfillApi.auth.logout()
    setSession(null)
    setStatus('unauthenticated')
    setNotice(notice)
  }, [])

  const clearLocalSession = useCallback(
    async (notice = '服务器已切换，请重新登录。'): Promise<void> => {
      // Main 的 URL 切换已经隔离旧凭据，这里只同步本地会话与路由守卫状态。
      try {
        await easyfillApi.auth.clearSession()
      } finally {
        // 地址已保存后，即使本地清理响应失败，也不能继续展示旧服务器的已登录身份。
        setSession(null)
        setStatus('unauthenticated')
        setNotice(notice)
      }
    },
    []
  )

  const dismissNotice = useCallback((): void => setNotice(null), [])

  const handleApiError = useCallback((error: unknown): EasyFillError => {
    const normalizedError = toRendererError(error)

    // 任意业务调用发现会话失效时统一清理状态，由路由守卫返回登录页。
    if (normalizedError.code === 'AUTH_TOKEN_EXPIRED' || normalizedError.code === 'AUTH_REQUIRED') {
      setSession(null)
      setStatus('unauthenticated')
      setNotice('登录状态已失效，请重新登录。未完成的本地任务仍会保留。')
      void easyfillApi.auth.clearSession().catch(() => undefined)
    }

    return normalizedError
  }, [])

  const value = useMemo<SessionContextValue>(
    () => ({
      session,
      status,
      notice,
      dismissNotice,
      login,
      register,
      logout,
      clearLocalSession,
      handleApiError
    }),
    [
      clearLocalSession,
      dismissNotice,
      handleApiError,
      login,
      logout,
      notice,
      register,
      session,
      status
    ]
  )

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
}
