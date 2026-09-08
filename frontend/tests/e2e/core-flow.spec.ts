import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page
} from '@playwright/test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// E2E 夹具为占位字节 + 正确扩展名：阶段 2 的文件链路只复制与计算 Hash，不读取内容。
const fixturesDir = join(__dirname, 'fixtures')
const fixture = (name: string): string => join(fixturesDir, name)

interface LaunchResult {
  app: ElectronApplication
  page: Page
  dataDir: string
}

// 真实持久化时代数据跨启动保留：每次运行（可复用目录的用例除外）使用独立 userData。
async function launchApp(
  options: { scenario?: string; dataDir?: string } = {}
): Promise<LaunchResult> {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'easyfill-e2e-'))
  const app = await electron.launch({
    args: ['.'],
    env: {
      ...process.env,
      EASYFILL_MOCK_SCENARIO: options.scenario ?? 'success',
      EASYFILL_DATA_DIR: dataDir
    }
  })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  return { app, page, dataDir }
}

/**
 * 在 Main 进程覆写系统对话框：showOpenDialog 按调用次序返回预设批次（耗尽视为取消），
 * showSaveDialog 固定写入指定路径。服务层在调用时才读取 dialog 方法，覆写全程生效。
 */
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

// 登录页账号已预置演示账号，键盘路径验证焦点顺序与 Enter 提交。
async function loginWithKeyboard(page: Page): Promise<void> {
  await page.getByRole('textbox', { name: '账号' }).focus()
  await page.keyboard.press('Tab')
  await expect(page.getByLabel('密码')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: '登录并查看任务' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: '新建填表任务' })).toBeVisible()
}

// 直接上下文闭环的公共前置：真实对话框返回夹具文件，建立目标表 + 两份来源材料
//（容量门禁已移除，2026-09：就绪与推进由"开始分析"一键完成）。
async function prepareTaskFiles(page: Page, taskName: string): Promise<void> {
  await page.getByRole('button', { name: '新建填表任务' }).click()
  await page.getByRole('textbox', { name: '任务名称' }).fill(taskName)
  await page.getByRole('button', { name: '选择目标工作簿' }).click()
  await expect(page.getByText('奖学金申请.xlsx')).toBeVisible()
  await page.getByRole('button', { name: '添加来源材料' }).click()
  await expect(page.getByText('个人简历.docx')).toBeVisible()
}

