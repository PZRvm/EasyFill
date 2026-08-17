import type { BrowserWindowConstructorOptions } from 'electron'

// 当前产品尚未定义必须打开的外部站点，因此生产白名单默认保持为空。
export const EXTERNAL_LINK_HOST_ALLOWLIST: readonly string[] = []

// 生成默认拒绝的 Renderer 配置，确保页面无法直接获得 Node.js 和高权限 Electron 能力。
export function createSecureWebPreferences(
  preloadPath: string
): NonNullable<BrowserWindowConstructorOptions['webPreferences']> {
  return {
    preload: preloadPath,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false
  }
}

// 判断页面导航是否仍位于当前应用入口内，阻止跳转到任意本地文件或其他站点。
export function isAllowedAppNavigation(targetUrl: string, appEntryUrl: string): boolean {
  try {
    const target = new URL(targetUrl)
    const entry = new URL(appEntryUrl)

    // file URL 没有可比较的普通 origin，因此生产环境必须比较具体入口文件路径。
    if (entry.protocol === 'file:') {
      return target.protocol === 'file:' && target.pathname === entry.pathname
    }

    // 开发环境只允许与 Vite 开发服务器完全相同的协议、主机和端口。
    return target.origin === entry.origin
  } catch {
    // 无法解析的 URL 一律按不可信输入处理。
    return false
  }
}

// 校验准备交给系统浏览器的链接，只允许无内嵌凭据的 HTTPS 白名单主机。
export function isAllowedExternalUrl(
  targetUrl: string,
  allowedHosts: readonly string[] = EXTERNAL_LINK_HOST_ALLOWLIST
): boolean {
  try {
    const target = new URL(targetUrl)

    return (
      target.protocol === 'https:' &&
      target.username === '' &&
      target.password === '' &&
      allowedHosts.includes(target.hostname)
    )
  } catch {
    // 非法 URL 不得进入 shell.openExternal。
    return false
  }
}
