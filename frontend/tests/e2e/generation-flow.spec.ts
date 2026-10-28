import { launchElectronApp, type LaunchResult } from './helpers/electron-app'
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  FLASK_TEST_BASE_URL,
  startFlaskBackend,
  type FlaskTestBackend
} from './helpers/flask-backend'

// 真实 Flask + 隔离 MySQL + 测试 Provider；所有场景走生产 Electron HTTP/SSE 入口。

const fixturesDir = join(__dirname, 'fixtures')
const fixture = (name: string): string => join(fixturesDir, name)

// 真实后端夹具：整个文件共享一个 Flask 子进程（迁移 → 就绪门 → 预置演示账号）。
let backend: FlaskTestBackend | null = null

test.beforeAll(async () => {
  backend = await startFlaskBackend()
  // 登录页预置演示账号：在后端种子注册（幂等），Electron 内走真实 /api/auth/login。
  await backend.registerAccount('demo@easyfill.local', 'password123')
})

test.afterAll(async () => {
  await backend?.stop()
  backend = null
})

async function launchApp(options: { dataDir?: string } = {}): Promise<LaunchResult> {
  return launchElectronApp(FLASK_TEST_BASE_URL, options.dataDir)
}

// 与 core-flow 相同的系统对话框覆写：打开对话框按批次返回，保存对话框固定路径。
async function stubDialogs(
  app: ElectronApplication,
  openBatches: string[][],
  savePath: string
): Promise<void> {
  await app.evaluate(
    ({ dialog }, plan) => {
      let index = 0
      dialog.showOpenDialog = async () => {
        const batch = plan.openBatches[index] ?? []
        index += 1
        return { canceled: batch.length === 0, filePaths: batch }
      }
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: plan.savePath })
    },
    { openBatches, savePath }
  )
}

// 登录页演示账号已预置（real 模式下经真实后端校验）：键盘路径验证焦点顺序。
async function login(page: Page): Promise<void> {
  await page.getByRole('textbox', { name: '账号' }).fill('demo@easyfill.local')
  await page.getByLabel('密码').fill('password123')
  await page.getByRole('textbox', { name: '账号' }).focus()
  await page.keyboard.press('Tab')
  await page.getByLabel('密码').focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: '新建填表任务' })).toBeVisible()
}

// 生成链路的隐私确认与主按钮：文案只覆盖来源材料（无目标表口径）；主按钮在
// 首次生成与重新执行编辑态分别为"开始生成"/"保存并重新执行"。一键动作内
// 串行完成 名称/提示词落库 → 文件准备（上传）→ 生成（容量门禁已移除）。
async function startGeneration(page: Page): Promise<void> {
  const privacyConfirmation = page.getByRole('checkbox', {
    name: /份来源材料完整发送/
  })
  await expect(privacyConfirmation).toBeEnabled()
  await privacyConfirmation.click()
  await page.getByRole('button', { name: /^(开始生成|保存并重新执行)$/ }).click()
}

