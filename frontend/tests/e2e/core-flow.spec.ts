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

// 该用例从真实 Electron Preload 入口验证登录、审核、版本产物、回写和剪贴板链路。
test('用户可完成可信填表闭环并生成第二版结果', async () => {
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

    // 登录使用键盘完成，验证输入焦点顺序和 Enter 提交。
    await page.getByRole('textbox', { name: '账号' }).focus()
    await page.keyboard.press('Tab')
    await expect(page.getByLabel('密码')).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(page.getByRole('button', { name: '登录并进入资料库' })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('heading', { name: '资料库' })).toBeVisible()

    // 最小窗口下关键入口仍须可达，只有 main 内容区承担滚动。
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setBounds({ width: 900, height: 670 })
    })
    await expect(page.getByRole('button', { name: '导入资料' })).toBeVisible()

    await page.getByRole('link', { name: '填表任务' }).click()
    await page.getByRole('button', { name: '继续处理' }).first().click()
    await page.getByRole('radio').first().click()
    const missingField = page.locator('article').filter({ hasText: '紧急联系人' })
    await missingField.locator('#draft-field-emergency-contact').fill('李老师')
    await missingField.getByRole('button', { name: '保存内容' }).click()
    await page.getByRole('button', { name: '接受推断' }).click()
    await page.getByRole('button', { name: '进入填写审核' }).click()

    await expect(page.getByRole('heading', { name: '填写审核' })).toBeVisible()
    await page.getByRole('button', { name: '确认并生成结果' }).click()
    await expect(page.getByRole('heading', { name: '填写结果' })).toBeVisible()
    await expect(page.getByText('v1 · 奖学金申请_已填写.xlsx')).toBeVisible()

    await page.getByRole('button', { name: /确认回写/ }).click()
    await expect(page.getByRole('status').filter({ hasText: '已回写 2 项确认信息' })).toBeVisible()
    await page.getByRole('tab', { name: 'Excel 预览' }).click()
    await expect(page.getByRole('columnheader', { name: 'Sheet / 单元格' })).toBeVisible()

    await page.getByRole('button', { name: '返回审核并生成新版本' }).click()
    await page.getByRole('button', { name: '确认并生成结果' }).click()
    await expect(page.getByText('v2 · 奖学金申请_已填写_v2.xlsx')).toBeVisible()

    await page.getByRole('link', { name: '系统设置' }).click()
    await page.getByRole('button', { name: '复制本地存储位置' }).click()
    await expect(page.getByText('已复制')).toBeVisible()
    await expect(page.getByText('索引就绪')).toBeVisible()
    expect(runtimeErrors).toEqual([])
  } finally {
    await app.close()
  }
})

// 远程服务降级时，本地资料仍可访问，但所有创建任务入口必须保持禁用。
test('AI 服务离线时禁止创建任务', async () => {
  const { app, page } = await launchApp('ai_timeout')
  try {
    await page.getByRole('button', { name: '登录并进入资料库' }).click()
    await expect(page.getByRole('heading', { name: '资料库' })).toBeVisible()
    await expect(page.getByRole('button', { name: '新建填表任务' })).toBeDisabled()
  } finally {
    await app.close()
  }
})