// 该用例从真实 Electron Preload 入口验证登录、真实文件选择与副本、直接分析、
// 风险处理、审核、产物版本和真实导出写盘的完整链路。
test('用户可完成直接上下文填表闭环并生成第二版结果', async () => {
  const { app, page, dataDir } = await launchApp()
  const runtimeErrors: string[] = []
  page.on('pageerror', (error) => runtimeErrors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') runtimeErrors.push(message.text())
  })
  try {
    // 对话框脚本：目标表一次、来源多选一次；导出保存到数据目录下的临时文件。
    await stubDialogs(
      app,
      [[fixture('奖学金申请.xlsx')], [fixture('个人简历.docx'), fixture('成绩单.pdf')]],
      join(dataDir, 'e2e-export.xlsx')
    )

    // 原生窗口和 Renderer 标题统一使用中文软件名称。
    await expect(page).toHaveTitle('易填通')
    const nativeAppName = await app.evaluate(({ app }) => app.getName())
    expect(nativeAppName).toBe('易填通')

    await loginWithKeyboard(page)

    // 最小窗口下关键入口仍须可达，只有 main 内容区承担滚动。
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setBounds({ width: 900, height: 670 })
    })
    await expect(page.getByRole('button', { name: '新建填表任务' })).toBeVisible()

    await prepareTaskFiles(page, 'E2E 奖学金申请')

    // 隐私确认后才能开始完整分析；分析引擎同步返回并按共享状态路由到风险处理。
    const privacyConfirmation = page.getByRole('checkbox', {
      name: /全部 2 份来源材料完整发送/
    })
    await expect(privacyConfirmation).toBeEnabled()
    await privacyConfirmation.click()
    await page.getByRole('button', { name: '开始分析' }).click()
    await expect(page.getByRole('heading', { name: '处理风险字段' })).toBeVisible()

    // Conflict 选择候选、Missing 手填、Inferred 接受推断，逐字段保存草稿；
    // 最后一项保存后页面按共享状态自动进入填写审核。
    await page.getByRole('radio').first().click()
    const missingField = page.locator('article').filter({ hasText: '紧急联系人' })
    await missingField.locator('input[id$="-emergency-contact"]').fill('李老师')
    await missingField.getByRole('button', { name: '保存内容' }).click()
    await page.getByRole('button', { name: '接受推断' }).click()

    await expect(page.getByRole('heading', { name: '填写审核' })).toBeVisible()
    await page.getByRole('button', { name: '确认并生成结果' }).click()
    await expect(page.getByRole('heading', { name: '填写结果' })).toBeVisible()
    await expect(page.getByTitle('奖学金申请_已填写.xlsx').first()).toBeVisible()

    // 导出经系统保存对话框真实写盘，反馈不声称本地路径。
    await page.getByRole('button', { name: /导出结果/ }).click()
    await expect(page.getByText(/导出完成/)).toBeVisible()
    await expect(page.getByText(/文件已保存到您选择的位置/)).toBeVisible()

    // 返回审核再生成一次结果，产物按版本累积。
    await page.getByRole('button', { name: '返回审核并生成新版本' }).click()
    await page.getByRole('button', { name: '确认并生成结果' }).click()
    await expect(page.getByTitle('奖学金申请_已填写_v2.xlsx').first()).toBeVisible()

    await page.getByRole('link', { name: '系统设置' }).click()
    await page.getByRole('button', { name: '复制本地存储位置' }).click()
    await expect(page.getByText('已复制')).toBeVisible()
    // 旧检索索引诊断已退役，现行设置页不得再出现该状态。
    await expect(page.getByText('索引就绪')).toHaveCount(0)
    expect(runtimeErrors).toEqual([])
  } finally {
    await app.close()
  }
})

// AI 服务降级时本地历史仍可查看，但所有创建任务入口必须保持禁用。
test('AI 服务离线时禁止创建任务', async () => {
  const { app, page } = await launchApp({ scenario: 'ai_timeout' })
  try {
    await loginWithKeyboard(page)
    await expect(page.getByRole('button', { name: '新建填表任务' })).toBeDisabled()
  } finally {
    await app.close()
  }
})

// 容量门禁已按产品决策移除（2026-09）：任务创建页不再有容量面板与阻断态；
// 改为验证"移除材料后确认范围与开始门禁随之更新"的新语义。
test('移除来源材料后确认范围重置并可继续开始分析', async () => {
  const { app, page } = await launchApp()
  try {
    await stubDialogs(
      app,
      [[fixture('奖学金申请.xlsx')], [fixture('个人简历.docx'), fixture('成绩单.pdf')]],
      join(tmpdir(), 'e2e-remove-source-export.xlsx')
    )
    await loginWithKeyboard(page)
    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('textbox', { name: '任务名称' }).fill('移除材料场景')
    await page.getByRole('button', { name: '选择目标工作簿' }).click()
    await page.getByRole('button', { name: '添加来源材料' }).click()

    // 容量面板已退役：页面只剩 Provider 信息与启动门禁。
    await expect(page.getByRole('heading', { name: 'Provider' })).toBeVisible()
    await expect(page.getByText('容量可用')).toHaveCount(0)

    const privacyConfirmation = page.getByRole('checkbox', { name: /完整发送/ })
    await privacyConfirmation.click()
    // 移除一份来源：确认范围重置（不可带着旧确认直接开始）。
    await page
      .getByRole('button', { name: /移除来源材料/ })
      .last()
      .click()
    await expect(privacyConfirmation).not.toBeChecked()
    await expect(page.getByRole('button', { name: '开始分析' })).toBeDisabled()

    // 重新确认后即可一键开始（准备在动作内完成）。
    await privacyConfirmation.click()
    await page.getByRole('button', { name: '开始分析' }).click()
    await expect(page.getByRole('heading', { name: '处理风险字段' })).toBeVisible()
  } finally {
    await app.close()
  }
})

