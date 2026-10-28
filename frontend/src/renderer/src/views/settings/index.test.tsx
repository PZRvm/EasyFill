// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings } from '@shared/contracts/settings'
import type { ProviderDescriptor } from '@shared/contracts/provider'
import type { SystemDiagnostics } from '@shared/contracts/system'
import { StyleProvider } from '../../app/providers/StyleProvider'

const apiMocks = vi.hoisted(() => ({
  handleApiError: vi.fn((error: unknown) => error),
  clearLocalSession: vi.fn(),
  logout: vi.fn(),
  settings: { get: vi.fn(), update: vi.fn() },
  provider: { getStatus: vi.fn() },
  system: { getDiagnostics: vi.fn(), exportDiagnostics: vi.fn(), copyText: vi.fn() }
}))
vi.mock('../../services/easyfill-api', () => ({ easyfillApi: apiMocks }))
vi.mock('../../app/providers/session-context', () => ({
  useSession: () => ({
    handleApiError: apiMocks.handleApiError,
    clearLocalSession: apiMocks.clearLocalSession,
    logout: apiMocks.logout
  })
}))

import { SettingsView } from './index'

const settings: AppSettings = {
  flaskBaseUrl: 'http://127.0.0.1:5000',
  autoCheckUpdates: true,
  localDataPath: '/Users/example/Library/Application Support/易填通'
}

