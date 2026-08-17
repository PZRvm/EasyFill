import { defineConfig } from '@playwright/test'

// Electron E2E 串行运行并复用生产构建，避免多个应用实例争用同一 Mock 工作区。
export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  workers: 1,
  timeout: 45_000,
  expect: { timeout: 8_000 },
  reporter: [['list']],
  outputDir: 'test-results'
})
