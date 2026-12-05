// Docker 客户端验收：隔离本地目录，只通过正式 Preload 能力访问5555。
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const acceptDir = dirname(fileURLToPath(import.meta.url))
const root = resolve(acceptDir, '../../..')
const frontend = join(root, 'frontend')
const require = createRequire(join(frontend, 'package.json'))
const { _electron: electron } = require('@playwright/test')
const shots = join(acceptDir, 'screenshots')
mkdirSync(shots, { recursive: true })
const dataDir = mkdtempSync(join(tmpdir(), 'easyfill-docker-ui-'))
const account = `dockerui${Date.now()}@easyfill.local`
const password = 'Docker-UI-Smoke-2026'
let app
let page

async function launch(initial) {
  const env = { ...process.env, EASYFILL_DATA_DIR: dataDir }
  delete env.EASYFILL_FLASK_BASE_URL
  if (initial) env.EASYFILL_FLASK_BASE_URL = 'http://localhost:5555'
  app = await electron.launch({ args: ['.'], cwd: frontend, env })
  page = await app.firstWindow()
  page.setDefaultTimeout(15000)
  await page.waitForLoadState('domcontentloaded')
}
async function settings() {
  await page.evaluate(() => { location.hash = '#/settings' })
  await page.getByRole('textbox', { name: /服务器地址/ }).waitFor()
}
async function login() {
  await page.evaluate(async ({ account, password }) => {
    await window.easyfill.auth.login({ account, password })
  }, { account, password })
  await page.reload()
  await page.waitForLoadState('domcontentloaded')
}
try {
  // 初次用localhost连接同一Docker栈；然后真实点击设置页保存127.0.0.1地址。
  await launch(true)
  await page.evaluate(async ({ account, password }) => {
    await window.easyfill.auth.register({ account, displayName: 'Docker验收', password,
      confirmPassword: password, acceptedTerms: true })
  }, { account, password })
  await page.reload()
  await settings()
  const address = page.getByRole('textbox', { name: /服务器地址/ })
  await address.fill('http://127.0.0.1:5555')
  await page.getByRole('button', { name: '保存设置', exact: true }).click()
  await page.getByRole('heading', { name: '登录易填通' }).waitFor()
  console.log('设置页改为5555并清理旧会话：PASS')
  await login()
  await settings()
  assert.equal(await address.inputValue(), 'http://127.0.0.1:5555')
  await page.getByText('qwen3.8-flash').first().waitFor()
  await page.screenshot({ path: join(shots, 'docker-settings-5555.png'), fullPage: true })
  await app.close()
  app = undefined

  // 取消环境覆盖重新启动，验证保存值来自客户端本地KV。
  await launch(false)
  await login()
  await settings()
  const persisted = await page.evaluate(() => window.easyfill.settings.get())
  assert.equal(persisted.flaskBaseUrl, 'http://127.0.0.1:5555')
  console.log('无环境覆盖重启后5555持久化与重新登录：PASS')
  const fixture = join(frontend, 'tests/e2e/fixtures/个人简历.txt')
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, fixture)
  const task = await page.evaluate(async () => {
    const draft = await window.easyfill.tasks.createDraft({ name: 'Docker真实生成验收',
      taskType: 'generate', prompt: '请依据材料用一句话概括学生经历，不超过50字。' })
    await window.easyfill.tasks.addSourceFiles(draft.taskId)
    await window.easyfill.tasks.prepareFiles(draft.taskId)
    await window.easyfill.tasks.confirm(draft.taskId)
    return draft
  })
  const deadline = Date.now() + 180000
  let final
  while (Date.now() < deadline) {
    final = await page.evaluate(id => window.easyfill.tasks.get(id), task.taskId)
    if (['completed', 'failed', 'cancelled'].includes(final.status)) break
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  assert.equal(final.status, 'completed')
  assert.equal(final.providerBinding.modelId, 'qwen3.8-flash')
  const artifact = final.artifacts.find(item => item.artifactType === 'markdown')
  assert.ok(artifact)
  const content = await page.evaluate(({ id, artifactId }) =>
    window.easyfill.tasks.readArtifactContent(id, artifactId),
    { id: task.taskId, artifactId: artifact.artifactId })
  assert.ok(content.text.trim())
  await page.evaluate(id => { location.hash = `#/tasks/${id}/result` }, task.taskId)
  await page.getByRole('heading', { name: /Docker真实生成验收/ }).waitFor().catch(() => {})
  await page.screenshot({ path: join(shots, 'docker-generation-result.png'), fullPage: true })
  console.log('Electron→Docker5555→真实百炼→Markdown结果：PASS')
} finally {
  if (app) await app.close()
}
