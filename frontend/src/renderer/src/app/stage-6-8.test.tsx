// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@shared/contracts/auth'
import type { FileDetail, LocalFile } from '@shared/contracts/library'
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
  library: {
    importFiles: vi.fn(),
    listFiles: vi.fn(),
    getFileDetail: vi.fn(),
    deleteFile: vi.fn(),
    reparseFile: vi.fn()
  },
  tasks: {
    create: vi.fn(),
    list: vi.fn(),
    get: vi.fn(),
    retry: vi.fn(),
    submitReview: vi.fn(),
    confirm: vi.fn(),
    export: vi.fn()
  },
  settings: { get: vi.fn(), update: vi.fn() },
  provider: { getStatus: vi.fn() }
}))

// 页面测试只替换 Renderer Service，不暴露或模拟任意底层 IPC Channel。
vi.mock('../services/easyfill-api', () => ({ easyfillApi: apiMocks }))

import { ProtectedRoute } from './ProtectedRoute'
import { PublicOnlyRoute } from './PublicOnlyRoute'
import { SessionProvider } from './providers/SessionProvider'
import { LibraryView } from '../views/library'
import { LibraryDetailView } from '../views/library-detail'
import { LoginView } from '../views/login'
import { RegisterView } from '../views/register'
import { StartupView } from '../views/startup'

const mockSession: Session = {
  user: { id: 'user-1', account: 'demo@easyfill.local', displayName: '演示用户' },
  authenticatedAt: '2026-08-17T00:00:00.000Z',
  expiresAt: '2026-08-18T00:00:00.000Z'
}

const mockFiles: LocalFile[] = [
  {
    id: 'file-excel',
    name: '个人成绩单.xlsx',
    fileType: 'excel',
    sizeBytes: 2048,
    parseStatus: 'parsed',
    parseProgress: 100,
    factCount: 1,
    groupName: '奖学金',
    hash: 'hash-excel',
    parseVersion: 'mock-excel-v1',
    updatedAt: '2026-08-17T00:00:00.000Z'
  },
  {
    id: 'file-image',
    name: '证件照.png',
    fileType: 'image',
    sizeBytes: 1024,
    parseStatus: 'empty',
    parseProgress: 100,
    factCount: 0,
    hash: 'hash-image',
    parseVersion: 'mock-ocr-v1',
    updatedAt: '2026-08-17T00:00:00.000Z'
  }
]

const mockFileDetail: FileDetail = {
  ...mockFiles[0],
  units: [
    {
      id: 'unit-1',
      fileId: 'file-excel',
      unitType: 'key_value',
      title: '成绩汇总',
      content: '综合平均绩点：3.88',
      source: { sheet: '个人成绩单', range: 'E6' },
      metadata: {}
    }
  ],
  facts: [
    {
      id: 'fact-1',
      factType: 'gpa',
      value: '3.88',
      status: 'Extracted',
      sourceUnitId: 'unit-1',
      sourceKind: 'document_unit',
      confirmedByUser: false,
      updatedAt: '2026-08-17T00:00:00.000Z'
    }
  ],
  indexStatus: 'ready'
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

describe('步骤 6—8 页面流程', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.auth.getSession.mockResolvedValue(null)
    apiMocks.auth.clearSession.mockResolvedValue(undefined)
    apiMocks.provider.getStatus.mockResolvedValue({
      providerId: 'mock',
      displayName: 'Mock Provider',
      adapterVersion: '1.0.0',
      modelId: 'mock-v1',
      capabilities: {
        structuredOutput: true,
        textInput: true,
        imageInput: false,
        fileInput: false,
        streaming: false,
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
          path="/library"
          element={
            <ProtectedRoute>
              <p>受保护资料</p>
            </ProtectedRoute>
          }
        />
        <Route path="/login" element={<p>登录入口</p>} />
      </Routes>,
      '/library'
    )

    expect(await screen.findByText('登录入口')).toBeInTheDocument()
    expect(screen.queryByText('受保护资料')).not.toBeInTheDocument()
  })

  it('登录成功后进入原业务地址', async () => {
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
        <Route
          path="/library"
          element={
            <ProtectedRoute>
              <p>资料库已进入</p>
            </ProtectedRoute>
          }
        />
        <Route path="/register" element={<p>注册入口</p>} />
      </Routes>,
      '/login'
    )

    await user.click(await screen.findByRole('button', { name: '登录并进入资料库' }))
    expect(await screen.findByText('资料库已进入')).toBeInTheDocument()
    expect(apiMocks.auth.login).toHaveBeenCalledWith({
      account: 'demo@easyfill.local',
      password: 'password123'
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

  it('启动页允许远程降级时继续，但清楚标注受限状态', async () => {
    apiMocks.system.checkStartup.mockResolvedValue({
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
          message: '远程服务暂不可用，可先管理本地资料'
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
    expect(screen.getByText(/仍可进入资料库管理本地资料/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '继续登录' })).toBeEnabled()
  })

  it('资料库支持五类状态语义中的无文本结果和名称筛选', async () => {
    const user = userEvent.setup()
    apiMocks.auth.getSession.mockResolvedValue(mockSession)
    apiMocks.library.listFiles.mockImplementation(({ query } = {}) =>
      Promise.resolve(query ? mockFiles.filter((file) => file.name.includes(query)) : mockFiles)
    )

    renderApp(
      <Routes>
        <Route path="/library" element={<LibraryView />} />
        <Route path="/library/:fileId" element={<p>资料详情</p>} />
        <Route path="/tasks/new" element={<p>新建任务</p>} />
      </Routes>,
      '/library'
    )

    expect(await screen.findByText('证件照.png')).toBeInTheDocument()
    expect(screen.getByText('已处理 · 无文本')).toBeInTheDocument()
    await user.type(screen.getByRole('searchbox', { name: '搜索资料' }), '成绩单')
    expect(screen.getByText('个人成绩单.xlsx')).toBeInTheDocument()
    expect(screen.queryByText('证件照.png')).not.toBeInTheDocument()
    // 文件名称保持为纯文本，详情入口集中放入操作列，避免隐藏式跳转。
    expect(screen.queryByRole('link', { name: '个人成绩单.xlsx' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('link', { name: '查看个人成绩单.xlsx详情' }))
    expect(await screen.findByText('资料详情')).toBeInTheDocument()
  })

  it('资料详情展示 DocumentUnit、Fact 和精确来源位置', async () => {
    apiMocks.auth.getSession.mockResolvedValue(mockSession)
    apiMocks.library.getFileDetail.mockResolvedValue(mockFileDetail)

    renderApp(
      <Routes>
        <Route path="/library/:fileId" element={<LibraryDetailView />} />
        <Route path="/library" element={<p>资料库</p>} />
      </Routes>,
      '/library/file-excel'
    )

    expect(await screen.findByText('综合平均绩点：3.88')).toBeInTheDocument()
    expect(screen.getByText('3.88')).toBeInTheDocument()
    expect(screen.getAllByText(/Sheet：个人成绩单 · Range：E6/)).toHaveLength(2)
  })
})
