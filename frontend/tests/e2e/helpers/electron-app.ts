import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface LaunchResult {
  app: ElectronApplication
  page: Page
  dataDir: string
}

/** 三套 E2E 使用同一正式入口，只传真实服务地址和隔离本地数据目录。 */
export async function launchElectronApp(baseUrl: string, dataDir?: string): Promise<LaunchResult> {
  const isolatedDir = dataDir ?? mkdtempSync(join(tmpdir(), 'easyfill-e2e-'))
  const app = await electron.launch({
    args: ['.'],
    env: {
      ...process.env,
      EASYFILL_FLASK_BASE_URL: baseUrl,
      EASYFILL_DATA_DIR: isolatedDir
    }
  })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  return { app, page, dataDir: isolatedDir }
}
