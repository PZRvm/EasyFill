import { resolve } from 'path'
import { configDefaults, defineConfig } from 'vitest/config'

// Vitest 不自动继承 electron-vite 配置，因此显式复用生产代码的路径别名。
export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve('src/shared'),
      '@renderer': resolve('src/renderer/src')
    }
  },
  test: {
    environment: 'node',
    // Playwright 用例必须由真实 Electron 运行器执行，不能混入 Vitest 单元测试收集范围。
    exclude: [...configDefaults.exclude, 'tests/e2e/**']
  }
})
