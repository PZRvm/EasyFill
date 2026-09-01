// 一次性证据采集脚本：以两种窗口尺寸捕获任务创建页的稳定截图，
// 供 Impeccable finish reviewer 审查（计划步骤 11 第 7 条）。
import { _electron as electron } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

// 从 frontend/ 运行；证据输出到仓库根目录 .impeccable/review/（避免 URL 编码空格问题）。
const outDir = join(process.cwd(), '..', '.impeccable', 'review')
mkdirSync(outDir, { recursive: true })

const app = await electron.launch({ args: ['.'] })
const page = await app.firstWindow()
await page.waitForLoadState('domcontentloaded')

// 登录进入任务工作台。
await page.getByRole('button', { name: '登录并查看任务' }).click()
await page.getByRole('button', { name: '新建填表任务' }).click()

// 填好核心工作区状态：目标表 + 来源材料 + 容量检查通过。
await page.getByRole('textbox', { name: '任务名称' }).fill('奖学金申请')
await page.getByRole('button', { name: '选择目标工作簿' }).click()
await page.getByRole('button', { name: '添加来源材料' }).click()
await page.getByRole('button', { name: '准备文件并检查容量' }).click()
await page.getByText('容量可用').waitFor()

for (const [name, width, height] of [
  ['desktop.png', 1440, 900],
  ['min-window.png', 900, 670]
]) {
  await app.evaluate(
    ({ BrowserWindow }, { width, height }) => {
      BrowserWindow.getAllWindows()[0]?.setBounds({ width, height })
    },
    { width, height }
  )
  // 滚动归零再截图：sticky footer 若生效，页面在顶部时主操作也应吸附视口底部。
  await page.evaluate(() => {
    document.querySelector('.app-shell__main')?.scrollTo(0, 0)
  })
  // 等待重排与过渡动画结束，保证截图稳定。
  await page.waitForTimeout(600)
  await page.screenshot({ path: join(outDir, name) })
  console.log(`已捕获 ${name}（${width}×${height}）`)
}

await app.close()
