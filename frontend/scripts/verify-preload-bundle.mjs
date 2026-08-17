import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const preloadPath = resolve('out/preload/index.js')
const preloadSource = await readFile(preloadPath, 'utf8')
const requiredModules = Array.from(
  preloadSource.matchAll(/require\(["']([^"']+)["']\)/g),
  (match) => match[1]
)
const forbiddenModules = requiredModules.filter((moduleName) => moduleName !== 'electron')

// Sandboxed Preload 只能依赖 Electron 提供的受限模块，第三方 require 会导致桥接整体失效。
if (forbiddenModules.length > 0) {
  throw new Error(`Preload 包含 sandbox 不可用依赖：${forbiddenModules.join(', ')}`)
}

console.log('Preload sandbox 依赖检查通过')
