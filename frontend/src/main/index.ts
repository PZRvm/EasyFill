import { join } from 'node:path'
import { app, BrowserWindow } from 'electron'
import { electronApp, optimizer } from '@electron-toolkit/utils'
import { APPLICATION_NAME, appIcon } from './app-brand'
import { registerIpcHandlers } from './ipc/register-handlers'
import { parseMockScenario } from './services/analysis-mock-engine'
import { EasyFillService } from './services/easyfill-service'
import { LibraryService } from './services/library-service'
import { createMainWindow } from './windows/main-window'

// 提前设置原生应用名称，使开发运行时的菜单、Dock 和任务栏也显示“易填通”。
app.setName(APPLICATION_NAME)

// E2E 与本地联调可用环境变量重定向数据目录（数据库与受控副本都落在 userData 下），
// 保证真实持久化时代每次测试运行的数据隔离；生产环境不设置该变量，行为不变。
const dataDirOverride = process.env['EASYFILL_DATA_DIR']
if (dataDirOverride) app.setPath('userData', dataDirOverride)

// Mock 流式节奏（SSE 批次）：E2E 可经环境变量放慢 mock 增量间隔，使"文本随时间
// 增长"类断言可确定性观察；非法值忽略回落默认 30ms，生产不设置该变量。
function parseMockStreamIntervalMs(): number | undefined {
  const raw = process.env['EASYFILL_MOCK_STREAM_INTERVAL_MS']
  if (!raw || !/^\d+$/.test(raw)) return undefined
  const value = Number.parseInt(raw, 10)
  return value > 0 && value <= 10_000 ? value : undefined
}

// 组装真实服务：数据库与任务/资料库目录都落在 userData 之下（目录约定见阶段 2
// 计划：userData/easyfill.db、userData/tasks/<taskId>/ 与
// userData/library/<yyyy>/<mm>/<uuid><ext>），应用退出时统一关闭连接。
function createServices(): { core: EasyFillService; library: LibraryService } | null {
  try {
    const userDataPath = app.getPath('userData')
    const core = new EasyFillService({
      dbPath: join(userDataPath, 'easyfill.db'),
      // tasksRootDir 是文件存储根；任务目录实际布局为 <tasksRootDir>/tasks/<taskId>/。
      tasksRootDir: userDataPath,
      // 资料库副本目录（与 LibraryService 同一路径），仅用于诊断统计口径。
      libraryRootDir: join(userDataPath, 'library'),
      // Mock 场景只由 Main 进程环境变量选择，Renderer 无法修改或伪造场景。
      scenario: parseMockScenario(process.env['EASYFILL_MOCK_SCENARIO']),
      // Mock 流式增量间隔（E2E 注入；缺省回落服务内默认 30ms）。
      mockStreamIntervalMs: parseMockStreamIntervalMs()
    })
    // 资料库真实存储：与核心服务指向同一 SQLite 文件（各自持有连接，WAL 支持同
    // 进程双连接），副本落在 userData/library/ 下；登录态复用核心服务的会话断言。
    const library = new LibraryService({
      dbPath: join(userDataPath, 'easyfill.db'),
      libraryRootDir: join(userDataPath, 'library'),
      sessionHost: core
    })
    return { core, library }
  } catch (error) {
    // 数据库初始化失败（迁移损坏、目录不可写等）时不再拉起半可用应用；
    // startup 检查的真实化降级展示在步骤 9 落地。
    console.error('[EasyFill] 服务初始化失败，应用退出', error)
    app.quit()
    return null
  }
}

// Electron 完成初始化后再创建窗口，避免在 app ready 之前调用原生窗口能力。
app.whenReady().then(() => {
  // 设置稳定的应用标识，供 Windows 通知、任务栏和安装包识别。
  electronApp.setAppUserModelId('com.easyfill.desktop')

  // macOS 的 Dock 图标不读取 BrowserWindow.icon，开发运行时必须在应用就绪后单独设置。
  if (process.platform === 'darwin') app.dock?.setIcon(appIcon)

  const services = createServices()
  if (!services) return

  const disposeIpcHandlers = registerIpcHandlers(services)
  let disposed = false
  app.once('before-quit', () => {
    // 幂等清理：先移除 IPC Handler，再关闭数据库连接（保证 WAL 检查点完成）。
    if (disposed) return
    disposed = true
    disposeIpcHandlers()
    services.library.close()
    services.core.close()
  })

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