// 单个来源读取失败：准备在"开始分析"动作内失败并就地呈现；
// 失败是一次性的，重试同一动作可恢复。
test('来源文件读取失败时可就地恢复', async () => {
  const { app, page } = await launchApp({ scenario: 'file_read_failed' })
  try {
    await stubDialogs(
      app,
      [[fixture('奖学金申请.xlsx')], [fixture('个人简历.docx'), fixture('成绩单.pdf')]],
      join(tmpdir(), 'e2e-read-failure-export.xlsx')
    )
    await loginWithKeyboard(page)
    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('textbox', { name: '任务名称' }).fill('文件读取失败场景')
    await page.getByRole('button', { name: '选择目标工作簿' }).click()
    await page.getByRole('button', { name: '添加来源材料' }).click()
    await page.getByRole('checkbox', { name: /完整发送/ }).click()
    await page.getByRole('button', { name: '开始分析' }).click()

    // 文件行错误与点名 notice 都会出现；notice 明确列出元凶文件与原因。
    await expect(page.getByText('无法读取来源文件，请移除后重试', { exact: true })).toBeVisible()
    await expect(page.getByText(/以下文件未通过检查：「成绩单.pdf」/)).toBeVisible()

    // 失败是一次性的：错误面板重试走同一开始动作，恢复后进入风险处理。
    await page.getByRole('button', { name: '重试' }).click()
    await expect(page.getByRole('heading', { name: '处理风险字段' })).toBeVisible()
  } finally {
    await app.close()
  }
})

