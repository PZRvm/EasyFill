import { resolve } from 'path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

// Shared 目录只存放跨进程复用的纯类型、常量和纯函数，三个构建入口统一使用该别名。
const sharedAlias = {
  '@shared': resolve('src/shared')
}

// Main、Preload 和 Renderer 分别构建，避免不同运行环境的代码被错误打包到同一入口。
export default defineConfig({
  main: {
    resolve: {
      alias: sharedAlias
    }
  },
  preload: {
    resolve: {
      alias: sharedAlias
    }
  },
  renderer: {
    resolve: {
      alias: {
        ...sharedAlias,
        // Renderer 专属别名只在界面进程中启用，Main 和 Preload 不应引用页面代码。
        '@renderer': resolve('src/renderer/src')
      }
    },
    // Renderer 使用 React 插件处理 JSX、Fast Refresh 和相关编译转换。
    plugins: [react()]
  }
})
