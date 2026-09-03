import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page
} from '@playwright/test'
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  FLASK_TEST_BASE_URL,
  startFlaskBackend,
  type FlaskTestBackend
} from './helpers/flask-backend'

// 阶段 4 E2E【PRD 3.5/3.6/3.8】→ 阶段 5 步骤 10 真实链路改造：
// 生成闭环与填表带提示词两项用例改为 real 模式——经 Flask 子进程夹具（真实后端
// + Mock Provider）走创建 → 上传 → 容量精算 → 生成全链路；填表任务分析仍为本地
// Mock（真实填表分析属阶段 6，进度页有显式提示）。韧性三态不依赖后端，保持 mock
// 模式回归。全部用例走真实 Electron Preload 入口与真实本地 SQLite（v2 结构）。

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

interface LaunchResult {
  app: ElectronApplication
  page: Page
  dataDir: string
}

// real 模式注入：EASYFILL_BACKEND_CONNECTION + EASYFILL_FLASK_BASE_URL 指向测试
// 端口（服务构造期读取，Main 装配零改动）；mock 模式不注入，行为与既有用例一致。
async function launchApp(
  options: { scenario?: string; dataDir?: string; real?: boolean } = {}
): Promise<LaunchResult> {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'easyfill-e2e-gen-'))
  const app = await electron.launch({
    args: ['.'],
    env: {
      ...process.env,
      EASYFILL_MOCK_SCENARIO: options.scenario ?? 'success',
      EASYFILL_DATA_DIR: dataDir,
      ...(options.real
        ? { EASYFILL_BACKEND_CONNECTION: 'real', EASYFILL_FLASK_BASE_URL: FLASK_TEST_BASE_URL }
        : {})
    }
  })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  return { app, page, dataDir }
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
  await page.getByRole('textbox', { name: '账号' }).focus()
  await page.keyboard.press('Tab')
  await page.getByLabel('密码').focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: '新建填表任务' })).toBeVisible()
}

// 生成链路的隐私确认与主按钮：文案只覆盖来源材料（无目标表口径）；主按钮在
// 首次生成与重新执行编辑态分别为"开始生成"/"保存并重新执行"。
async function startGeneration(page: Page): Promise<void> {
  const privacyConfirmation = page.getByRole('checkbox', {
    name: /份来源材料完整发送/
  })
  await expect(privacyConfirmation).toBeEnabled()
  await privacyConfirmation.click()
  await page.getByRole('button', { name: /^(开始生成|保存并重新执行)$/ }).click()
}

