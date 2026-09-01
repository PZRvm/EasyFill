// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@shared/contracts/auth'
import { LoginView } from '../views/login'
import { RegisterView } from '../views/register'
import { StartupView } from '../views/startup'
import { AppShell } from './AppShell'
import { LegacyLibraryRedirect } from './LegacyLibraryRedirect'
import { ProtectedRoute } from './ProtectedRoute'
import { PublicOnlyRoute } from './PublicOnlyRoute'
import { SessionProvider } from './providers/SessionProvider'
import { StyleProvider } from './providers/StyleProvider'

const apiMocks = vi.hoisted(() => ({
  system: { checkStartup: vi.fn() },
  auth: {
    register: vi.fn(),
    login: vi.fn(),
    logout: vi.fn(),
    getSession: vi.fn(),
    clearSession: vi.fn()
  },
  tasks: { list: vi.fn() },
  settings: { get: vi.fn(), update: vi.fn() },
  provider: { getStatus: vi.fn() }
}))

// 路由测试替换 Renderer Service，不构造任意 IPC Channel 或文件路径。
vi.mock('../services/easyfill-api', () => ({ easyfillApi: apiMocks }))

const mockSession: Session = {
  user: { id: 'user-1', account: 'demo@easyfill.local', displayName: '演示用户' },
  authenticatedAt: '2026-09-01T00:00:00.000Z',
  expiresAt: '2026-09-02T00:00:00.000Z'
}

const startupResult = {
  services: [
    { id: 'app-data', label: '应用数据目录', status: 'ready', message: '安全目录已准备' },
    {
      id: 'local-service',
      label: '本地资料服务',
      status: 'ready',
      message: '文件与任务服务可用'
    },
    { id: 'search-index', label: '检索索引', status: 'ready', message: '索引结构已就绪' },
    {
      id: 'remote-provider',
      label: 'Flask / AI 服务',
      status: 'degraded',
      message: '远程服务暂不可用'
    }
  ],
  canContinue: true,
  checkedAt: '2026-09-01T00:00:00.000Z'
} as const

function renderApp(children: React.ReactNode, initialEntry: string): void {
  render(
    <StyleProvider>
      <MemoryRouter initialEntries={[initialEntry]}>
        <SessionProvider>{children}</SessionProvider>
      </MemoryRouter>
    </StyleProvider>
  )
}

describe('阶段 1 入口与旧 URL 迁移', () => {
  afterEach(() => cleanup())

  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.auth.getSession.mockResolvedValue(null)
    apiMocks.auth.login.mockResolvedValue(mockSession)
    apiMocks.auth.register.mockResolvedValue(mockSession)
    apiMocks.auth.logout.mockResolvedValue(undefined)
    apiMocks.auth.clearSession.mockResolvedValue(undefined)
    apiMocks.system.checkStartup.mockResolvedValue(startupResult)
    apiMocks.provider.getStatus.mockResolvedValue({
      providerId: 'mock',
      displayName: 'Mock Provider',
      adapterVersion: '1.0.0',
      modelId: 'mock-v1',
      capabilities: {
        structuredOutput: true,
        textInput: true,
        imageInput: true,
        authModes: ['api_key']
      },
      health: 'degraded',
      authStatus: 'valid'
    })
  })

  it('登录成功后默认进入任务列表', async () => {
    const user = userEvent.setup()
    renderApp(
      <Routes>
        <Route
          path="/login"
          element={
            <PublicOnlyRoute>
              <LoginView />
            </PublicOnlyRoute>
          }
        />
        <Route path="/register" element={<p>注册入口</p>} />
        <Route path="/tasks" element={<p>任务列表已进入</p>} />
      </Routes>,
      '/login'
    )

    await user.click(await screen.findByRole('button', { name: '登录并查看任务' }))
    expect(await screen.findByText('任务列表已进入')).toBeInTheDocument()
  })

  it('注册成功后默认进入任务列表', async () => {
    const user = userEvent.setup()
    renderApp(
      <Routes>
        <Route path="/register" element={<RegisterView />} />
        <Route path="/login" element={<p>登录入口</p>} />
        <Route path="/tasks" element={<p>任务列表已进入</p>} />
      </Routes>,
      '/register'
    )

    await user.type(await screen.findByRole('textbox', { name: /账号/ }), 'new@easyfill.local')
    await user.type(screen.getByRole('textbox', { name: /显示名称/ }), '新用户')
    const passwordInputs = screen.getAllByLabelText(/密码/)
    await user.type(passwordInputs[0], 'password123')
    await user.type(passwordInputs[1], 'password123')
    await user.click(screen.getByRole('checkbox'))
    await user.click(screen.getByRole('button', { name: '创建账号并继续' }))

    expect(await screen.findByText('任务列表已进入')).toBeInTheDocument()
  })

  it('已登录用户访问公开页时直接进入任务列表', async () => {
    apiMocks.auth.getSession.mockResolvedValue(mockSession)
    renderApp(
      <Routes>
        <Route
          path="/login"
          element={
            <PublicOnlyRoute>
              <LoginView />
            </PublicOnlyRoute>
          }
        />
        <Route path="/tasks" element={<p>任务列表已进入</p>} />
      </Routes>,
      '/login'
    )

    expect(await screen.findByText('任务列表已进入')).toBeInTheDocument()
  })

  it.each(['/library', '/library/file-1'])('旧地址 %s 迁移到任务列表并只提示一次', async (path) => {
    const user = userEvent.setup()
    apiMocks.auth.getSession.mockResolvedValue(mockSession)
    renderApp(
      <Routes>
        <Route
          element={
            <ProtectedRoute>
              <AppShell />
            </ProtectedRoute>
          }
        >
          <Route path="/library" element={<LegacyLibraryRedirect />} />
          <Route path="/library/:fileId" element={<LegacyLibraryRedirect />} />
          <Route path="/tasks" element={<p>任务列表已进入</p>} />
        </Route>
      </Routes>,
      path
    )

    expect(await screen.findByText('任务列表已进入')).toBeInTheDocument()
    const navigation = screen.getByRole('navigation', { name: '主要导航' })
    expect(within(navigation).getByRole('link', { name: '填表任务' })).toBeInTheDocument()
    expect(within(navigation).queryByRole('link', { name: '资料库' })).not.toBeInTheDocument()

    const migrationMessage = '资料库入口已移除。请在填表任务中为每次任务选择目标表和来源材料。'
    expect(screen.getByText(migrationMessage)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '关闭提示' }))
    expect(screen.queryByText(migrationMessage)).not.toBeInTheDocument()
  })

  it('启动页把旧服务标识翻译为现行 Mock 能力并进入任务列表', async () => {
    const user = userEvent.setup()
    apiMocks.auth.getSession.mockResolvedValue(mockSession)
    renderApp(
      <Routes>
        <Route path="/startup" element={<StartupView />} />
        <Route path="/tasks" element={<p>任务列表已进入</p>} />
      </Routes>,
      '/startup'
    )

    expect(await screen.findByText('任务存储')).toBeInTheDocument()
    expect(screen.getByText('客户端能力')).toBeInTheDocument()
    expect(screen.getByText('Flask / Provider')).toBeInTheDocument()
    expect(screen.queryByText('本地资料服务')).not.toBeInTheDocument()
    expect(screen.queryByText('检索索引')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '进入任务列表' }))
    expect(await screen.findByText('任务列表已进入')).toBeInTheDocument()
  })
})
