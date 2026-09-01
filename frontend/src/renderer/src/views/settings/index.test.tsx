// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ProviderDescriptor } from '@shared/contracts/provider'
import type { SystemDiagnostics } from '@shared/contracts/system'
import { StyleProvider } from '../../app/providers/StyleProvider'
import { ProviderStatusPanel } from './components/ProviderStatusPanel'
import { SystemDiagnosticsPanel } from './components/SystemDiagnosticsPanel'

const provider: ProviderDescriptor = {
  providerId: 'mock',
  displayName: '易填通直接上下文 Mock Provider',
  adapterVersion: '1.0.0',
  capabilityVersion: 'direct-context-v1',
  modelId: 'easyfill-direct-mock-v1',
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
  checkedAt: '2026-08-17T00:00:00.000Z'
}

const diagnostics: SystemDiagnostics = {
  databaseSizeBytes: 8_912_896,
  indexStatus: 'ready',
  indexedFileCount: 3,
  schemaVersion: 'client-schema-v1',
  checkedAt: '2026-08-17T00:00:00.000Z'
}

describe('阶段 1 设置能力', () => {
  it('展示脱敏直接能力和 Mock 边界，并翻译旧诊断字段', () => {
    const { container } = render(
      <StyleProvider>
        <ProviderStatusPanel provider={provider} checking={false} onCheck={vi.fn()} />
        <SystemDiagnosticsPanel
          diagnostics={diagnostics}
          exporting={false}
          exportMessage=""
          onExport={vi.fn()}
        />
      </StyleProvider>
    )

    expect(screen.getByText('当前为阶段 1 Mock Provider')).toBeInTheDocument()
    expect(screen.getByText('原生文件输入 · 支持')).toBeInTheDocument()
    expect(screen.getByText('任务取消 · 支持')).toBeInTheDocument()
    expect(screen.getByText('临时文件清理 · 支持')).toBeInTheDocument()
    expect(screen.getByText('direct-context-v1')).toBeInTheDocument()
    expect(screen.getByText('XLSX / PDF / TXT')).toBeInTheDocument()
    expect(screen.getByText('10.0 MB')).toBeInTheDocument()
    expect(screen.getByText('32,000 token')).toBeInTheDocument()
    expect(screen.getByText('4,000 token')).toBeInTheDocument()
    expect(screen.getByText('任务服务可用')).toBeInTheDocument()
    expect(screen.getByText('兼容记录摘要')).toBeInTheDocument()
    expect(container.textContent).not.toContain(`${'索'}${'引'}`)
    expect(
      screen.queryByRole('textbox', { name: /Provider|Secret|Token/i })
    ).not.toBeInTheDocument()
  })
})