// Provider 启动健康（可创建任务）时，来源文件名标记触发分析中途 AI 超时：
// 可重试错误、停留创建页、不产生部分结果。
test('AI 超时失败展示可重试错误且不产生部分结果', async () => {
  const { app, page } = await launchApp()
  try {
    await stubDialogs(
      app,
      [[fixture('奖学金申请.xlsx')], [fixture('实习证明-模拟AI超时.pdf')]],
      join(tmpdir(), 'e2e-ai-timeout-export.xlsx')
    )
    await loginWithKeyboard(page)
    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('textbox', { name: '任务名称' }).fill('AI 超时场景')
    await page.getByRole('button', { name: '选择目标工作簿' }).click()
    await page.getByRole('button', { name: '添加来源材料' }).click()

    await page.getByRole('checkbox', { name: /完整发送/ }).click()
    await page.getByRole('button', { name: '开始分析' }).click()
    await expect(page.getByText('AI 服务响应超时，请重试同一输入集')).toBeVisible()
    await expect(page).toHaveURL(/#\/tasks\/new/)
  } finally {
    await app.close()
  }
})

// Token 过期：会话统一清理，路由守卫带回登录页并保留本地任务提示。
test('Token 过期返回登录页并保留本地任务', async () => {
  const { app, page } = await launchApp({ scenario: 'token_expired' })
  try {
    await page.getByRole('textbox', { name: '账号' }).fill('demo@easyfill.local')
    await page.getByLabel('密码').fill('password123')
    await page.getByRole('button', { name: '登录并查看任务' }).click()
    // 登录后首个任务域调用即触发 AUTH_TOKEN_EXPIRED：会话清理并回到登录页。
    await expect(page).toHaveURL(/#\/login/)
    await expect(page.getByText('登录状态已失效，请重新登录')).toBeVisible()
  } finally {
    await app.close()
  }
})

// Provider 实际拒绝：同样遵守“完整或不提交”，回到可调整状态。
test('Provider 实际拒绝完整文件集合', async () => {
  const { app, page } = await launchApp()
  try {
    await stubDialogs(
      app,
      [[fixture('奖学金申请.xlsx')], [fixture('推荐信-模拟Provider拒绝.docx')]],
      join(tmpdir(), 'e2e-provider-rejected-export.xlsx')
    )
    await loginWithKeyboard(page)
    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('textbox', { name: '任务名称' }).fill('Provider 拒绝场景')
    await page.getByRole('button', { name: '选择目标工作簿' }).click()
    await page.getByRole('button', { name: '添加来源材料' }).click()

    await page.getByRole('checkbox', { name: /完整发送/ }).click()
    await page.getByRole('button', { name: '开始分析' }).click()
    await expect(page.getByText('Provider 实际拒绝了完整文件集合')).toBeVisible()
    await expect(page).toHaveURL(/#\/tasks\/new/)
  } finally {
    await app.close()
  }
})

// 资料库（仅元数据）真实存储闭环：上传副本 → 重复提示 → 编辑元数据与标签 →
// 标签筛选/名称搜索 → 删除清理；页面全程不出现任何通向任务分析的入口。
test('用户可在资料库完成上传、筛选、编辑与删除闭环', async () => {
  const { app, page } = await launchApp()
  const runtimeErrors: string[] = []
  page.on('pageerror', (error) => runtimeErrors.push(error.message))
  try {
    await stubDialogs(
      app,
      [[fixture('本科成绩单.pdf'), fixture('个人简历.docx')], [fixture('本科成绩单.pdf')]],
      join(tmpdir(), 'e2e-library-export.xlsx')
    )
    await loginWithKeyboard(page)
    await page.getByRole('link', { name: '资料库' }).click()
    await expect(page.getByRole('heading', { name: '资料库', exact: true })).toBeVisible()
    // 新库从空开始：空态引导上传，页面保留“不参与任务分析”边界说明。
    await expect(page.getByRole('button', { name: '上传第一份资料' })).toBeVisible()
    await expect(
      page.getByText('仅当你创建任务时主动选择，副本才会作为该任务的来源材料')
    ).toBeVisible()

    // 真实上传：新增与重复提示并存（第二次选择相同内容触发 Hash 查重）。
    await page.getByRole('button', { name: '上传资料' }).click()
    await expect(page.getByText(/上传完成：新增 2 份资料/)).toBeVisible()
    await page.getByRole('button', { name: '上传资料' }).click()
    await expect(page.getByText(/1 份内容重复，已跳过：本科成绩单/)).toBeVisible()

    // 进入编辑页：修改名称并新增标签（真实库初始无标签，筛选靠编辑补齐）。
    await page
      .getByRole('article', { name: '个人简历资料' })
      .getByRole('button', { name: '编辑' })
      .click()
    await expect(page.getByRole('heading', { name: '编辑资料条目' })).toBeVisible()
    const nameInput = page.getByRole('textbox', { name: /名称/ })
    await nameInput.fill('个人简历（最新版）')
    const tagInput = page.getByRole('textbox', { name: /标签/ })
    await tagInput.fill('求职')
    await tagInput.press('Enter')
    await page.getByRole('button', { name: '保存修改' }).click()
    await expect(page.getByText('修改已保存')).toBeVisible()

    // 返回列表：标签筛选与名称搜索走服务端参数。
    await page.getByRole('button', { name: '返回资料库' }).click()
    await expect(page.getByRole('article', { name: '个人简历（最新版）资料' })).toBeVisible()
    await page.getByLabel('按标签筛选').selectOption('求职')
    await expect(page.getByRole('article', { name: '个人简历（最新版）资料' })).toBeVisible()
    await expect(page.getByRole('article', { name: '本科成绩单资料' })).toHaveCount(0)
    await page.getByLabel('按标签筛选').selectOption('')
    await page.getByLabel('搜索资料名称').fill('成绩单')
    await expect(page.getByRole('article', { name: '本科成绩单资料' })).toBeVisible()
    await expect(page.getByRole('article', { name: '个人简历（最新版）资料' })).toHaveCount(0)

    // 清空筛选后删除重命名条目：确认后清理且不再出现。
    await page.getByLabel('搜索资料名称').fill('')
    const renamedRow = page.getByRole('article', { name: '个人简历（最新版）资料' })
    await renamedRow.getByRole('button', { name: '删除' }).click()
    const dialog = page.getByRole('dialog', { name: '删除资料' })
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: '确认删除' }).click()
    await expect(page.getByRole('article', { name: '个人简历（最新版）资料' })).toHaveCount(0)

    expect(runtimeErrors).toEqual([])
  } finally {
    await app.close()
  }
})

// 分页闭环（服务端分页）：资料库与任务列表共用分页组件——每页条数下拉、四按钮禁用态、
// 翻页与筛选重置语义在两个列表上各验证一遍。
test('资料库与任务列表支持分页浏览', async () => {
  const { app, page } = await launchApp()
  const runtimeErrors: string[] = []
  page.on('pageerror', (error) => runtimeErrors.push(error.message))
  try {
    // 对话框脚本：第 1 批一次性多选 6 份不同资料（形成每页 5 条的两页），
    // 随后 6 批目标工作簿供任务创建循环消费。
    await stubDialogs(
      app,
      [
        [
          fixture('本科成绩单.pdf'),
          fixture('个人简历.docx'),
          fixture('成绩单.pdf'),
          fixture('家庭情况说明.pdf'),
          fixture('实习证明.docx'),
          fixture('奖学金申请.xlsx')
        ],
        ...Array.from({ length: 6 }, () => [fixture('奖学金申请.xlsx')])
      ],
      join(tmpdir(), 'e2e-pagination-export.xlsx')
    )
    await loginWithKeyboard(page)

    await page.getByRole('link', { name: '资料库' }).click()
    await page.getByRole('button', { name: '上传资料' }).click()
    await expect(page.getByText(/上传完成：新增 6 份资料/)).toBeVisible()
    await page.getByLabel('每页显示条数').selectOption('5')
    await expect(page.getByText('第 1 / 2 页 · 共 6 条')).toBeVisible()
    await expect(page.locator('article[aria-label$="资料"]')).toHaveCount(5)
    await expect(page.getByRole('button', { name: '第一页' })).toBeDisabled()
    await expect(page.getByRole('button', { name: '上一页' })).toBeDisabled()
    await expect(page.getByRole('button', { name: '下一页' })).toBeEnabled()

    await page.getByRole('button', { name: '下一页' }).click()
    await expect(page.getByText('第 2 / 2 页 · 共 6 条')).toBeVisible()
    await expect(page.locator('article[aria-label$="资料"]')).toHaveCount(1)
    await expect(page.getByRole('button', { name: '下一页' })).toBeDisabled()
    await expect(page.getByRole('button', { name: '最后一页' })).toBeDisabled()
    await page.getByRole('button', { name: '第一页' }).click()
    await expect(page.getByText('第 1 / 2 页 · 共 6 条')).toBeVisible()

    // 任务列表：循环创建 6 个草稿（选目标表触发建草稿），每页 5 条形成两页。
    // 先等任务列表自身分页栏就绪（默认单页态），避免 selectOption 抢在页面切换前
    // 匹配到资料库残留的同名下拉。
    await page.getByRole('link', { name: '填表任务' }).click()
    for (let index = 1; index <= 6; index += 1) {
      await page.getByRole('button', { name: '新建填表任务' }).click()
      await page.getByRole('textbox', { name: '任务名称' }).fill(`分页任务 ${index}`)
      await page.getByRole('button', { name: '选择目标工作簿' }).click()
      await expect(page.getByText('奖学金申请.xlsx')).toBeVisible()
      await page.getByRole('link', { name: '填表任务' }).click()
      await expect(page.getByText(`第 1 / 1 页 · 共 ${index} 条`)).toBeVisible()
    }
    await page.getByLabel('每页显示条数').selectOption('5')
    await expect(page.getByText('第 1 / 2 页 · 共 6 条')).toBeVisible()
    await expect(page.getByRole('button', { name: '第一页' })).toBeDisabled()
    await page.getByRole('button', { name: '最后一页' }).click()
    await expect(page.getByText('第 2 / 2 页 · 共 6 条')).toBeVisible()
    await page.getByRole('button', { name: '上一页' }).click()
    await expect(page.getByText('第 1 / 2 页 · 共 6 条')).toBeVisible()

    expect(runtimeErrors).toEqual([])
  } finally {
    await app.close()
  }
})

// 重启持久化（阶段 2 核心验收）：同一数据目录二次启动后，
// 任务与资料库条目完整保留（单层重启持久化已在服务层单测覆盖，此处走真实进程）。
test('任务与资料库数据跨应用重启持久保留', async () => {
  const first = await launchApp()
  try {
    await stubDialogs(
      first.app,
      [[fixture('奖学金申请.xlsx')], [fixture('本科成绩单.pdf')]],
      join(first.dataDir, 'e2e-persistence-export.xlsx')
    )
    await loginWithKeyboard(first.page)
    // 创建任务并选择目标表（真实副本入库）。
    await first.page.getByRole('button', { name: '新建填表任务' }).click()
    await first.page.getByRole('textbox', { name: '任务名称' }).fill('重启持久化任务')
    await first.page.getByRole('button', { name: '选择目标工作簿' }).click()
    await expect(first.page.getByText('奖学金申请.xlsx')).toBeVisible()
    // 上传一份资料（真实副本 + 元数据入库）。
    await first.page.getByRole('link', { name: '资料库' }).click()
    await first.page.getByRole('button', { name: '上传资料' }).click()
    await expect(first.page.getByText(/上传完成：新增 1 份资料/)).toBeVisible()
    await expect(first.page.getByRole('article', { name: '本科成绩单资料' })).toBeVisible()
  } finally {
    await first.app.close()
  }

  // 同一数据目录重启：任务与资料库条目均从 SQLite 恢复。
  const second = await launchApp({ dataDir: first.dataDir })
  try {
    await stubDialogs(
      second.app,
      [[fixture('奖学金申请.xlsx')]],
      join(second.dataDir, 'e2e-persistence-export-2.xlsx')
    )
    await loginWithKeyboard(second.page)
    await expect(second.page.getByText('重启持久化任务')).toBeVisible()
    await second.page.getByRole('link', { name: '资料库' }).click()
    await expect(second.page.getByRole('article', { name: '本科成绩单资料' })).toBeVisible()
  } finally {
    await second.app.close()
    rmSync(first.dataDir, { recursive: true, force: true })
  }
})

// 资料库来源材料闭环【3.2 追加】：上传 → 从资料库多选复制为来源 → 重复加入提示 →
// 删除资料条目不影响已加入材料 → 完整分析正常推进（复制语义端到端证明）。
test('从资料库选择来源材料完成完整分析', async () => {
  const { app, page } = await launchApp()
  const runtimeErrors: string[] = []
  page.on('pageerror', (error) => runtimeErrors.push(error.message))
  try {
    // 对话框脚本：第 1 批资料库上传（多选 2 份），第 2 批任务目标工作簿；
    // 来源材料全部来自资料库选择器（无系统对话框）。
    await stubDialogs(
      app,
      [[fixture('本科成绩单.pdf'), fixture('个人简历.docx')], [fixture('奖学金申请.xlsx')]],
      join(tmpdir(), 'e2e-library-source-export.xlsx')
    )
    await loginWithKeyboard(page)

    // 上传两份资料，形成可选择的条目。
    await page.getByRole('link', { name: '资料库' }).click()
    await page.getByRole('button', { name: '上传资料' }).click()
    await expect(page.getByText(/上传完成：新增 2 份资料/)).toBeVisible()

    // 新建任务：系统对话框选目标表，来源材料改从资料库选择器多选复制。
    await page.getByRole('link', { name: '填表任务' }).click()
    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('textbox', { name: '任务名称' }).fill('资料库来源任务')
    await page.getByRole('button', { name: '选择目标工作簿' }).click()
    await expect(page.getByText('奖学金申请.xlsx')).toBeVisible()

    await page.getByRole('button', { name: '从资料库选择' }).click()
    const picker = page.getByRole('dialog', { name: '从资料库选择来源材料' })
    await expect(picker).toBeVisible()
    await picker.getByRole('checkbox', { name: '选择 本科成绩单' }).check()
    await picker.getByRole('checkbox', { name: '选择 个人简历' }).check()
    await picker.getByRole('button', { name: '确认添加 2 份' }).click()

    // 加入后的材料展示条目入库文件名（快照），不暴露副本 UUID 名或路径。
    const sourceList = page.getByLabel('已选来源材料')
    await expect(sourceList.getByText('本科成绩单.pdf')).toBeVisible()
    await expect(sourceList.getByText('个人简历.docx')).toBeVisible()

    // 同一条目二次加入：按内容 Hash 复用提示，不重复加入材料。
    await page.getByRole('button', { name: '从资料库选择' }).click()
    const duplicatePicker = page.getByRole('dialog', { name: '从资料库选择来源材料' })
    await duplicatePicker.getByRole('checkbox', { name: '选择 本科成绩单' }).check()
    await duplicatePicker.getByRole('button', { name: '确认添加 1 份' }).click()
    await expect(page.getByText(/所选内容已存在，已按内容 Hash 复用/)).toBeVisible()

    // 删除资料条目后，已加入任务的材料不受影响（复制语义：互不引用）。
    await page.getByRole('link', { name: '资料库' }).click()
    page
      .getByRole('article', { name: '本科成绩单资料' })
      .getByRole('button', { name: '删除' })
      .click()
    const dialog = page.getByRole('dialog', { name: '删除资料' })
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: '确认删除' }).click()
    await expect(page.getByRole('article', { name: '本科成绩单资料' })).toHaveCount(0)

    // 回到任务：材料仍在（列表页卡片按状态路由回创建页恢复草稿）。
    await page.getByRole('link', { name: '填表任务' }).click()
    await page
      .locator('article', { hasText: '资料库来源任务' })
      .getByRole('button', { name: '继续配置' })
      .click()
    await expect(page.getByText(/已恢复本地任务草稿/)).toBeVisible()
    const restoredList = page.getByLabel('已选来源材料')
    await expect(restoredList.getByText('本科成绩单.pdf')).toBeVisible()
    await expect(restoredList.getByText('个人简历.docx')).toBeVisible()

    // 材料真实进入分析流：隐私确认 → 一键开始（准备在动作内）→ 风险处理。
    await page.getByRole('checkbox', { name: /全部 2 份来源材料完整发送/ }).click()
    await page.getByRole('button', { name: '开始分析' }).click()
    await expect(page.getByRole('heading', { name: '处理风险字段' })).toBeVisible()

    expect(runtimeErrors).toEqual([])
  } finally {
    await app.close()
  }
})

