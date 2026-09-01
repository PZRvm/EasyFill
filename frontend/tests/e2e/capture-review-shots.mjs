// 证据采集脚本：按 target/mode 参数捕获指定页面的双尺寸截图，
// 供 Impeccable finish reviewer 审查。用法：
//   node tests/e2e/capture-review-shots.mjs [target] [mode]
//   target: tasks（默认，任务创建页）| tasklist | library | library-paged
//   mode:   top（默认，滚动归零）| bottom（滚动到底，采集列表尾部分页栏）
import { _electron as electron } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

// 从 frontend/ 运行；证据输出到仓库根目录 .impeccable/review/（避免 URL 编码空格问题）。
const outDir = join(process.cwd(), '..', '.impeccable', 'review')
mkdirSync(outDir, { recursive: true })

const app = await electron.launch({ args: ['.'] })
const page = await app.firstWindow()
await page.waitForLoadState('domcontentloaded')

const target = process.argv[2] ?? 'tasks'
const mode = process.argv[3] ?? 'top'
await page.getByRole('button', { name: '登录并查看任务' }).click()

if (target === 'library' || target === 'library-paged') {
  await page.getByRole('link', { name: '资料库' }).click()
  await page.getByRole('heading', { name: '资料库' }).waitFor()
  if (target === 'library-paged') {
    // 两页态证据：上传扩到 6 条后每页 5 条并翻到第 2 页，分页按钮呈启用/禁用混合。
    await page.getByRole('button', { name: '上传资料' }).click()
    await page.getByText(/演示上传完成/).waitFor()
    await page.getByLabel('每页显示条数').selectOption('5')
    await page.getByText('第 1 / 2 页 · 共 6 条').waitFor()
    await page.getByRole('button', { name: '下一页' }).click()
    await page.getByText('第 2 / 2 页 · 共 6 条').waitFor()
  }
} else if (target === 'tasklist') {
  await page.getByRole('link', { name: '填表任务' }).click()
  await page.getByRole('heading', { name: '填表任务' }).waitFor()
} else {
  await page.getByRole('button', { name: '新建填表任务' }).click()

  // 填好核心工作区状态：目标表 + 来源材料 + 容量检查通过。
  await page.getByRole('textbox', { name: '任务名称' }).fill('奖学金申请')
  await page.getByRole('button', { name: '选择目标工作簿' }).click()
  await page.getByRole('button', { name: '添加来源材料' }).click()
  await page.getByRole('button', { name: '准备文件并检查容量' }).click()
  await page.getByText('容量可用').waitFor()
}

const prefix =
  target === 'library-paged'
    ? 'library-paged-'
    : target === 'library'
      ? 'library-'
      : target === 'tasklist'
        ? 'tasklist-'
        : ''
for (const [name, width, height] of [
  [`${prefix}desktop.png`, 1440, 900],
  [`${prefix}min-window.png`, 900, 670]
]) {
  await app.evaluate(
    ({ BrowserWindow }, { width, height }) => {
      BrowserWindow.getAllWindows()[0]?.setBounds({ width, height })
    },
    { width, height }
  )
  // 窗口尺寸变化后先等重排完成，滚动量才准确。
  await page.waitForTimeout(300)
  // top 模式滚动归零（sticky 语义证据）；bottom 模式直接对真实滚动容器
  // .app-shell__main 设 scrollTop（html/body 不滚动，window.scrollTo 无效）。
  await page.locator('.app-shell__main').evaluate((el, m) => {
    el.scrollTop = m === 'bottom' ? el.scrollHeight : 0
  }, mode)
  // 滚动后再等一帧，让粘性元素与滚动条状态稳定。
  await page.waitForTimeout(200)
  // 清除点击/输入残留的全文档选区高亮，保证色值证据干净。
  await page.evaluate(() => window.getSelection()?.removeAllRanges())
  // 移走鼠标，避免导航/卡片残留 hover 态污染静止画面。
  await page.mouse.move(8, 400)
  // 等待过渡动画结束，保证截图稳定。
  await page.waitForTimeout(400)
  await page.screenshot({ path: join(outDir, name) })
  console.log(`已捕获 ${name}（${width}×${height}，${mode}）`)
}

await app.close()