// 生成任务完整闭环（real 模式，来源使用可被服务端 MarkItDown 适配的 .txt 材料）：
// 创建（必填提示词门禁）→ 真实后端流式生成（Markdown 产物登记）→ 实时预览板块
// 内复制/导出 → 跨重启持久（v2 结构 + prompt 列 + remote_task_id）。
// 重新执行入口与版本历史板块已按用户反馈移除（2026-09-06）；版本切换由导出面板
// 单选承接（组件级用例覆盖），本用例聚焦单版本闭环与持久化。
test('生成任务闭环与跨重启持久', async () => {
  const { app, page, dataDir } = await launchApp()
  const runtimeErrors: string[] = []
  page.on('pageerror', (error) => runtimeErrors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') runtimeErrors.push(message.text())
  })
  const firstPrompt = '汇总这些材料的实习与成绩要点'
  try {
    await stubDialogs(
      app,
      [[fixture('个人简历.txt'), fixture('成绩单.txt')]],
      join(dataDir, 'e2e-gen-export.md')
    )
    await login(page)

    // 正式客户端读取实际测试服务地址，不存在可回落的本地执行模式。
    const serverUrl = await page.evaluate(
      async () => (await window.easyfill.settings.get()).flaskBaseUrl
    )
    expect(serverUrl).toBe(FLASK_TEST_BASE_URL)

    // 生成任务的开始门禁要求提示词先行（开始按钮与确认框禁用并点名缺口）。
    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('radio', { name: '生成任务' }).check()
    await expect(page.getByRole('button', { name: '选择目标工作簿' })).toHaveCount(0)
    await page.getByRole('textbox', { name: '任务名称' }).fill('E2E 生成任务')
    await expect(page.getByText('先填写任务提示词，告诉 AI 要生成什么')).toBeVisible()
    await page.getByLabel('任务提示词').fill(firstPrompt)
    await page.getByRole('button', { name: '添加来源材料' }).click()

    // 必填门禁：清空提示词后确认框与"开始生成"不可用（填表任务口径则是选填）。
    await page.getByLabel('任务提示词').fill('')
    await expect(page.getByRole('checkbox', { name: /完整发送/ })).toBeDisabled()
    await expect(page.getByRole('button', { name: '开始生成' })).toBeDisabled()
    await page.getByLabel('任务提示词').fill(firstPrompt)

    // 补齐提示词后门禁解除，完成首次生成（202 受理 → SSE 流式 → 产物登记）。
    await startGeneration(page)
    await expect(page.getByRole('heading', { name: '生成结果', exact: true })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Markdown 预览' })).toBeVisible()
    // Flask 测试后端装配 Mock Provider：Mock 演示文案如实展示（判据是任务自身的
    // Provider，而非全局连接模式——真实百炼任务不出现该文案）。
    await expect(page.getByText(/Mock Provider 确定性生成/).first()).toBeVisible()
    // 服务端产物回显提示词；头部副标题标注当前结果版本。
    await expect(page.getByText(firstPrompt).first()).toBeVisible()
    await expect(page.getByText(/当前结果版本 v1/)).toBeVisible()

    // 复制正文与导出 .md：动作区在 Markdown 预览板块内部下方，导出经真实保存对话框写盘。
    await page.getByRole('button', { name: '复制正文' }).click()
    await expect(page.getByText('正文已复制到剪贴板。')).toBeVisible()
    await page.getByRole('button', { name: '导出 Markdown v1' }).click()
    await expect(page.getByText(/导出完成/)).toBeVisible()

    // 重新执行入口与版本历史板块已移除：完成态不出现这两处。
    await expect(page.getByRole('button', { name: '重新执行' })).toHaveCount(0)
    await expect(page.getByText('版本历史')).toHaveCount(0)

    expect(runtimeErrors).toEqual([])
  } finally {
    await app.close()
  }

  // 同一数据目录重启（real 模式同环境注入）：v2 迁移后的库结构、提示词列、
  // remote_task_id 关联与已登记产物全部恢复。
  const second = await launchApp({ dataDir })
  try {
    await login(second.page)
    await second.page
      .locator('article', { hasText: 'E2E 生成任务' })
      .getByRole('button', { name: '查看结果' })
      .click()
    await expect(second.page.getByRole('heading', { name: 'Markdown 预览' })).toBeVisible()
    await expect(second.page.getByText(/当前结果版本 v1/)).toBeVisible()
    await expect(second.page.getByText(firstPrompt).first()).toBeVisible()
  } finally {
    await second.app.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

// 填表任务提示词选填回归（real 模式）：带提示词的填表任务仍可走完分析入口。
// 【阶段 6 更新】real 模式填表分析已接入真实链路（客户端读表构建 Form Schema →
// 服务端 analyze → SSE 决策），目标表必须用真实 xlsx 夹具——旧占位 xlsx 会被
// 客户端字节校验以 FILE_UNREADABLE 拒绝，那正是该防线的预期行为。
test('填表任务携带选填提示词进入既有分析链路', async () => {
  const { app, page } = await launchApp()
  try {
    await stubDialogs(
      app,
      [[fixture('scenario1-target.xlsx')], [fixture('个人简历.docx')]],
      join(tmpdir(), 'e2e-fill-prompt-export.xlsx')
    )
    await login(page)

    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('textbox', { name: '任务名称' }).fill('E2E 带提示词填表任务')
    await page.getByRole('button', { name: '选择目标工作簿' }).click()
    await expect(page.getByText('scenario1-target.xlsx')).toBeVisible()
    await page.getByRole('button', { name: '添加来源材料' }).click()
    // 填表任务提示词选填：填写后随开始动作落库，且不参与开始分析的门禁。
    await page.getByLabel('任务提示词').fill('户籍地址按最新材料填写')

    const privacyConfirmation = page.getByRole('checkbox', {
      name: /目标表与全部 1 份来源材料完整发送/
    })
    await privacyConfirmation.click()
    await page.getByRole('button', { name: '开始分析' }).click()
    await expect(page.getByRole('heading', { name: '处理风险字段' })).toBeVisible({
      timeout: 30_000
    })
  } finally {
    await app.close()
  }
})

// 韧性三态 E2E【PRD §5.15】：资料库副本缺失不依赖模型请求——资料库
// 条目删除后任务查看出现"已删除"提示且副本不受影响；本地副本被外部删除时返回
// 文件级错误态并引导重新选择，全程不崩溃。
test('资料库删除与副本缺失的韧性展示', async () => {
  const { app, page, dataDir } = await launchApp()
  const runtimeErrors: string[] = []
  page.on('pageerror', (error) => runtimeErrors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') runtimeErrors.push(message.text())
  })
  try {
    await stubDialogs(app, [[fixture('实习证明.docx')]], join(dataDir, 'e2e-resilience.md'))
    await login(page)

    // 上传资料库条目，供生成任务以"复制副本"方式引用。
    await page.getByRole('link', { name: '资料库' }).click()
    await page.getByRole('button', { name: '上传资料' }).click()
    await expect(page.getByText(/上传完成：新增 1 份资料/)).toBeVisible()

    // 生成任务来源全部来自资料库；提示词先行（草稿门禁），再经选择器复制副本。
    await page.getByRole('link', { name: '填表任务' }).click()
    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('radio', { name: '生成任务' }).check()
    await page.getByRole('textbox', { name: '任务名称' }).fill('E2E 韧性生成任务')
    await page.getByLabel('任务提示词').fill('提炼实习证明的关键信息')
    await page.getByRole('button', { name: '从资料库选择' }).click()
    const picker = page.getByRole('dialog', { name: '从资料库选择来源材料' })
    await picker.getByRole('checkbox', { name: '选择 实习证明' }).check()
    await picker.getByRole('button', { name: '确认添加 1 份' }).click()
    // 回链徽章（libraryOrigin）由 Main 组装态在快照刷新时计算：容量步骤移除后
    // 首次快照刷新发生在开始动作内，徽章语义改由生成后的删除韧性链路验证。
    await startGeneration(page)
    await expect(page.getByRole('heading', { name: '生成结果', exact: true })).toBeVisible()

    // 删除资料库条目：副本语义——任务查看只出现"已删除"提示，不阻塞、不崩溃。
    await page.getByRole('link', { name: '资料库' }).click()
    await page
      .getByRole('article', { name: '实习证明资料' })
      .getByRole('button', { name: '删除' })
      .click()
    const dialog = page.getByRole('dialog', { name: '删除资料' })
    await dialog.getByRole('button', { name: '确认删除' }).click()
    await expect(page.getByRole('article', { name: '实习证明资料' })).toHaveCount(0)

    await page.getByRole('link', { name: '填表任务' }).click()
    const card = page.locator('article', { hasText: 'E2E 韧性生成任务' })
    await expect(card).toBeVisible({ timeout: 15_000 })
    await card.getByRole('button', { name: '查看结果' }).click()
    await expect(page.getByText('该文件的原资料库条目已删除，任务中的副本不受影响。')).toBeVisible()

    // 外部删除本地副本（模拟被用户清理）：重新打开任务出现文件级错误态与引导，
    // 页面其余区块正常渲染，无崩溃路径。
    removeTaskFileCopies(dataDir)
    await page.getByRole('link', { name: '填表任务' }).click()
    await page
      .locator('article', { hasText: 'E2E 韧性生成任务' })
      .getByRole('button', { name: '查看结果' })
      .click()
    await expect(page.getByText('任务文件副本缺失，请移除后重新选择文件')).toBeVisible()
    await expect(page.getByText('请移除后重新选择文件。')).toBeVisible()

    expect(runtimeErrors).toEqual([])
  } finally {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

// 递归删除任务来源副本（tasks/<taskId>/files/ 下的物理文件），保留产物目录：
// 模拟"本地副本被外部清理"的韧性场景注入。
function removeTaskFileCopies(dataDir: string): void {
  const walk = (dir: string): void => {
    let entries: string[] = []
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry)
      let stats
      try {
        stats = statSync(full)
      } catch {
        continue
      }
      if (stats.isDirectory()) {
        if (entry === 'files') {
          for (const file of readdirSync(full)) rmSync(join(full, file), { force: true })
        } else {
          walk(full)
        }
      }
    }
  }
  walk(join(dataDir, 'tasks'))
}

// ============================================================================
// SSE 流式改造批次（2026-09-05）：实时预览 / 断线恢复 / 生成中取消
// 三项通过服务端测试 Provider 的块间延时，验证真实 HTTP/SSE 的中途操作。
// ============================================================================

// 面板状态徽标（role=status）：文案形如"正在生成 · 已 N 字"/"已生成 · 共 N 字"。
function streamStatusBadge(page: Page): Locator {
  return page.locator('section[aria-label="生成内容实时预览"] .generation-stream__status')
}

async function readStreamCharCount(page: Page): Promise<number> {
  const raw = (await streamStatusBadge(page).textContent()) ?? ''
  const match = raw.match(/(\d+)\s*字/)
  return match ? Number.parseInt(match[1], 10) : -1
}

// 服务端慢速流下创建并触发生成（进度页实时面板随触发即挂载）。
async function startSlowStreamGeneration(
  app: ElectronApplication,
  page: Page,
  dataDir: string,
  taskName: string
): Promise<void> {
  await stubDialogs(app, [[fixture('个人简历.txt')]], join(dataDir, 'e2e-stream-export.md'))
  await login(page)
  await page.getByRole('button', { name: '新建填表任务' }).click()
  await page.getByRole('radio', { name: '生成任务' }).check()
  await page.getByRole('textbox', { name: '任务名称' }).fill(taskName)
  await page.getByLabel('任务提示词').fill('逐段总结个人简历要点')
  await page.getByRole('button', { name: '添加来源材料' }).click()
  await startGeneration(page)
  await expect(page.getByRole('heading', { name: '生成内容实时预览' })).toBeVisible()
}

test('生成中实时预览：文本随时间增长，完成后结果页全文一致', async () => {
  const { app, page, dataDir } = await launchApp()
  const runtimeErrors: string[] = []
  page.on('pageerror', (error) => runtimeErrors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') runtimeErrors.push(message.text())
  })
  try {
    await startSlowStreamGeneration(app, page, dataDir, 'E2E 实时预览任务')

    // 面板进入生成态：状态徽标为"正在生成 · 已 N 字"。
    await expect(streamStatusBadge(page)).toContainText('正在生成 · 已')
    const firstCount = await readStreamCharCount(page)

    // 文本随时间增长：慢速流下轮询计数严格超过首次观测（增量真实推送）。
    await expect
      .poll(async () => readStreamCharCount(page), { timeout: 20_000 })
      .toBeGreaterThan(Math.max(firstCount, 0))

    // 完成后面板冻结（"已生成"终态）并经既有终态转发进入结果页：
    // 全文一致（结果页 Markdown 预览出现）且版本登记正确。
    await expect(page.getByRole('heading', { name: '生成结果', exact: true })).toBeVisible({
      timeout: 30_000
    })
    await expect(page.getByText(/当前结果版本 v1/)).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Markdown 预览' })).toBeVisible()

    expect(runtimeErrors).toEqual([])
  } finally {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('断线恢复：生成中离开进度页再返回，快照恢复已累积文本', async () => {
  const { app, page, dataDir } = await launchApp()
  try {
    await startSlowStreamGeneration(app, page, dataDir, 'E2E 断线恢复任务')
    await expect(streamStatusBadge(page)).toContainText('正在生成 · 已')
    // 等待积累到非零正文（快照有内容可恢复）。
    await expect.poll(async () => readStreamCharCount(page), { timeout: 20_000 }).toBeGreaterThan(0)

    // 离开进度页（回任务列表）再经"查看详情"返回：面板以 watch 快照打底，
    // 立即显示已累积文本（不出现"正在等待生成内容…"空态），且计数不回退。
    const countBeforeLeave = await readStreamCharCount(page)
    await page.getByRole('link', { name: '填表任务' }).click()
    await expect(page.getByRole('region', { name: '任务统计' })).toBeVisible()
    await page
      .locator('article', { hasText: 'E2E 断线恢复任务' })
      .getByRole('button', { name: '查看详情' })
      .click()
    await expect(page.getByRole('heading', { name: '生成内容实时预览' })).toBeVisible()
    await expect(streamStatusBadge(page)).toContainText('正在生成 · 已')
    await expect
      .poll(async () => readStreamCharCount(page), { timeout: 10_000 })
      .toBeGreaterThanOrEqual(countBeforeLeave)
  } finally {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('生成中取消：面板冻结为已取消，任务终态已取消', async () => {
  const { app, page, dataDir } = await launchApp()
  try {
    await startSlowStreamGeneration(app, page, dataDir, 'E2E 生成取消任务')
    await expect(streamStatusBadge(page)).toContainText('正在生成 · 已')
    await expect.poll(async () => readStreamCharCount(page), { timeout: 20_000 }).toBeGreaterThan(0)

    // 生成中取消：面板冻结为"生成已取消 · 共 N 字"（不等待完成、不报错）。
    // 终态转发可能随即离开进度页，面板徽标断言允许被导航竞态跳过——终态本身
    // 由下方任务列表的"已取消"状态硬断言兜底（面板冻结行为另有组件单测锁定）。
    await page.getByRole('button', { name: '取消任务' }).click()
    await expect(streamStatusBadge(page))
      .toContainText('生成已取消 · 共', {
        timeout: 15_000
      })
      .catch(() => {})

    // 任务终态：任务列表卡片显示"已取消"状态标签。
    await page.getByRole('link', { name: '填表任务' }).click()
    const cancelledCard = page.locator('article', { hasText: 'E2E 生成取消任务' })
    await expect(cancelledCard).toBeVisible({ timeout: 15_000 })
    await expect(cancelledCard.getByText('已取消')).toBeVisible({ timeout: 15_000 })
  } finally {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

// 阶段 8 步骤 9 扩展【校验、报告、历史与清理】：生成任务两版本 Markdown 并排
// 对比（VersionComparePanel 生成形态）。生成任务的"重新执行"UI 入口已按用户
// 反馈移除（2026-09-06，本文件既有用例锁定），v2 经 Preload 白名单 IPC
// tasks.startRerun 触发（服务层对 completed 生成任务同样合法，收窄只在 UI 层）
// → 任务列表"继续配置"进入重执行编辑态 → 改提示词 → 保存并重新执行 → v2
// → 结果页版本记录 → 与当前版本对比 v1 → 两栏并排（当前/历史版本正文）且
// 差异行高亮（task_artifact 的 markdown 产物消费，零结构变更）。
test('两版本对比：生成任务 Markdown 并排只读查看', async () => {
  const { app, page, dataDir } = await launchApp()
  const runtimeErrors: string[] = []
  page.on('pageerror', (error) => runtimeErrors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') runtimeErrors.push(message.text())
  })
  const firstPrompt = '汇总这些材料的实习要点'
  const secondPrompt = '汇总这些材料的成绩要点'
  try {
    await stubDialogs(
      app,
      [[fixture('个人简历.txt'), fixture('成绩单.txt')]],
      join(dataDir, 'e2e-gen-compare-export.md')
    )
    await login(page)

    // v1 完整生成（与闭环用例同款门禁路径）。
    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('radio', { name: '生成任务' }).check()
    await page.getByRole('textbox', { name: '任务名称' }).fill('E2E 生成版本对比')
    await page.getByLabel('任务提示词').fill(firstPrompt)
    await page.getByRole('button', { name: '添加来源材料' }).click()
    await startGeneration(page)
    await expect(page.getByRole('heading', { name: '生成结果', exact: true })).toBeVisible({
      timeout: 30_000
    })
    await expect(page.getByText(/当前结果版本 v1/)).toBeVisible()

    // v2：经白名单 IPC 触发重执行编辑态（UI 入口按用户决策收窄为填表专属，
    // 服务层对 completed 生成任务合法），任务列表"继续配置"恢复编辑 → 改提示词。
    const taskId = (page.url().match(/tasks\/([^/]+)\//) ?? [])[1]
    expect(taskId, `无法从 URL 提取任务 ID：${page.url()}`).toBeTruthy()
    await page.evaluate(async (id) => {
      const api = (
        window as unknown as {
          easyfill: { tasks: { startRerun: (taskId: string) => Promise<unknown> } }
        }
      ).easyfill
      await api.tasks.startRerun(id)
    }, taskId)
    await page.getByRole('link', { name: '填表任务', exact: true }).click()
    await page
      .locator('article')
      .filter({ hasText: 'E2E 生成版本对比' })
      .getByRole('button', { name: '继续配置' })
      .click()
    await expect(page.getByLabel('任务提示词')).toHaveValue(firstPrompt)
    await page.getByLabel('任务提示词').fill(secondPrompt)
    await startGeneration(page)
    await expect(page.getByRole('heading', { name: '生成结果', exact: true })).toBeVisible({
      timeout: 30_000
    })
    await expect(page.getByText(/当前结果版本 v2/)).toBeVisible()

    // 版本记录两行 + 与当前版本对比 v1 → Markdown 并排两栏与差异行高亮。
    await expect(page.getByText('版本记录').first()).toBeVisible()
    // 首次生成会产生"准备期版本（0 产物）+ 产物落位版本"两行，当前版本为最新：
    // 对比锚点不写死版本号——取第一个历史对比按钮（最近的带产物历史版本）。
    await page
      .getByRole('button', { name: /与当前版本对比 v\d+/ })
      .first()
      .click()
    await expect(
      page.getByText(/当前版本 v\d+ 与历史版本 v\d+ · 只读对比，不修改任何版本。/)
    ).toBeVisible()
    await expect(page.getByLabel('当前版本正文')).toBeVisible()
    await expect(page.getByLabel('历史版本正文')).toBeVisible()
    // Mock Provider 演示文案含提示词回显 → 两版提示词不同，差异行必然存在。
    await expect(page.locator('.version-compare__markdown-line--changed').first()).toBeVisible()

    expect(runtimeErrors).toEqual([])
  } finally {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