// 这是服务器脱敏响应的测试替身，生产组件不能从夹具取得默认模型。
const provider: ProviderDescriptor = {
  providerId: 'bailian',
  displayName: '阿里云百炼',
  adapterVersion: '1.0.0',
  capabilityVersion: 'direct-context-v1',
  modelId: 'qwen3.8-flash',
  capabilities: {
    structuredOutput: true,
    textInput: true,
    imageInput: true,
    nativeFileInput: true,
    supportedMimeTypes: [
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/pdf',
      'text/plain'
    ],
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
  authStatus: 'valid',
  checkedAt: '2026-10-28T00:00:00.000Z'
}

const diagnostics: SystemDiagnostics = {
  databaseSizeBytes: 8_912_896,
  taskCount: 3,
  libraryEntryCount: 2,
  storageBytes: 12_646_400,
  schemaVersion: 'sqlite-v1',
  checkedAt: '2026-10-28T00:00:00.000Z'
}

function renderSettings(): void {
  render(
    <StyleProvider>
      <MemoryRouter initialEntries={['/settings']}>
        <Routes>
          <Route path="/settings" element={<SettingsView />} />
          <Route path="/login" element={<p>重新登录页</p>} />
        </Routes>
      </MemoryRouter>
    </StyleProvider>
  )
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((finish) => (resolve = finish))
  return { promise, resolve }
}

describe('单一服务器设置页', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    apiMocks.handleApiError.mockImplementation((error: unknown) => error)
    apiMocks.settings.get.mockResolvedValue(settings)
    apiMocks.settings.update.mockResolvedValue(undefined)
    apiMocks.provider.getStatus.mockResolvedValue(provider)
    apiMocks.system.getDiagnostics.mockResolvedValue(diagnostics)
    apiMocks.system.exportDiagnostics.mockResolvedValue('/safe/diagnostics.zip')
    apiMocks.system.copyText.mockResolvedValue(undefined)
    apiMocks.clearLocalSession.mockResolvedValue(undefined)
  })

  afterEach(() => cleanup())

  it('展示服务器实际模型、健康认证、最近检查和有效请求边界，移除过渡区块', async () => {
    renderSettings()
    expect(await screen.findByText('qwen3.8-flash')).toBeInTheDocument()
    expect(screen.getByText('阿里云百炼')).toBeInTheDocument()
    expect(screen.getByText('服务可用')).toBeInTheDocument()
    expect(screen.getByText(/认证有效/)).toBeInTheDocument()
    expect(screen.getByText('最近检查')).toBeInTheDocument()
    expect(screen.getByText('direct-context-v1')).toBeInTheDocument()
    expect(screen.getByText('XLSX / PDF / TXT')).toBeInTheDocument()
    expect(screen.getByText('10.0 MB')).toBeInTheDocument()
    expect(screen.getByText('32,000 token')).toBeInTheDocument()
    expect(screen.getByText('4,000 token')).toBeInTheDocument()
    expect(screen.getByText('12.1 MB')).toBeInTheDocument()
    expect(screen.getByText('3 个任务')).toBeInTheDocument()
    expect(screen.getByText('2 个条目')).toBeInTheDocument()
    expect(screen.getByText(/8\.5 MB · sqlite-v1/)).toBeInTheDocument()
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
    expect(
      screen.queryByText(/Mock|阶段|主进程|Renderer|Main|直接分析能力/)
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('textbox', { name: /Provider|Secret|Token/i })
    ).not.toBeInTheDocument()
  })

  it('模型状态与诊断仍在加载时，先显示并允许编辑服务器地址', async () => {
    const providerRequest = deferred<ProviderDescriptor>()
    const diagnosticsRequest = deferred<SystemDiagnostics>()
    apiMocks.provider.getStatus.mockReturnValueOnce(providerRequest.promise)
    apiMocks.system.getDiagnostics.mockReturnValueOnce(diagnosticsRequest.promise)
    const user = userEvent.setup()
    renderSettings()

    const address = await screen.findByRole('textbox', { name: '服务器地址' })
    expect(screen.getByRole('button', { name: '检查中' })).toBeDisabled()
    expect(screen.getByText('正在读取本地诊断')).toBeInTheDocument()
    await user.clear(address)
    await user.type(address, 'https://new.example.test')
    expect(address).toHaveValue('https://new.example.test')
    await act(async () => {
      providerRequest.resolve(provider)
      diagnosticsRequest.resolve(diagnostics)
    })
    expect(screen.getByText('qwen3.8-flash')).toBeInTheDocument()
    expect(address).toHaveValue('https://new.example.test')
  })

  it.each([
    { code: 'PROVIDER_NOT_CONFIGURED', message: '服务器尚未配置模型', retryable: false },
    { code: 'BACKEND_UNREACHABLE', message: '无法连接到服务器', retryable: true }
  ])('模型读取失败 $code 时保留地址配置并可以独立重试', async (error) => {
    apiMocks.provider.getStatus.mockRejectedValueOnce(error)
    const user = userEvent.setup()
    renderSettings()
    expect(await screen.findByText(error.message)).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: '服务器地址' })).toHaveValue(settings.flaskBaseUrl)
    expect(screen.getByText('3 个任务')).toBeInTheDocument()
    expect(screen.queryByText('qwen3.8-flash')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '重新检查' }))
    expect(await screen.findByText('qwen3.8-flash')).toBeInTheDocument()
    expect(screen.queryByText(error.message)).not.toBeInTheDocument()
    expect(apiMocks.provider.getStatus).toHaveBeenCalledTimes(2)
    expect(apiMocks.settings.get).toHaveBeenCalledTimes(1)
    expect(apiMocks.system.getDiagnostics).toHaveBeenCalledTimes(1)
  })

  it('刷新失败保留上次结果并标记，后续服务器返回的长模型名会完整更新', async () => {
    const user = userEvent.setup()
    renderSettings()
    await screen.findByText('qwen3.8-flash')
    const address = screen.getByRole('textbox', { name: '服务器地址' })
    await user.clear(address)
    await user.type(address, 'https://draft.example.test')
    apiMocks.provider.getStatus.mockRejectedValueOnce({
      code: 'BACKEND_UNREACHABLE',
      message: '模型状态刷新失败',
      retryable: true
    })
    await user.click(screen.getByRole('button', { name: '重新检查' }))
    expect(await screen.findByText('刷新失败，以下为上次检查结果。')).toBeInTheDocument()
    expect(screen.getByText('qwen3.8-flash')).toBeInTheDocument()
    expect(address).toHaveValue('https://draft.example.test')

    const nextModel = `alternative-model-${'long-name-'.repeat(15)}`
    apiMocks.provider.getStatus.mockResolvedValueOnce({
      ...provider,
      providerId: 'another-provider',
      displayName: '另一模型服务',
      modelId: nextModel,
      health: 'degraded',
      authStatus: 'expired'
    })
    await user.click(screen.getByRole('button', { name: '重新检查' }))
    const model = await screen.findByText(nextModel)
    expect(model).toHaveAttribute('title', nextModel)
    expect(screen.getByText('另一模型服务')).toBeInTheDocument()
    expect(screen.getByText('服务受限')).toBeInTheDocument()
    expect(screen.getByText(/认证已过期/)).toBeInTheDocument()
    expect(screen.queryByText('qwen3.8-flash')).not.toBeInTheDocument()
    expect(screen.queryByText('刷新失败，以下为上次检查结果。')).not.toBeInTheDocument()
    expect(address).toHaveValue('https://draft.example.test')
  })

  it('设置读取失败不隐藏模型和诊断，重试只读取设置', async () => {
    apiMocks.settings.get.mockRejectedValueOnce({
      code: 'SETTINGS_READ_FAILED',
      message: '无法读取设置',
      retryable: true
    })
    const user = userEvent.setup()
    renderSettings()
    expect(await screen.findByText('无法读取设置')).toBeInTheDocument()
    expect(screen.getByText('qwen3.8-flash')).toBeInTheDocument()
    expect(screen.getByText('3 个任务')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByRole('textbox', { name: '服务器地址' })).toHaveValue(
      settings.flaskBaseUrl
    )
    expect(apiMocks.settings.get).toHaveBeenCalledTimes(2)
    expect(apiMocks.provider.getStatus).toHaveBeenCalledTimes(1)
  })

  it('诊断读取失败时设置和模型可用，诊断恢复不重置地址草稿', async () => {
    apiMocks.system.getDiagnostics.mockRejectedValueOnce({
      code: 'DIAGNOSTICS_FAILED',
      message: '无法读取本地诊断',
      retryable: true
    })
    const user = userEvent.setup()
    renderSettings()
    expect(await screen.findByText('无法读取本地诊断')).toBeInTheDocument()
    expect(screen.getByText('qwen3.8-flash')).toBeInTheDocument()
    const address = screen.getByRole('textbox', { name: '服务器地址' })
    await user.clear(address)
    await user.type(address, 'https://draft.example.test')
    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('3 个任务')).toBeInTheDocument()
    expect(address).toHaveValue('https://draft.example.test')
    expect(apiMocks.system.getDiagnostics).toHaveBeenCalledTimes(2)
    expect(apiMocks.settings.get).toHaveBeenCalledTimes(1)
  })

  it('只改自动更新时仅提交可编辑字段，保存与复制均留在设置页', async () => {
    const user = userEvent.setup()
    renderSettings()
    await screen.findByRole('textbox', { name: '服务器地址' })
    await user.click(screen.getByRole('checkbox', { name: '自动检查应用更新' }))
    await user.click(screen.getByRole('button', { name: '保存设置' }))
    expect(apiMocks.settings.update).toHaveBeenCalledExactlyOnceWith({
      flaskBaseUrl: settings.flaskBaseUrl,
      autoCheckUpdates: false
    })
    expect(await screen.findByText('设置已保存。')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '复制服务器地址' }))
    expect(apiMocks.system.copyText).toHaveBeenCalledExactlyOnceWith(settings.flaskBaseUrl)
    expect(apiMocks.settings.update).toHaveBeenCalledTimes(1)
    expect(apiMocks.clearLocalSession).not.toHaveBeenCalled()
    expect(apiMocks.logout).not.toHaveBeenCalled()
    expect(screen.queryByText('重新登录页')).not.toBeInTheDocument()
  })

  it('粘贴地址两端空白时按实际保存地址比较，不使未变化的连接登出', async () => {
    const user = userEvent.setup()
    renderSettings()
    const address = await screen.findByRole('textbox', { name: '服务器地址' })
    await user.clear(address)
    await user.click(address)
    await user.paste(`  ${settings.flaskBaseUrl}  `)
    await user.click(screen.getByRole('button', { name: '保存设置' }))
    expect(apiMocks.settings.update).toHaveBeenCalledExactlyOnceWith({
      flaskBaseUrl: settings.flaskBaseUrl,
      autoCheckUpdates: true
    })
    expect(await screen.findByText('设置已保存。')).toBeInTheDocument()
    expect(address).toHaveValue(settings.flaskBaseUrl)
    expect(apiMocks.clearLocalSession).not.toHaveBeenCalled()
  })

  it('保存新地址完成后才清本地会话并跳登录，不调用远程登出', async () => {
    const updateRequest = deferred<void>()
    apiMocks.settings.update.mockReturnValueOnce(updateRequest.promise)
    const user = userEvent.setup()
    renderSettings()
    const address = await screen.findByRole('textbox', { name: '服务器地址' })
    await user.clear(address)
    await user.type(address, 'https://next.example.test:9443')
    await user.click(screen.getByRole('button', { name: '保存设置' }))
    expect(apiMocks.settings.update).toHaveBeenCalledExactlyOnceWith({
      flaskBaseUrl: 'https://next.example.test:9443',
      autoCheckUpdates: true
    })
    expect(apiMocks.clearLocalSession).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '正在保存' })).toBeDisabled()
    await act(async () => updateRequest.resolve())
    expect(await screen.findByText('重新登录页')).toBeInTheDocument()
    expect(apiMocks.clearLocalSession).toHaveBeenCalledExactlyOnceWith('设置已保存，请重新登录。')
    expect(apiMocks.logout).not.toHaveBeenCalled()
  })

  it('不支持的地址不会提交，保存失败保留草稿和当前会话', async () => {
    const user = userEvent.setup()
    renderSettings()
    const address = await screen.findByRole('textbox', { name: '服务器地址' })
    await user.clear(address)
    await user.type(address, 'file:///tmp/service')
    await user.click(screen.getByRole('button', { name: '保存设置' }))
    expect(
      await screen.findByText('请输入不含认证凭据的完整 http:// 或 https:// 服务地址')
    ).toBeInTheDocument()
    expect(apiMocks.settings.update).not.toHaveBeenCalled()
    await user.clear(address)
    await user.type(address, 'https://new.example.test')
    apiMocks.settings.update.mockRejectedValueOnce({
      code: 'SETTINGS_SAVE_FAILED',
      message: '保存设置失败，请重试',
      retryable: true
    })
    await user.click(screen.getByRole('button', { name: '保存设置' }))
    expect(await screen.findByText('保存设置失败，请重试')).toBeInTheDocument()
    expect(address).toHaveValue('https://new.example.test')
    expect(apiMocks.clearLocalSession).not.toHaveBeenCalled()
    expect(screen.getByText('qwen3.8-flash')).toBeInTheDocument()
  })

  it('导出诊断错误只影响诊断区域，可再次导出并保留配置', async () => {
    apiMocks.system.exportDiagnostics.mockRejectedValueOnce({
      code: 'DIAGNOSTICS_EXPORT_FAILED',
      message: '诊断包导出失败',
      retryable: true
    })
    const user = userEvent.setup()
    renderSettings()
    await user.click(await screen.findByRole('button', { name: '导出诊断包' }))
    expect(await screen.findByText('诊断包导出失败')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: '服务器地址' })).toHaveValue(settings.flaskBaseUrl)
    const modelPanel = screen.getByRole('region', { name: '模型服务' })
    expect(within(modelPanel).queryByText('诊断包导出失败')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '导出诊断包' }))
    expect(await screen.findByText('诊断已导出：/safe/diagnostics.zip')).toBeInTheDocument()
    expect(screen.queryByText('诊断包导出失败')).not.toBeInTheDocument()
    expect(apiMocks.clearLocalSession).not.toHaveBeenCalled()
  })
})
