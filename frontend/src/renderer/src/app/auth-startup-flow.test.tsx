// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@shared/contracts/auth'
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

// 页面测试只替换 Renderer Service，不暴露或模拟任意底层 IPC Channel。
vi.mock('../services/easyfill-api', () => ({ easyfillApi: apiMocks }))

import { ProtectedRoute } from './ProtectedRoute'
import { PublicOnlyRoute } from './PublicOnlyRoute'
import { SessionProvider } from './providers/SessionProvider'
import { LoginView } from '../views/login'
import { RegisterView } from '../views/register'
import { StartupView } from '../views/startup'

const mockSession: Session = {
  user: { id: 'user-1', account: 'demo@easyfill.local', displayName: '演示用户' },
  authenticatedAt: '2026-08-17T00:00:00.000Z',
  expiresAt: '2026-08-18T00:00:00.000Z'
}

function renderApp(children: React.ReactNode, initialEntry: string): void {
  render(
    <StyleProvider>
      <MemoryRouter initialEntries={[initialEntry]}>
        <SessionProvider>{children}</SessionProvider>
      </MemoryRouter>
    </StyleProvider>
  )
}

describe('鉴权与启动流程', () => {
  afterEach(() => cleanup())

  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.auth.getSession.mockResolvedValue(null)
    apiMocks.auth.clearSession.mockResolvedValue(undefined)
    apiMocks.provider.getStatus.mockResolvedValue({
      providerId: 'mock',
      displayName: 'Mock Provider',
      adapterVersion: '1.0.0',
      capabilityVersion: 'direct-context-v1',
      modelId: 'mock-v1',
      capabilities: {
        structuredOutput: true,
        textInput: true,
        imageInput: true,
        nativeFileInput: true,
        supportedMimeTypes: ['application/pdf'],
        maxFilesPerRequest: 8,
        maxFileBytes: 10_485_760,
        maxContext: 32_000,
        maxOutput: 4_000,
        contextUnit: 'token',
        supportsCancellation: true,
        supportsTemporaryFileDelete: true,
        authModes: ['api_key']
      },
      health: 'healthy',
      authStatus: 'valid'
    })
  })

  it('未登录访问业务页面时重定向登录并保留原地址', async () => {
    renderApp(
      <Routes>
        <Route
          path="/tasks"
          element={
            <ProtectedRoute>
              <p>受保护任务工作台</p>
            </ProtectedRoute>
          }
        />
        <Route path="/login" element={<p>登录入口</p>} />
      </Routes>,
      '/tasks'
    )

    expect(await screen.findByText('登录入口')).toBeInTheDocument()
    expect(screen.queryByText('受保护任务工作台')).not.toBeInTheDocument()
  })

  it('登录成功后进入现行任务入口', async () => {
    const user = userEvent.setup()
    apiMocks.auth.login.mockResolvedValue(mockSession)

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
        <Route path="/register" element={<p>注册入口</p>} />
      </Routes>,
      '/login'
    )

    const accountInput = await screen.findByRole('textbox', { name: /账号/ })
    expect(accountInput).toHaveValue('')
    expect(screen.getByLabelText(/密码/)).toHaveValue('')
    expect(screen.queryByText(/演示账号|演示密码/)).not.toBeInTheDocument()
    await user.type(accountInput, 'user@example.test')
    await user.type(screen.getByLabelText(/密码/), 'valid-password')
    await user.click(screen.getByRole('button', { name: '登录并查看任务' }))
    expect(await screen.findByText('任务列表已进入')).toBeInTheDocument()
    expect(apiMocks.auth.login).toHaveBeenCalledWith({
      account: 'user@example.test',
      password: 'valid-password'
    })
  })

  it('注册表单阻止密码不一致的提交', async () => {
    const user = userEvent.setup()
    renderApp(
      <Routes>
        <Route path="/register" element={<RegisterView />} />
        <Route path="/login" element={<p>登录入口</p>} />
      </Routes>,
      '/register'
    )

    await user.type(await screen.findByRole('textbox', { name: /账号/ }), 'new@easyfill.local')
    await user.type(screen.getByRole('textbox', { name: /显示名称/ }), '新用户')
    const passwordInputs = screen.getAllByLabelText(/密码/)
    await user.type(passwordInputs[0], 'password123')
    await user.type(passwordInputs[1], 'different123')
    await user.click(screen.getByRole('checkbox'))
    await user.click(screen.getByRole('button', { name: '创建账号并继续' }))

    expect(await screen.findByText('两次输入的密码不一致')).toBeInTheDocument()
    expect(apiMocks.auth.register).not.toHaveBeenCalled()
  })

  it('注册需确认真实材料上传边界，成功提交 acceptedTerms', async () => {
    const user = userEvent.setup()
    apiMocks.auth.register.mockResolvedValue(mockSession)
    renderApp(
      <Routes>
        <Route path="/register" element={<RegisterView />} />
        <Route path="/tasks" element={<p>注册完成</p>} />
      </Routes>,
      '/register'
    )

    await user.type(await screen.findByRole('textbox', { name: /账号/ }), 'user@example.test')
    await user.type(screen.getByRole('textbox', { name: /显示名称/ }), '测试用户')
    const passwords = screen.getAllByLabelText(/密码/)
    await user.type(passwords[0], 'valid-password')
    await user.type(passwords[1], 'valid-password')
    await user.click(screen.getByRole('button', { name: '创建账号并继续' }))
    expect(await screen.findByText('请先确认数据使用与服务说明')).toBeInTheDocument()
    expect(apiMocks.auth.register).not.toHaveBeenCalled()
    await user.click(screen.getByRole('checkbox', { name: /任务材料会上传至服务器/ }))
    await user.click(screen.getByRole('button', { name: '创建账号并继续' }))

    expect(await screen.findByText('注册完成')).toBeInTheDocument()
    expect(apiMocks.auth.register).toHaveBeenCalledWith({
      account: 'user@example.test',
      displayName: '测试用户',
      password: 'valid-password',
      confirmPassword: 'valid-password',
      acceptedTerms: true
    })
  })

  it('启动页直接展示真实探针的就绪信息', async () => {
    apiMocks.system.checkStartup.mockResolvedValue({
      services: [
        {
          id: 'remote-provider',
          label: 'Flask / Provider',
          status: 'ready',
          message: '服务器连接正常，模型 qwen3.8-flash 已就绪。'
        }
      ],
      canContinue: true,
      checkedAt: '2026-10-28T12:00:00.000Z'
    })
    renderApp(<StartupView />, '/startup')

    expect(
      await screen.findByText('服务器连接正常，模型 qwen3.8-flash 已就绪。')
    ).toBeInTheDocument()
    expect(screen.getByText('已就绪')).toBeInTheDocument()
    expect(screen.queryByText(/Mock|尚未接入/)).not.toBeInTheDocument()
  })

  it('启动页允许远程降级时继续，但清楚标注受限状态', async () => {
    apiMocks.system.checkStartup.mockResolvedValue({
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
      checkedAt: '2026-08-17T00:00:00.000Z'
    })

    renderApp(
      <Routes>
        <Route path="/startup" element={<StartupView />} />
        <Route path="/login" element={<p>登录入口</p>} />
        <Route path="/register" element={<p>注册入口</p>} />
      </Routes>,
      '/startup'
    )

    expect(await screen.findByText('受限可用')).toBeInTheDocument()
    expect(screen.getByText('远程服务暂不可用')).toBeInTheDocument()
    expect(screen.getByText('写入探针通过')).toBeInTheDocument()
    expect(screen.getByText(/可进入任务列表查看已有任务和本地草稿/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '继续登录' })).toBeEnabled()
  })
})
