import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page
} from '@playwright/test'

async function launchApp(scenario = 'success'): Promise<{
  app: ElectronApplication
  page: Page
}> {
  const app = await electron.launch({
    args: ['.'],
    env: { ...process.env, EASYFILL_MOCK_SCENARIO: scenario }
  })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  return { app, page }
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

// 直接上下文闭环的公共前置：建立草稿并选好一张目标表与多份来源材料。
async function prepareTaskFiles(page: Page, taskName: string): Promise<void> {
  await page.getByRole('button', { name: '新建填表任务' }).click()
  await page.getByRole('textbox', { name: '任务名称' }).fill(taskName)
  await page.getByRole('button', { name: '选择目标工作簿' }).click()
  await expect(page.getByText('奖学金申请.xlsx')).toBeVisible()
  await page.getByRole('button', { name: '添加来源材料' }).click()
  await expect(page.getByText('个人简历.docx')).toBeVisible()
  await page.getByRole('button', { name: '准备文件并检查容量' }).click()
  await expect(page.getByText('容量可用')).toBeVisible()
}

// 该用例从真实 Electron Preload 入口验证登录、任务文件、容量门禁、直接分析、
// 风险处理、审核、产物版本和 Mock 导出的完整链路。
test('用户可完成直接上下文填表闭环并生成第二版结果', async () => {
  const { app, page } = await launchApp()
  const runtimeErrors: string[] = []
  page.on('pageerror', (error) => runtimeErrors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') runtimeErrors.push(message.text())
  })
  try {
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

    // 隐私确认后才能开始完整分析；Mock 同步返回并按共享状态路由到风险处理。
    const privacyConfirmation = page.getByRole('checkbox', {
      name: /全部 2 份来源材料完整发送/
    })
    await expect(privacyConfirmation).toBeEnabled()
    await privacyConfirmation.click()
    await page.getByRole('button', { name: '开始完整分析' }).click()
    await expect(page.getByRole('heading', { name: '处理风险字段' })).toBeVisible()

    // Conflict 选择候选、Missing 手填、Inferred 接受推断，逐字段保存草稿；
    // 最后一项保存后页面按共享状态自动进入填写审核。
    await page.getByRole('radio').first().click()
    const missingField = page.locator('article').filter({ hasText: '紧急联系人' })
    await missingField.locator('#draft-field-emergency-contact').fill('李老师')
    await missingField.getByRole('button', { name: '保存内容' }).click()
    await page.getByRole('button', { name: '接受推断' }).click()

    await expect(page.getByRole('heading', { name: '填写审核' })).toBeVisible()
    await page.getByRole('button', { name: '确认并生成结果' }).click()
    await expect(page.getByRole('heading', { name: '填写结果' })).toBeVisible()
    await expect(page.getByTitle('奖学金申请_已填写.xlsx')).toBeVisible()

    // 导出按 artifactId 进行并明确这是 Mock 记录，不声称写入真实文件。
    await page.getByRole('button', { name: /Mock 导出结果/ }).click()
    await expect(page.getByText(/Mock 导出已准备/)).toBeVisible()

    // 返回审核再生成一次结果，产物按版本累积。
    await page.getByRole('button', { name: '返回审核并生成新版本' }).click()
    await page.getByRole('button', { name: '确认并生成结果' }).click()
    await expect(page.getByTitle('奖学金申请_已填写_v2.xlsx')).toBeVisible()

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
  const { app, page } = await launchApp('ai_timeout')
  try {
    await loginWithKeyboard(page)
    await expect(page.getByRole('button', { name: '新建填表任务' })).toBeDisabled()
  } finally {
    await app.close()
  }
})

// 容量超限必须整批阻断：不提供继续、摘要或部分提交入口；
// 移除一份来源后重新检查，可确定性恢复到容量可用。
test('容量超限时阻断完整分析并可在移除材料后恢复', async () => {
  const { app, page } = await launchApp('context_exceeded')
  try {
    await loginWithKeyboard(page)
    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('textbox', { name: '任务名称' }).fill('容量超限场景')
    await page.getByRole('button', { name: '选择目标工作簿' }).click()
    await page.getByRole('button', { name: '添加来源材料' }).click()
    await page.getByRole('button', { name: '准备文件并检查容量' }).click()

    await expect(page.getByText('容量已超限')).toBeVisible()
    await expect(page.getByText(/完整文件集合预计超过/)).toBeVisible()
    await expect(page.getByRole('checkbox', { name: /完整发送/ })).toBeDisabled()
    await expect(page.getByRole('button', { name: '开始完整分析' })).toBeDisabled()

    await page
      .getByRole('button', { name: /移除来源材料/ })
      .last()
      .click()
    await expect(page.getByText(/容量结果已失效/)).toBeVisible()
    await page.getByRole('button', { name: '准备文件并检查容量' }).click()
    await expect(page.getByText('容量可用')).toBeVisible()
  } finally {
    await app.close()
  }
})

// 单个来源读取失败时整批准备失败且不进入容量检查；
// 失败是一次性的，就地重试可恢复。
test('来源文件读取失败时可就地恢复', async () => {
  const { app, page } = await launchApp('file_read_failed')
  try {
    await loginWithKeyboard(page)
    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('textbox', { name: '任务名称' }).fill('文件读取失败场景')
    await page.getByRole('button', { name: '选择目标工作簿' }).click()
    await page.getByRole('button', { name: '添加来源材料' }).click()
    await page.getByRole('button', { name: '准备文件并检查容量' }).click()

    await expect(page.getByText('无法读取来源文件')).toBeVisible()
    await expect(page.getByRole('checkbox', { name: /完整发送/ })).toBeDisabled()

    // 失败是一次性的：按钮切换为“重新准备并检查容量”，就地重试可恢复。
    await page.getByRole('button', { name: /准备.*检查容量/ }).click()
    await expect(page.getByText('容量可用')).toBeVisible()
  } finally {
    await app.close()
  }
})

// AI 超时错误可重试且不产生部分结果：页面停留在创建页并展示统一错误。
test('AI 超时失败展示可重试错误且不产生部分结果', async () => {
  const { app, page } = await launchApp()
  try {
    await loginWithKeyboard(page)
    // 夹具任务已处于失败态；恢复草稿后需先重新准备并检查容量。
    await page.evaluate(() => {
      window.location.hash = '#/tasks/new?taskId=task-ai-timeout'
    })
    await expect(page.getByText(/已恢复本地任务草稿/)).toBeVisible()
    await page.getByRole('button', { name: '准备文件并检查容量' }).click()
    await expect(page.getByText('容量可用')).toBeVisible()

    await page.getByRole('checkbox', { name: /完整发送/ }).click()
    await page.getByRole('button', { name: '开始完整分析' }).click()
    await expect(page.getByText('AI 服务响应超时，请重试同一输入集')).toBeVisible()
    await expect(page).toHaveURL(/#\/tasks\/new/)
  } finally {
    await app.close()
  }
})

// Token 过期：会话统一清理，路由守卫带回登录页并保留本地任务提示。
test('Token 过期返回登录页并保留本地任务', async () => {
  const { app, page } = await launchApp()
  try {
    await loginWithKeyboard(page)
    await page.evaluate(() => {
      window.location.hash = '#/tasks/new?taskId=task-auth-expired'
    })
    await expect(page.getByText(/已恢复本地任务草稿/)).toBeVisible()

    await page.getByRole('checkbox', { name: /完整发送/ }).click()
    await page.getByRole('button', { name: '开始完整分析' }).click()
    await expect(page).toHaveURL(/#\/login/)
    await expect(page.getByText('登录状态已失效，请重新登录')).toBeVisible()
  } finally {
    await app.close()
  }
})

// Provider 实际容量拒绝：同样遵守“完整或不提交”，回到可调整状态。
test('Provider 实际拒绝完整文件集合', async () => {
  const { app, page } = await launchApp()
  try {
    await loginWithKeyboard(page)
    await page.evaluate(() => {
      window.location.hash = '#/tasks/new?taskId=task-provider-rejected'
    })
    await expect(page.getByText(/已恢复本地任务草稿/)).toBeVisible()

    await page.getByRole('checkbox', { name: /完整发送/ }).click()
    await page.getByRole('button', { name: '开始完整分析' }).click()
    await expect(page.getByText('Provider 实际拒绝了完整文件集合')).toBeVisible()
    await expect(page).toHaveURL(/#\/tasks\/new/)
  } finally {
    await app.close()
  }
})
