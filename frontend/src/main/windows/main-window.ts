import { BrowserWindow, shell } from 'electron'
import { is } from '@electron-toolkit/utils'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { APPLICATION_NAME, appIcon } from '../app-brand'
import {
  createSecureWebPreferences,
  isAllowedAppNavigation,
  isAllowedExternalUrl
} from './window-security'

// 开发模式加载 Vite 开发服务器，打包后加载应用内的 Renderer HTML 文件。
function getRendererEntryUrl(): string {
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    return process.env['ELECTRON_RENDERER_URL']
  }

  // 统一转换为 file URL，使开发和生产环境都可以使用 loadURL 加载。
  return pathToFileURL(join(__dirname, '../renderer/index.html')).toString()
}

// 创建易填通唯一的主窗口，并集中安装导航、外链和权限安全策略。
export function createMainWindow(): BrowserWindow {
  const appEntryUrl = getRendererEntryUrl()

  // 窗口在内容准备完成前保持隐藏，避免用户看到加载过程中的白屏。
  const mainWindow = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 900,
    minHeight: 670,
    show: false,
    title: APPLICATION_NAME,
    autoHideMenuBar: true,
    // Windows 和 Linux 的任务栏图标直接取自主窗口；macOS 由 app.dock 单独设置。
    ...(process.platform === 'darwin' ? {} : { icon: appIcon }),
    webPreferences: createSecureWebPreferences(join(__dirname, '../preload/index.js'))
  })

  // Renderer 首次完成绘制后再显示窗口。
  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  // 阻止 Renderer 主页面导航到应用入口之外的本地文件或网站。
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedAppNavigation(targetUrl, appEntryUrl)) {
      event.preventDefault()
    }
  })

  // 即使后续页面误加 webview 标签，也在 Main 进程阻止其附加。
  mainWindow.webContents.on('will-attach-webview', (event) => {
    event.preventDefault()
  })

  // 所有新窗口都由 Electron 拒绝；只有白名单外链可以转交系统浏览器打开。
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) {
      void shell.openExternal(url).catch((error: unknown) => {
        console.error('打开白名单外部链接失败', error)
      })
    }

    return { action: 'deny' }
  })

  // 当前阶段不需要摄像头、麦克风、通知等权限，因此同步检查和异步请求全部拒绝。
  mainWindow.webContents.session.setPermissionCheckHandler(() => false)
  mainWindow.webContents.session.setPermissionRequestHandler(
    (_webContents, _permission, callback) => {
      callback(false)
    }
  )

  // 安全监听器全部安装完成后再加载 Renderer，避免启动阶段存在策略空窗。
  void mainWindow.loadURL(appEntryUrl)

  // 返回窗口实例，供应用生命周期代码或后续窗口管理模块使用。
  return mainWindow
}
