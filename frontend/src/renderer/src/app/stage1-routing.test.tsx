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
import { ProtectedRoute } from './ProtectedRoute'
import { PublicOnlyRoute } from './PublicOnlyRoute'
import { SessionProvider } from './providers/SessionProvider'
import { StyleProvider } from './providers/StyleProvider'
import { LibraryView } from '../views/library'
import { LibraryEntryView } from '../views/library-entry'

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
  provider: { getStatus: vi.fn() },
  library: {
    addFiles: vi.fn(),
    list: vi.fn(),
    get: vi.fn(),
    update: vi.fn(),
    remove: vi.fn()
  }
}))

// 路由测试替换 Renderer Service，不构造任意 IPC Channel 或文件路径。
vi.mock('../services/easyfill-api', () => ({ easyfillApi: apiMocks }))

const mockSession: Session = {
  user: { id: 'user-1', account: 'demo@easyfill.local', displayName: '演示用户' },
  authenticatedAt: '2026-09-01T00:00:00.000Z',
  expiresAt: '2026-09-02T00:00:00.000Z'
}

// 旧 fileId 访问对应的 Mock 服务响应：条目不存在，由编辑页就地兜底。
const libraryEntryNotFound = {
  code: 'LIBRARY_ENTRY_NOT_FOUND',
  message: '资料条目不存在',
  retryable: false
}

const startupResult = {
  services: [
    { id: 'app-data', label: '应用数据目录', status: 'ready', message: '写入探针通过' },
    { id: 'task-storage', label: '任务存储', status: 'ready', message: '数据库已就绪' },
    { id: 'client-capability', label: '客户端能力', status: 'ready', message: '能力可用' },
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

describe('阶段 1 入口与资料库路由', () => {
  afterEach(() => cleanup())

  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.auth.getSession.mockResolvedValue(null)
    apiMocks.auth.login.mockResolvedValue(mockSession)
    apiMocks.auth.register.mockResolvedValue(mockSession)
    apiMocks.auth.logout.mockResolvedValue(undefined)
    apiMocks.auth.clearSession.mockResolvedValue(undefined)
    apiMocks.system.checkStartup.mockResolvedValue(startupResult)
    // 步骤 8 起资料库列表为服务端分页信封（空库第 1 页）。
    apiMocks.library.list.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 })
    apiMocks.library.get.mockRejectedValue(libraryEntryNotFound)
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

    await user.type(await screen.findByRole('textbox', { name: /账号/ }), 'user@example.test')
    await user.type(screen.getByLabelText(/密码/), 'valid-password')
    await user.click(screen.getByRole('button', { name: '登录并查看任务' }))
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

  it('登录后访问 /library 进入资料库列表页，导航为三项业务入口', async () => {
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
          <Route path="/library" element={<LibraryView />} />
          <Route path="/tasks" element={<p>任务列表已进入</p>} />
        </Route>
      </Routes>,
      '/library'
    )

    // 列表页就地渲染：不再跳转任务列表，标题与上传入口同时可见。
    expect(await screen.findByRole('heading', { name: '资料库' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '上传资料' })).toBeInTheDocument()
    expect(screen.queryByText('任务列表已进入')).not.toBeInTheDocument()

    // 主导航固定为 填表任务 / 资料库 / 系统设置 三项。
    const navigation = screen.getByRole('navigation', { name: '主要导航' })
    const navLinks = within(navigation).getAllByRole('link')
    expect(navLinks).toHaveLength(3)
    expect(within(navigation).getByRole('link', { name: '填表任务' })).toBeInTheDocument()
    expect(within(navigation).getByRole('link', { name: '资料库' })).toBeInTheDocument()
    expect(within(navigation).getByRole('link', { name: '系统设置' })).toBeInTheDocument()
  })

  it('访问 /library/未知编号 渲染条目不存在态且不再跳转任务列表', async () => {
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
          <Route path="/library/:entryId" element={<LibraryEntryView />} />
          <Route path="/tasks" element={<p>任务列表已进入</p>} />
        </Route>
      </Routes>,
      '/library/some-unknown-id'
    )

    expect(await screen.findByRole('heading', { name: '条目不存在' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '返回资料库列表' })).toBeInTheDocument()
    expect(screen.queryByText('任务列表已进入')).not.toBeInTheDocument()
  })

  it('启动页按新服务标识展示环境检查并进入任务列表', async () => {
    const user = userEvent.setup()
    apiMocks.auth.getSession.mockResolvedValue(mockSession)
    renderApp(
      <Routes>
        <Route path="/startup" element={<StartupView />} />
        <Route path="/tasks" element={<p>任务列表已进入</p>} />
      </Routes>,
      '/startup'
    )

    expect(await screen.findByText('应用数据目录')).toBeInTheDocument()
    expect(screen.getByText('任务存储')).toBeInTheDocument()
    expect(screen.getByText('客户端能力')).toBeInTheDocument()
    expect(screen.getByText('Flask / Provider')).toBeInTheDocument()
    // 旧服务标识（本地资料服务 / 检索索引）不再出现在启动页。
    expect(screen.queryByText('本地资料服务')).not.toBeInTheDocument()
    expect(screen.queryByText('检索索引')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '进入任务列表' }))
    expect(await screen.findByText('任务列表已进入')).toBeInTheDocument()
  })
})
