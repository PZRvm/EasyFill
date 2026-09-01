import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  createSecureWebPreferences,
  isAllowedAppNavigation,
  isAllowedExternalUrl
} from './window-security'

// 这组单元测试用于锁定 Electron 安全基线，防止后续开发无意放宽高风险配置。
describe('Electron 窗口安全策略', () => {
  it('生成默认拒绝的 Renderer 配置', () => {
    // 关键选项必须显式保持安全值，不能依赖 Electron 版本可能变化的默认值。
    expect(createSecureWebPreferences('/app/preload.js')).toMatchObject({
      preload: '/app/preload.js',
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false
    })
  })

  it('打包模式只允许访问配置的应用入口文件', () => {
    const entry = 'file:///Applications/EasyFill/renderer/index.html'

    // Hash 路由仍属于同一入口，但其他本地文件和远程网站必须被拒绝。
    expect(isAllowedAppNavigation(`${entry}#/login`, entry)).toBe(true)
    expect(isAllowedAppNavigation('file:///tmp/untrusted.html', entry)).toBe(false)
    expect(isAllowedAppNavigation('https://example.com', entry)).toBe(false)
  })

  it('开发模式只允许访问当前开发服务器来源', () => {
    const entry = 'http://127.0.0.1:5173/'

    // 即使端口相同，localhost 与 127.0.0.1 也视为不同来源。
    expect(isAllowedAppNavigation('http://127.0.0.1:5173/tasks', entry)).toBe(true)
    expect(isAllowedAppNavigation('http://localhost:5173/tasks', entry)).toBe(false)
    expect(isAllowedAppNavigation('https://example.com', entry)).toBe(false)
  })

  it('外部链接必须同时使用 HTTPS 并命中明确白名单', () => {
    const allowedHosts = ['docs.easyfill.example']

    // HTTP、URL 内嵌凭据、非白名单域名和非法字符串都必须被拒绝。
    expect(isAllowedExternalUrl('https://docs.easyfill.example/guide', allowedHosts)).toBe(true)
    expect(isAllowedExternalUrl('http://docs.easyfill.example/guide', allowedHosts)).toBe(false)
    expect(isAllowedExternalUrl('https://user:secret@docs.easyfill.example', allowedHosts)).toBe(
      false
    )
    expect(isAllowedExternalUrl('https://example.com', allowedHosts)).toBe(false)
    expect(isAllowedExternalUrl('not-a-url', allowedHosts)).toBe(false)
  })

  it('生产白名单为空时拒绝所有外部链接', () => {
    // 当前阶段没有已批准外链，因此默认调用必须返回 false。
    expect(isAllowedExternalUrl('https://example.com')).toBe(false)
  })

  it('Renderer 源码不直接使用 Node、进程对象或底层 IPC', () => {
    const rendererRoot = fileURLToPath(new URL('../../renderer/src', import.meta.url))
    const sourceFiles = readdirSync(rendererRoot, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(ts|tsx)$/.test(entry.name))
      .map((entry) => readFileSync(`${entry.parentPath}/${entry.name}`, 'utf8'))

    // Renderer 只能经 window.easyfill 访问能力；这些标识一旦出现就代表越过进程边界。
    for (const source of sourceFiles) {
      expect(source).not.toMatch(/\brequire\s*\(/)
      expect(source).not.toMatch(/\bprocess\b/)
      expect(source).not.toMatch(/\bipcRenderer\b/)
    }
  })
})
