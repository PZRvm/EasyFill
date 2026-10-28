// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { useState, type FormEvent } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings } from '@shared/contracts/settings'
import { StyleProvider } from '../../../app/providers/StyleProvider'

const apiMocks = vi.hoisted(() => ({ system: { copyText: vi.fn() } }))
vi.mock('../../../services/easyfill-api', () => ({ easyfillApi: apiMocks }))

import { ClientSettingsForm } from './ClientSettingsForm'

const settings: AppSettings = {
  flaskBaseUrl: 'http://127.0.0.1:5000',
  autoCheckUpdates: true,
  localDataPath: '/Users/example/Library/Application Support/易填通'
}

// 用受控表单承接编辑，确认复制读取的是当前可见草稿，而非初始配置。
function FormHarness({
  onSubmit
}: {
  onSubmit: (event: FormEvent<HTMLFormElement>) => Promise<void>
}): React.JSX.Element {
  const [value, setValue] = useState(settings)
  return (
    <StyleProvider>
      <ClientSettingsForm
        settings={value}
        urlError=""
        saving={false}
        savedMessage=""
        onChange={setValue}
        onSubmit={onSubmit}
      />
    </StyleProvider>
  )
}

function renderForm(): ReturnType<typeof vi.fn> {
  const onSubmit = vi.fn(async (event: FormEvent<HTMLFormElement>) => event.preventDefault())
  render(<FormHarness onSubmit={onSubmit} />)
  return onSubmit
}

describe('客户端设置地址与目录复制', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    apiMocks.system.copyText.mockResolvedValue(undefined)
  })

  afterEach(() => cleanup())

  it('支持键盘输入和粘贴长地址，复制未保存的可见值且不提交表单', async () => {
    const user = userEvent.setup()
    const onSubmit = renderForm()
    const address = screen.getByRole('textbox', { name: '服务器地址' })
    await user.clear(address)
    await user.type(address, 'https://example.test:9443')
    expect(address).toHaveValue('https://example.test:9443')

    const longAddress = `https://example.test:9443/${'service-path/'.repeat(18)}`
    await user.clear(address)
    await user.click(address)
    await user.paste(longAddress)
    expect(address).toHaveValue(longAddress)
    expect(address).toHaveAttribute('title', longAddress)
    await user.click(screen.getByRole('button', { name: '复制服务器地址' }))

    expect(apiMocks.system.copyText).toHaveBeenCalledExactlyOnceWith(longAddress)
    expect(await screen.findByText('已复制服务器地址。')).toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: '本地存储位置' })).toHaveAttribute('readonly')
  })

  it('地址清空后复制按钮禁用（空值不进入复制失败反馈），恢复输入即重新可用', async () => {
    const user = userEvent.setup()
    renderForm()
    const address = screen.getByRole('textbox', { name: '服务器地址' })
    await user.clear(address)
    // 契约 5：空值（含仅空白）禁用复制；点击不会发起 copyText，也不会误报失败。
    const disabledButton = screen.getByRole('button', { name: '复制服务器地址' })
    expect(disabledButton).toBeDisabled()
    await user.type(address, '   ')
    expect(screen.getByRole('button', { name: '复制服务器地址' })).toBeDisabled()
    await user.clear(address)
    await user.type(address, 'http://127.0.0.1:5000')
    const enabledButton = screen.getByRole('button', { name: '复制服务器地址' })
    expect(enabledButton).toBeEnabled()
    await user.click(enabledButton)
    expect(apiMocks.system.copyText).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:5000')
  })

  it('地址复制失败可重试，地址与本地目录按钮的成功和失败状态彼此独立', async () => {
    const user = userEvent.setup()
    const onSubmit = renderForm()
    apiMocks.system.copyText.mockRejectedValueOnce(new Error('剪贴板暂不可用'))
    const addressButton = screen.getByRole('button', { name: '复制服务器地址' })
    const pathButton = screen.getByRole('button', { name: '复制本地存储位置' })
    expect(addressButton).toHaveAttribute('type', 'button')
    expect(pathButton).toHaveAttribute('type', 'button')

    await user.click(addressButton)
    expect(await screen.findByText('复制服务器地址失败，请重试。')).toBeInTheDocument()
    expect(addressButton).toHaveTextContent('复制失败')
    expect(pathButton).toHaveTextContent(/^复制$/)

    await user.click(pathButton)
    expect(apiMocks.system.copyText).toHaveBeenLastCalledWith(settings.localDataPath)
    expect(await screen.findByText('已复制本地存储位置。')).toBeInTheDocument()
    expect(addressButton).toHaveTextContent('复制失败')
    expect(pathButton).toHaveTextContent('已复制')

    await user.click(addressButton)
    expect(await screen.findByText('已复制服务器地址。')).toBeInTheDocument()
    apiMocks.system.copyText.mockRejectedValueOnce(new Error('剪贴板暂不可用'))
    await user.click(pathButton)
    expect(await screen.findByText('复制本地存储位置失败，请重试。')).toBeInTheDocument()
    expect(addressButton).toHaveTextContent('已复制')
    expect(pathButton).toHaveTextContent('复制失败')
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('复制等待期间再次编辑地址时，旧结果不会把新地址标记为已复制', async () => {
    const user = userEvent.setup()
    let finishCopy!: () => void
    apiMocks.system.copyText.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishCopy = resolve))
    )
    renderForm()
    await user.click(screen.getByRole('button', { name: '复制服务器地址' }))
    const address = screen.getByRole('textbox', { name: '服务器地址' })
    await user.clear(address)
    await user.type(address, 'https://new.example.test')
    await act(async () => finishCopy())

    expect(screen.queryByText('已复制服务器地址。')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '复制服务器地址' })).toHaveTextContent(/^复制$/)
  })
})