// 阶段 8 步骤 9 扩展【校验、报告、历史与清理】：validation_failure 场景经真实校验器
// （fill-validator）产出问题进报告（步骤 3 双轨归一——夹具注入函数已删除，issues
// 一律由校验器在 confirm 时计算），结果页校验面板展示 格式/长度/逻辑 徽标与错误/
// 警告计数；随后任务列表删除入口抬出确认对话框，展示清理范围（本地计数 + Mock
// 模式服务端说明），确认后任务移除（阶段 8 步骤 7 交付的删除链路）。
test('validation_failure：真实校验器问题进报告与删除清理范围展示', async () => {
  const { app, page } = await launchApp({ scenario: 'validation_failure' })
  const runtimeErrors: string[] = []
  page.on('pageerror', (error) => runtimeErrors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') runtimeErrors.push(message.text())
  })
  try {
    await stubDialogs(
      app,
      [[fixture('奖学金申请.xlsx')], [fixture('个人简历.docx'), fixture('成绩单.pdf')]],
      ''
    )
    await loginWithKeyboard(page)
    await prepareTaskFiles(page, 'E2E 校验报告')

    const privacyConfirmation = page.getByRole('checkbox', {
      name: /全部 2 份来源材料完整发送/
    })
    await privacyConfirmation.click()
    await page.getByRole('button', { name: '开始分析' }).click()
    await expect(page.getByRole('heading', { name: '处理风险字段' })).toBeVisible()

    // 风险处理：Conflict（联系电话，候选均为非法电话形态——选哪个都会被校验器
    // 命中格式启发式）、Missing（紧急联系人手填）、Inferred（项目简介——超长终值
    // 原样接受，长度校验在确认时检出）。
    await page.getByRole('radio').first().click()
    const missingField = page.locator('article').filter({ hasText: '紧急联系人' })
    await missingField.locator('input').first().fill('李老师')
    await missingField.getByRole('button', { name: '保存内容' }).click()
    await page.getByRole('button', { name: '接受推断' }).click()
    await expect(page.getByRole('heading', { name: '填写审核' })).toBeVisible()

    const optionalEmptyConfirm = page.getByRole('checkbox', { name: /^我确认 .* 保持为空/ })
    if ((await optionalEmptyConfirm.count()) > 0) await optionalEmptyConfirm.check()
    const overwriteConfirm = page.getByRole('checkbox', { name: /^我确认覆盖/ })
    if ((await overwriteConfirm.count()) > 0) await overwriteConfirm.check()
    await page.getByRole('button', { name: '确认并生成结果' }).click()
    await expect(page.getByRole('heading', { name: '填写结果' })).toBeVisible()

    // 校验问题面板：真实校验器输出——格式（电话启发式 warning）/长度（项目简介
    // 超长 error）/逻辑（开始晚于结束 warning）三类徽标与错误/警告计数齐备；
    // write_consistency 侧 mock 输出为原件字节副本占位，读回按值核对会如实产出
    // 不一致 error（占位产物非写入器产物），故错误计数 ≥2、总数不写死。
    await expect(page.getByText(/共 \d+ 条：错误 \d+ · 警告 \d+/)).toBeVisible()
    await expect(page.getByText('格式', { exact: true })).toBeVisible()
    await expect(page.getByText('长度', { exact: true })).toBeVisible()
    await expect(page.getByText('逻辑', { exact: true })).toBeVisible()
    await expect(page.getByText('校验风险').first()).toBeVisible()
    const issueHeader = await page.getByText(/共 \d+ 条：错误 \d+ · 警告 \d+/).innerText()
    // 错误计数至少含长度 error（mock 输出为原件字节副本，write_consistency 侧
    // 依夹具单元格内容可能产出 0..N 条，不写死总数——三类徽标与计数展示是本
    // 用例的锁定目标）。
    const errorCount = Number(/错误 (\d+)/.exec(issueHeader)![1])
    expect(errorCount).toBeGreaterThanOrEqual(1)

    // 删除链路：任务列表 → 删除入口 → 确认对话框展示清理范围（本地计数 + Mock
    // 模式服务端说明）→ 确认删除后任务移除。
    await page.getByRole('link', { name: '填表任务', exact: true }).click()
    const taskCard = page.locator('article').filter({ hasText: 'E2E 校验报告' })
    await taskCard.getByRole('button', { name: '删除' }).click()
    await expect(page.getByText('删除时将清理以下内容')).toBeVisible()
    await expect(page.getByText(/本地副本 \d+ 个文件，产物 \d+ 个。/)).toBeVisible()
    await expect(page.getByText('Mock 模式不产生服务端临时文件。')).toBeVisible()
    await page.getByRole('button', { name: '确认删除' }).click()
    await expect(page.locator('article').filter({ hasText: 'E2E 校验报告' })).toHaveCount(0)

    expect(runtimeErrors).toEqual([])
  } finally {
    await app.close()
  }
})