// 生成任务完整闭环（real 模式，来源使用可被服务端 MarkItDown 适配的 .txt 材料）：
// 创建（必填提示词门禁）→ 真实后端生成（Markdown 经响应返回并登记产物）→
// 预览/复制/导出 → 重新执行（改提示词 → 服务端 restart_version → 新版本完整重跑）
// → 旧版本产物可查 → 跨重启持久（v2 结构 + prompt 列 + remote_task_id）。
test('生成任务闭环、重新执行新版本与重启持久', async () => {
  const { app, page, dataDir } = await launchApp({ real: true })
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

    // real 模式防伪断言：确认连接模式确为 real（服务端 Mock Provider 的 Markdown
    // 与客户端夹具几乎同文，若环境注入失败退回 mock，本用例的全绿将失去"真实
    // 链路"意义——此处直接判失败，杜绝假绿）。
    const connectionMode = await page.evaluate(async () => {
      const api = (
        window as unknown as {
          easyfill: { settings: { get: () => Promise<{ backendConnection: string }> } }
        }
      ).easyfill
      return (await api.settings.get()).backendConnection
    })
    expect(connectionMode).toBe('real')

    // 生成任务的草稿门禁要求提示词先行（ensureDraft 拦截空提示词的首个文件动作），
    // 因此先填提示词再加入来源；必填门禁在容量通过后以"清空再恢复"的方式验证。
    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('radio', { name: '生成任务' }).check()
    await expect(page.getByRole('button', { name: '选择目标工作簿' })).toHaveCount(0)
    await page.getByRole('textbox', { name: '任务名称' }).fill('E2E 生成任务')
    await expect(page.getByText('先填写任务提示词，告诉 AI 要生成什么')).toBeVisible()
    await page.getByLabel('任务提示词').fill(firstPrompt)
    await page.getByRole('button', { name: '添加来源材料' }).click()
    // 真实链路：prepare 一次 IPC 内完成创建 → 整批上传 → 服务端容量精算。
    await page.getByRole('button', { name: '准备文件并检查容量' }).click()
    await expect(page.getByText('容量可用')).toBeVisible()

    // 必填门禁：清空提示词后"开始生成"不可用（填表任务口径则是选填），恢复后解除。
    await page.getByLabel('任务提示词').fill('')
    await expect(page.getByRole('button', { name: '开始生成' })).toBeDisabled()
    await page.getByLabel('任务提示词').fill(firstPrompt)

    // 补齐提示词后门禁解除，完成首次生成（真实后端返回 Markdown 并登记产物）。
    await startGeneration(page)
    await expect(page.getByRole('heading', { name: '生成结果' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Markdown 预览' })).toBeVisible()
    // 服务端 Mock Provider 的确定性 Markdown：版本与提示词由后端回显。
    await expect(page.getByText('分析版本：v1')).toBeVisible()
    await expect(page.getByText(firstPrompt).first()).toBeVisible()

    // 复制正文与导出 .md：正文来自 readArtifactContent，导出经真实保存对话框写盘。
    await page.getByRole('button', { name: '复制正文' }).click()
    await expect(page.getByText('正文已复制到剪贴板。')).toBeVisible()
    await page.getByRole('button', { name: '导出 Markdown' }).click()
    await expect(page.getByText(/导出完成/)).toBeVisible()

    // 重新执行：入口把任务交回创建页编辑态，类型锁定，改提示词后完整重跑
    //（新指纹 → 服务端 restart_version → 新 Analysis Version 与新产物）。
    await page.getByRole('button', { name: '重新执行' }).click()
    await expect(page.getByRole('heading', { name: '重新执行任务' })).toBeVisible()
    await expect(page.getByRole('radio', { name: '生成任务' })).toBeDisabled()
    const secondPrompt = '改用表格形式汇总全部材料要点'
    await page.getByLabel('任务提示词').fill(secondPrompt)
    await page.getByRole('button', { name: '准备文件并检查容量' }).click()
    await expect(page.getByText('容量可用')).toBeVisible()
    await startGeneration(page)

    // 新版本结果：版本号递增、提示词换新，旧版本与产物保留可查（版本历史可切换）。
    await expect(page.getByRole('heading', { name: '生成结果' })).toBeVisible()
    await expect(page.getByText('分析版本：v2')).toBeVisible()
    await expect(page.getByText(secondPrompt).first()).toBeVisible()
    await page.getByRole('button', { name: /查看版本 v1 / }).click()
    await expect(page.getByText('分析版本：v1')).toBeVisible()
    await expect(page.getByText(firstPrompt).first()).toBeVisible()

    expect(runtimeErrors).toEqual([])
  } finally {
    await app.close()
  }

  // 同一数据目录重启（real 模式同环境注入）：v2 迁移后的库结构、提示词列、
  // remote_task_id 关联与跨版本产物全部恢复。
  const second = await launchApp({ dataDir, real: true })
  try {
    await login(second.page)
    await second.page
      .locator('article', { hasText: 'E2E 生成任务' })
      .getByRole('button', { name: '查看结果' })
      .click()
    await expect(second.page.getByText('分析版本：v2')).toBeVisible()
    await second.page.getByRole('button', { name: /查看版本 v1 / }).click()
    await expect(second.page.getByText('分析版本：v1')).toBeVisible()
  } finally {
    await second.app.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

// 填表任务提示词选填回归（real 模式）：带提示词的填表任务仍可走完既有分析入口；
// real 模式下填表分析保持本地 Mock（真实填表分析属阶段 6，无行为回归）。
test('填表任务携带选填提示词进入既有分析链路', async () => {
  const { app, page } = await launchApp({ real: true })
  try {
    await stubDialogs(
      app,
      [[fixture('奖学金申请.xlsx')], [fixture('个人简历.docx')]],
      join(tmpdir(), 'e2e-fill-prompt-export.xlsx')
    )
    await login(page)

    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('textbox', { name: '任务名称' }).fill('E2E 带提示词填表任务')
    await page.getByRole('button', { name: '选择目标工作簿' }).click()
    await expect(page.getByText('奖学金申请.xlsx')).toBeVisible()
    await page.getByRole('button', { name: '添加来源材料' }).click()
    // 填表任务提示词选填：填写后随草稿保存，且不参与开始分析的门禁。
    await page.getByLabel('任务提示词').fill('户籍地址按最新材料填写')
    await page.getByRole('button', { name: '准备文件并检查容量' }).click()
    await expect(page.getByText('容量可用')).toBeVisible()
    // 容量检查触发状态同步后，提示词输入不丢失。
    await expect(page.getByLabel('任务提示词')).toHaveValue('户籍地址按最新材料填写')

    const privacyConfirmation = page.getByRole('checkbox', {
      name: /目标表与全部 1 份来源材料完整发送/
    })
    await privacyConfirmation.click()
    await page.getByRole('button', { name: '开始分析' }).click()
    await expect(page.getByRole('heading', { name: '处理风险字段' })).toBeVisible()
  } finally {
    await app.close()
  }
})

// 韧性三态 E2E【PRD §5.15】：资料库侧不依赖后端，保持 mock 模式回归——资料库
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
    await page.getByRole('button', { name: '准备文件并检查容量' }).click()
    await expect(page.getByText('容量可用')).toBeVisible()
    // 回链徽标在准备触发的状态同步后可见（libraryOrigin 由 Main 组装态计算）。
    await expect(page.getByRole('button', { name: /来自资料库 实习证明/ })).toBeVisible()
    await startGeneration(page)
    await expect(page.getByRole('heading', { name: '生成结果' })).toBeVisible()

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
    await page
      .locator('article', { hasText: 'E2E 韧性生成任务' })
      .getByRole('button', { name: '查看结果' })
      .click()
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
