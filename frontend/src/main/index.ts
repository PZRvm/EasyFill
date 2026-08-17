import { app, BrowserWindow } from 'electron'
import { electronApp, optimizer } from '@electron-toolkit/utils'
import { APPLICATION_NAME, appIcon } from './app-brand'
import { registerIpcHandlers } from './ipc/register-handlers'
import { MockEasyFillService, parseMockScenario } from './mocks/mock-easyfill-service'
import { createMainWindow } from './windows/main-window'

// 提前设置原生应用名称，使开发运行时的菜单、Dock 和任务栏也显示“易填通”。
app.setName(APPLICATION_NAME)

// Electron 完成初始化后再创建窗口，避免在 app ready 之前调用原生窗口能力。
app.whenReady().then(() => {
  // 设置稳定的应用标识，供 Windows 通知、任务栏和安装包识别。
  electronApp.setAppUserModelId('com.easyfill.desktop')

  // macOS 的 Dock 图标不读取 BrowserWindow.icon，开发运行时必须在应用就绪后单独设置。
  if (process.platform === 'darwin') app.dock?.setIcon(appIcon)

  // Mock 场景只由 Main 进程环境变量选择，Renderer 无法修改或伪造场景。
  const mockScenario = parseMockScenario(process.env['EASYFILL_MOCK_SCENARIO'])
  const disposeIpcHandlers = registerIpcHandlers(new MockEasyFillService(mockScenario))
  app.once('before-quit', disposeIpcHandlers)

  // 开发环境允许调试快捷键，生产环境由工具包拦截刷新等危险快捷键。
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // 应用首次启动时创建易填通主窗口。
  createMainWindow()

  // macOS 点击 Dock 图标时，如果窗口已全部关闭，则重新创建主窗口。
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
  })
})

// Windows 和 Linux 关闭全部窗口后退出；macOS 保持常驻，遵循平台交互习惯。
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
