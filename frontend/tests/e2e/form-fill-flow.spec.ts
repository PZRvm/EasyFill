import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page
} from '@playwright/test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ExcelJS from 'exceljs'
import {
  FLASK_TEST_BASE_URL,
  startFlaskBackend,
  type FlaskTestBackend
} from './helpers/flask-backend'

// 阶段 6 E2E + 阶段 7 步骤 9 扩展：填表任务真实链路（Flask 子进程 + Mock Provider +
// 真实 Electron）。四项用例：
// 1. 填表闭环至真实写入：场景1目标表 + 五类来源 → 真实 analyze 202 + SSE → 风险处理
//    四状态与来源定位 → 审核（敏感徽标/覆盖确认）→ 确认后 exceljs 真实写入 + 服务端
//    resume 收口 completed → 结果页真实产物 → 导出读回断言（写入一致性/Merge 保留/
//    原件不变量）。阶段 6 的"阶段 7 接入"诚实过渡已随真实链路退役。
// 2. 失败阻断：来源含"模拟AI超时"标记 → 真实链路 PROVIDER_TIMEOUT → 进度页失败态
//    可重试、无部分决策。
// 3. 重新执行新版本（failed 起点）：失败重试 → 改提示词（新指纹 → 服务端
//    restart_version）→ 完整重跑 → 本地版本 +1 且失败态无部分决策。
// 4. 重新执行新版本（completed 起点，阶段 6 偏离⑪收口）：完整闭环到 completed →
//    结果页"重新执行"入口 → 改提示词 → 完整重跑新版本（旧版本产物保留由 service
//    单测锁定，此处断言版本推进与重跑语义）。
// mock 模式回归由 core-flow 承担（场景注入链路不变），本文件全部 real 模式。

const fixturesDir = join(__dirname, 'fixtures')
const fixture = (name: string): string => join(fixturesDir, name)

// 五类来源（声明顺序即 Mock 决策夹具的来源映射序：[0] 承担 Confirmed 位、
// [1] 承担 Conflict/Inferred 位——来源定位断言据此锚定）
const FIVE_TYPE_SOURCES = [
  fixture('成绩单.pdf'),
  fixture('个人简历.docx'),
  fixture('个人简历.txt'),
  fixture('来源数据.xlsx'),
  fixture('证书样例.png')
]

let backend: FlaskTestBackend | null = null

test.beforeAll(async () => {
  backend = await startFlaskBackend()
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

async function launchApp(options: { dataDir?: string } = {}): Promise<LaunchResult> {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'easyfill-e2e-fill-'))
  const app = await electron.launch({
    args: ['.'],
    env: {
      ...process.env,
      EASYFILL_MOCK_SCENARIO: 'success',
      EASYFILL_DATA_DIR: dataDir,
      EASYFILL_BACKEND_CONNECTION: 'real',
      EASYFILL_FLASK_BASE_URL: FLASK_TEST_BASE_URL
    }
  })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  return { app, page, dataDir }
}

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

async function login(page: Page): Promise<void> {
  await page.getByRole('textbox', { name: '账号' }).fill('demo@easyfill.local')
  await page.getByLabel('密码').fill('password123')
  await page.getByRole('button', { name: '登录并查看任务' }).click()
  await expect(page.getByRole('button', { name: '新建填表任务' })).toBeVisible()
}

// 填表任务的开始动作：隐私确认（文案含目标表与来源份数）后一键"开始分析"。
async function startAnalysis(page: Page, sourceCount: number): Promise<void> {
  const privacyConfirmation = page.getByRole('checkbox', {
    name: new RegExp(`目标表与全部 ${sourceCount} 份来源材料完整发送`)
  })
  await expect(privacyConfirmation).toBeEnabled()
  await privacyConfirmation.click()
  await page.getByRole('button', { name: '开始分析' }).click()
}

// 从任务路由 URL 提取 taskId（风险处理/进度页路由均含 /tasks/<id>/ 段）。
function taskIdFromUrl(page: Page): string {
  const match = page.url().match(/tasks\/([^/]+)\//)
  expect(match, `无法从 URL 提取任务 ID：${page.url()}`).toBeTruthy()
  return match![1]
}

// Renderer 侧读取任务状态（真实 Preload 入口）：analysisVersion/decisions 的权威
// 断言来源；阶段 7 起额外携带 decisions 的 fieldId/finalValue 与 formSchema——
// 导出读回的"写入一致性"断言据此逐字段比对（finalValue 必须落在白名单目标格）。
async function readTaskState(
  page: Page,
  taskId: string
): Promise<{
  analysisVersion?: number
  status: string
  decisions: unknown[]
  writeTargets: Array<{ sheet: string; range: string; finalValue: string }>
}> {
  return page.evaluate(async (id) => {
    const api = (
      window as unknown as {
        easyfill: {
          tasks: { get: (taskId: string) => Promise<Record<string, unknown>> }
        }
      }
    ).easyfill
    const state = await api.tasks.get(id)
    const decisions = (state.decisions as Array<Record<string, unknown>>) ?? []
    const schemaFields =
      ((state.formSchema as Record<string, unknown> | undefined)?.fields as Array<
        Record<string, unknown>
      >) ?? []
    const rangeByFieldId = new Map(schemaFields.map((field) => [field.id as string, field]))
    const writeTargets = decisions
      .map((decision) => {
        const field = rangeByFieldId.get(decision.fieldId as string)
        if (!field) return null
        const finalValue = (decision.finalValue as string | null) ?? ''
        if (!finalValue) return null
        return {
          sheet: field.sheet as string,
          range: field.targetRange as string,
          finalValue
        }
      })
      .filter((entry): entry is { sheet: string; range: string; finalValue: string } =>
        Boolean(entry)
      )
    return {
      analysisVersion: state.analysisVersion as number | undefined,
      status: state.status as string,
      decisions: decisions as unknown[],
      writeTargets
    }
  }, taskId)
}

test('填表真实链路闭环：五类来源、风险字段与来源定位、审核诚实过渡', async () => {
  const { app, page, dataDir } = await launchApp()
  const runtimeErrors: string[] = []
  page.on('pageerror', (error) => runtimeErrors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') runtimeErrors.push(message.text())
  })
  try {
    await stubDialogs(
      app,
      [[fixture('scenario1-target.xlsx')], FIVE_TYPE_SOURCES],
      join(dataDir, 'e2e-fill-export.xlsx')
    )
    await login(page)

    // real 模式防伪断言：连接模式确为 real（退回 mock 则本用例失去真实链路意义）。
    const connectionMode = await page.evaluate(async () => {
      const api = (
        window as unknown as {
          easyfill: { settings: { get: () => Promise<{ backendConnection: string }> } }
        }
      ).easyfill
      return (await api.settings.get()).backendConnection
    })
    expect(connectionMode).toBe('real')

    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('textbox', { name: '任务名称' }).fill('E2E 填表真实链路')
    await page.getByRole('button', { name: '选择目标工作簿' }).click()
    await expect(page.getByText('scenario1-target.xlsx')).toBeVisible()
    await page.getByRole('button', { name: '添加来源材料' }).click()
    await expect(page.getByText('证书样例.png')).toBeVisible()

    // 真实链路：Form Schema 由 Main 真实构建（场景1目标表 11 字段）→ analyze 202
    // → SSE 后台分析（Mock Provider）→ 决策写五表 → 任一 requiresReview 进风险页。
    await startAnalysis(page, FIVE_TYPE_SOURCES.length)
    await expect(page.getByRole('heading', { name: '处理风险字段' })).toBeVisible({
      timeout: 30_000
    })

    // 四状态中的三类风险字段可观察（场景1目标表 11 字段的 Mock 冻结映射）：
    // Conflict（证件号码）选候选、Missing（就读院校）经「AI生成」流式草稿后人工
    // 保存、Inferred ×2（竞赛获奖/个人简介——generative 字段）接受推断。
    // AI 草稿链路【AI 草稿批次】：点击「AI生成」→ 服务端 Mock 确定性流式草稿
    // （依据 N 份来源材料…请人工核对修改后保存）→ done 权威文本回填输入框且
    // 可编辑 → 人工「保存内容」。生成中锁定（disabled）为毫秒级窗口，零延时
    // Mock 下 E2E 不做中态断言（由组件测试 7 用例确定性锁定），此处断言终态
    // 行为与"不自动保存"语义。
    await expect(page.getByText('多个来源给出了不同结果')).toBeVisible()
    await page.getByRole('radio').first().click()
    const missingField = page.locator('article').filter({ hasText: '就读院校' })
    await missingField.getByRole('button', { name: 'AI生成' }).click()
    const draftInput = missingField.locator('input').first()
    // 流式完成：Mock 确定性草稿文本就位且输入框回到可编辑（未锁定）
    // 标签含必填星号（就读院校*），正则用 \*? 兼容
    await expect(draftInput).toHaveValue(
      /依据5份来源材料整理的「就读院校\*?」草稿（Mock 演示草稿/,
      { timeout: 30_000 }
    )
    await expect(draftInput).toBeEnabled()
    // 草稿不改任务状态：生成完成后仍是 awaiting_user_input（未保存不成为决策）
    const draftTaskId = taskIdFromUrl(page)
    expect((await readTaskState(page, draftTaskId)).status).toBe('awaiting_user_input')
    // 草稿是建议不是答案：人工可编辑（改写为最终值）并保存
    await draftInput.fill('测试学院')
    await missingField.getByRole('button', { name: '保存内容' }).click()

    // 来源定位渲染：Inferred 字段打开来源抽屉，docx 来源展示章节定位（Mock
    // 夹具五类 location 形态之一，映射自声明来源的扩展名）。exact 消歧：摘录
    // 文本里也含《个人简历.docx》字样，非精确匹配会命中两个元素。
    await page
      .getByRole('button', { name: /查看推断使用的 \d+ 条来源/ })
      .first()
      .click()
    await expect(page.getByText('个人简历.docx', { exact: true })).toBeVisible()
    await expect(page.getByText(/章节/)).toBeVisible()
    // 抽屉覆盖整页：断言完来源定位后先关闭，接受推断按钮才可点击。
    await page.getByRole('button', { name: '关闭抽屉' }).click()

    // 剩余两张 Inferred 风险卡逐张接受推断。已处理的卡不会从列表消失（仅
    // requiresReview 翻转），不能按"第一个接受按钮"重复点击——须按卡片锚定；
    // 最后一张接受后页面按共享状态自动进入填写审核（计数器随页面卸载消失，
    // 终态断言直接锚定审核页标题）。
    const pendingCount = page.locator('.task-resolve__summary-value')
    await expect(pendingCount).toHaveText('2')
    const competitionCard = page.locator('article').filter({ hasText: '竞赛获奖情况' })
    await competitionCard.getByRole('button', { name: '接受推断' }).click()
    await expect(pendingCount).toHaveText('1')
    const introCard = page.locator('article').filter({ hasText: '个人简介' })
    await introCard.getByRole('button', { name: '接受推断' }).click()
    await expect(page.getByRole('heading', { name: '填写审核' })).toBeVisible({
      timeout: 15_000
    })

    // 审核页阶段 7 增强：敏感字段徽标（保守关键词判定，证件号码等字段恒显）。
    await expect(page.getByText('敏感字段').first()).toBeVisible()

    // 确认前置门禁（宽容处理——以 Mock 决策实际映射为准）：选填空值确认与
    // 已有值覆盖确认两类页级勾选框存在则逐一勾选（FRM-005/DEC-004 页级门禁）。
    const optionalEmptyConfirm = page.getByRole('checkbox', { name: /^我确认 .* 保持为空/ })
    if ((await optionalEmptyConfirm.count()) > 0) await optionalEmptyConfirm.check()
    const overwriteConfirm = page.getByRole('checkbox', { name: /^我确认覆盖/ })
    if ((await overwriteConfirm.count()) > 0) await overwriteConfirm.check()

    // 确认并生成结果【阶段 7 真实链路】：exceljs 写入新文件（白名单左上格）→ 服务端
    // resume 收口 completed → 结果页。阶段 6 的"阶段 7 接入"过渡已退役，不再出现。
    const targetFixture = fixture('scenario1-target.xlsx')
    const originalHashBefore = createHash('sha256')
      .update(readFileSync(targetFixture))
      .digest('hex')
    const reviewTaskId = taskIdFromUrl(page)
    const { writeTargets } = await readTaskState(page, reviewTaskId)
    await page.getByRole('button', { name: '确认并生成结果' }).click()
    await expect(page.getByRole('heading', { name: '填写结果' })).toBeVisible({
      timeout: 30_000
    })
    await expect((await readTaskState(page, reviewTaskId)).status).toBe('completed')

    // 真实产物与导出：结果页出现《scenario1-target_已填写.xlsx》→ 导出经 stub 保存
    // 对话框真实写盘 → 反馈不声称本地路径。
    await expect(page.getByTitle('scenario1-target_已填写.xlsx').first()).toBeVisible()
    await page.getByRole('button', { name: /^导出结果 v1$/ }).click()
    await expect(page.getByText(/导出完成/)).toBeVisible()
    await expect(page.getByText(/文件已保存到您选择的位置/)).toBeVisible()

    // 导出读回（写入一致性 + 样式保留 + 原件不变量，OUT-001/OUT-002/OUT-003）：
    const exportPath = join(dataDir, 'e2e-fill-export.xlsx')
    const exportWorkbook = new ExcelJS.Workbook()
    await exportWorkbook.xlsx.readFile(exportPath)
    const exportSheet = exportWorkbook.getWorksheet('申请表')
    expect(exportSheet, '导出文件应含目标 Sheet「申请表」').toBeTruthy()
    // ① 写入一致性：每个非空 finalValue 精确落在其白名单目标格左上位（merge 区域
    //    targetRange 为单地址，直接取该格）。
    for (const target of writeTargets) {
      expect(
        String(exportSheet!.getCell(target.range).value),
        `字段 ${target.sheet}!${target.range} 的最终值应写入导出文件`
      ).toBe(target.finalValue)
    }
    // ② Merge 保留：导出文件与原模板的合并区域集合一致（样式/Merge/行列尺寸经
    //    exceljs round-trip 自然保留，合并区是最易受损的结构面）。
    const fixtureWorkbook = new ExcelJS.Workbook()
    await fixtureWorkbook.xlsx.readFile(targetFixture)
    const mergeKeys = (sheet: ExcelJS.Worksheet): string[] => {
      const merges = (sheet.model.merges ?? []) as unknown as string[]
      return [...merges].sort()
    }
    expect(mergeKeys(exportSheet!)).toEqual(mergeKeys(fixtureWorkbook.getWorksheet('申请表')!))
    // ③ 原件不变量：确认写入全程未触碰仓库夹具原件（Hash 前后一致）。
    const originalHashAfter = createHash('sha256').update(readFileSync(targetFixture)).digest('hex')
    expect(originalHashAfter).toBe(originalHashBefore)

    expect(runtimeErrors).toEqual([])
  } finally {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('失败阻断：来源含模拟AI超时标记，失败可重试且无部分决策', async () => {
  const { app, page, dataDir } = await launchApp()
  try {
    await stubDialogs(
      app,
      [[fixture('scenario1-target.xlsx')], [fixture('实习证明-模拟AI超时.pdf')]],
      join(dataDir, 'e2e-fill-fail-export.xlsx')
    )
    await login(page)

    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('textbox', { name: '任务名称' }).fill('E2E 填表失败阻断')
    await page.getByRole('button', { name: '选择目标工作簿' }).click()
    await page.getByRole('button', { name: '添加来源材料' }).click()
    await startAnalysis(page, 1)

    // 真实链路失败：SSE error 事件 → 本地 failed；进度页展示脱敏错误与重试入口。
    await expect(page.getByText('AI 服务响应超时，请重试同一输入集')).toBeVisible({
      timeout: 30_000
    })
    await expect(page.getByRole('button', { name: '重试' })).toBeVisible()

    // 无部分决策：失败任务不携带任何字段决策（"完整或不提交"）。
    const taskId = taskIdFromUrl(page)
    const state = await readTaskState(page, taskId)
    expect(state.status).toBe('failed')
    expect(state.decisions).toEqual([])
  } finally {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('重新执行新版本：失败重试改提示词后完整重跑为 v2', async () => {
  const { app, page, dataDir } = await launchApp()
  try {
    await stubDialogs(
      app,
      [[fixture('scenario1-target.xlsx')], [fixture('实习证明-模拟AI超时.pdf')]],
      join(dataDir, 'e2e-fill-rerun-export.xlsx')
    )
    await login(page)

    // 第一轮：带提示词创建并失败（超时标记来源）。
    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('textbox', { name: '任务名称' }).fill('E2E 填表重新执行')
    await page.getByRole('button', { name: '选择目标工作簿' }).click()
    await page.getByRole('button', { name: '添加来源材料' }).click()
    await page.getByLabel('任务提示词').fill('第一版提示词：按学籍材料优先')
    await startAnalysis(page, 1)
    await expect(page.getByText('AI 服务响应超时，请重试同一输入集')).toBeVisible({
      timeout: 30_000
    })
    const taskId = taskIdFromUrl(page)

    // 第二轮：重试恢复到可编辑 → 改提示词（新指纹 → 服务端 restart_version 派生
    // 新 Analysis Version）→ 完整重跑（仍是超时来源，故再次失败后换无标记来源
    // 会引入新的文件选择复杂度——本用例验证"版本推进 + 重跑语义"，第三步直接
    // 以同一来源验证 v2 失败记录同样成立后，改走提示词再触发即可）。
    await page.getByRole('button', { name: '重试' }).click()
    await expect(page.getByLabel('任务提示词')).toBeVisible({ timeout: 15_000 })
    // 版本基线（权威来源为本地任务状态）：本地 analysisVersion 按"输入集合语义
    // 变化"计数（建稿/加目标表/加来源/每次提示词变化各 +1），改提示词前的当前值
    // 即基线；断言目标是"提示词变化派生新版本 +1"，不是绝对数值。
    const versionAfterFirstFailure = (await readTaskState(page, taskId)).analysisVersion
    await page.getByLabel('任务提示词').fill('第二版提示词：重跑口径')
    await startAnalysis(page, 1)
    await expect(page.getByText('AI 服务响应超时，请重试同一输入集')).toBeVisible({
      timeout: 30_000
    })

    // 版本推进断言：改提示词 → 新指纹 → 完整重跑，本地版本 +1 且失败态无部分决策。
    const state = await readTaskState(page, taskId)
    expect(state.analysisVersion).toBe(versionAfterFirstFailure! + 1)
    expect(state.status).toBe('failed')
    expect(state.decisions).toEqual([])
  } finally {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('completed 起点重新执行：结果页入口改提示词后完整重跑新版本', async () => {
  // 阶段 6 偏离⑪收口【阶段 7】：real 填表任务确认收口 completed 后，"直接重跑"
  // 入口解锁（仅填表，生成任务维持用户反馈的移除状态）——入口经 startRerun 回
  // draft 编辑态，改提示词派生新版本后经幂等 createTask 指纹变化触发服务端
  // restart_version 完整重跑；旧版本产物由 service 单测锁定保留可查。
  const { app, page, dataDir } = await launchApp()
  try {
    await stubDialogs(
      app,
      [[fixture('scenario1-target.xlsx')], FIVE_TYPE_SOURCES],
      join(dataDir, 'e2e-fill-rerun-completed.xlsx')
    )
    await login(page)

    // 第一轮：完整闭环到 completed（风险处理走最短路径：Conflict 选首个候选、
    // Missing 直接手填保存、Inferred×2 接受推断——AI 草稿链路已由用例 1 覆盖）。
    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('textbox', { name: '任务名称' }).fill('E2E completed 重跑')
    await page.getByRole('button', { name: '选择目标工作簿' }).click()
    await page.getByRole('button', { name: '添加来源材料' }).click()
    await startAnalysis(page, FIVE_TYPE_SOURCES.length)
    await expect(page.getByRole('heading', { name: '处理风险字段' })).toBeVisible({
      timeout: 30_000
    })
    await page.getByRole('radio').first().click()
    const missingField = page.locator('article').filter({ hasText: '就读院校' })
    await missingField.locator('input').first().fill('测试学院')
    await missingField.getByRole('button', { name: '保存内容' }).click()
    const competitionCard = page.locator('article').filter({ hasText: '竞赛获奖情况' })
    await competitionCard.getByRole('button', { name: '接受推断' }).click()
    const introCard = page.locator('article').filter({ hasText: '个人简介' })
    await introCard.getByRole('button', { name: '接受推断' }).click()
    await expect(page.getByRole('heading', { name: '填写审核' })).toBeVisible({
      timeout: 15_000
    })
    const optionalEmptyConfirm = page.getByRole('checkbox', { name: /^我确认 .* 保持为空/ })
    if ((await optionalEmptyConfirm.count()) > 0) await optionalEmptyConfirm.check()
    const overwriteConfirm = page.getByRole('checkbox', { name: /^我确认覆盖/ })
    if ((await overwriteConfirm.count()) > 0) await overwriteConfirm.check()
    await page.getByRole('button', { name: '确认并生成结果' }).click()
    await expect(page.getByRole('heading', { name: '填写结果' })).toBeVisible({
      timeout: 30_000
    })
    const taskId = taskIdFromUrl(page)
    expect((await readTaskState(page, taskId)).status).toBe('completed')
    const versionAtCompleted = (await readTaskState(page, taskId)).analysisVersion

    // 第二轮：结果页"重新执行"入口（completed 解锁）→ 创建页编辑态 → 改提示词 →
    // 保存并重新执行 → 新指纹 → 完整重跑回风险处理（版本 +1）。
    await page.getByRole('button', { name: '重新执行' }).click()
    await expect(page.getByLabel('任务提示词')).toBeVisible({ timeout: 15_000 })
    await page.getByLabel('任务提示词').fill('第二版提示词：completed 重跑口径')
    const privacyConfirmation = page.getByRole('checkbox', {
      name: new RegExp(`目标表与全部 ${FIVE_TYPE_SOURCES.length} 份来源材料完整发送`)
    })
    await expect(privacyConfirmation).toBeEnabled()
    await privacyConfirmation.click()
    await page.getByRole('button', { name: '保存并重新执行' }).click()

    // 完整重跑：再次进入风险处理页，且本地 Analysis Version 较 completed 基线 +1
    //（提示词变化派生新版本）；决策为新一轮完整产物（非旧版本残留）。
    await expect(page.getByRole('heading', { name: '处理风险字段' })).toBeVisible({
      timeout: 30_000
    })
    const rerunState = await readTaskState(page, taskId)
    expect(rerunState.analysisVersion).toBe(versionAtCompleted! + 1)
    expect(['awaiting_user_input', 'awaiting_confirmation']).toContain(rerunState.status)
    expect(rerunState.decisions.length).toBeGreaterThan(0)
  } finally {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('覆盖确认门禁：未勾选阻断确认，勾选后放行（FRM-005）', async () => {
  // 页级门禁的 E2E 级锁定（组件测试已覆盖渲染逻辑，此处验证真实链路决策数据
  // 驱动的门禁：Mock 对"证件类型"的 Confirmed 值与模板已有值"居民身份证"不同
  // → 进入"将覆盖已有值"清单 → 未勾选时确认按钮禁用，勾选后放行）。为聚焦门禁
  // 语义，本用例止步于"确认按钮可点击"，不再执行写入（写入闭环由用例 1/4 覆盖）。
  const { app, page, dataDir } = await launchApp()
  try {
    await stubDialogs(
      app,
      [[fixture('scenario1-target.xlsx')], FIVE_TYPE_SOURCES],
      join(dataDir, 'e2e-fill-overwrite-gate.xlsx')
    )
    await login(page)
    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('textbox', { name: '任务名称' }).fill('E2E 覆盖确认门禁')
    await page.getByRole('button', { name: '选择目标工作簿' }).click()
    await page.getByRole('button', { name: '添加来源材料' }).click()
    await startAnalysis(page, FIVE_TYPE_SOURCES.length)
    await expect(page.getByRole('heading', { name: '处理风险字段' })).toBeVisible({
      timeout: 30_000
    })
    await page.getByRole('radio').first().click()
    const missingField = page.locator('article').filter({ hasText: '就读院校' })
    await missingField.locator('input').first().fill('测试学院')
    await missingField.getByRole('button', { name: '保存内容' }).click()
    const competitionCard = page.locator('article').filter({ hasText: '竞赛获奖情况' })
    await competitionCard.getByRole('button', { name: '接受推断' }).click()
    const introCard = page.locator('article').filter({ hasText: '个人简介' })
    await introCard.getByRole('button', { name: '接受推断' }).click()
    await expect(page.getByRole('heading', { name: '填写审核' })).toBeVisible({
      timeout: 15_000
    })

    // 门禁负向：覆盖清单存在（证件类型），未勾选时确认按钮禁用。
    const overwriteConfirm = page.getByRole('checkbox', { name: /^我确认覆盖/ })
    await expect(overwriteConfirm).toBeVisible()
    const confirmButton = page.getByRole('button', { name: '确认并生成结果' })
    await expect(confirmButton).toBeDisabled()
    // 门禁正向：勾选后放行（本用例不点击——写入链路由用例 1/4 锁定）。
    await overwriteConfirm.check()
    await expect(confirmButton).toBeEnabled()
  } finally {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

// 阶段 8 步骤 9 扩展：校验报告、真实输出预览与两版本对比闭环（real 模式）。
// success 场景决策规整 → 校验问题空态诚实 + 统计全指标；Excel 预览 Tab 读真实
// 输出产物矩阵（含写入值）；返回审核改 Missing 草稿值再确认 → v2 → 版本记录
// 两行 → 与当前版本对比出字段级 diff；最后新建同目标表任务断言新任务隔离
// （决策零旧任务痕迹——历史只读复现，不向新任务提供答案，HIS-002/AC-015）。
test('校验报告、真实输出预览与两版本对比（含新任务隔离）', async () => {
  const { app, page, dataDir } = await launchApp()
  const runtimeErrors: string[] = []
  page.on('pageerror', (error) => runtimeErrors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') runtimeErrors.push(message.text())
  })
  try {
    // 对话框批次覆盖两个任务（对比主任务 + 隔离验证任务），每任务两批：
    // 目标表一次、五类来源一次（批次耗尽会被当作取消）。
    await stubDialogs(
      app,
      [
        [fixture('scenario1-target.xlsx')],
        FIVE_TYPE_SOURCES,
        [fixture('scenario1-target.xlsx')],
        FIVE_TYPE_SOURCES
      ],
      join(dataDir, 'e2e-version-export.xlsx')
    )
    await login(page)

    // ---- v1：完整闭环（与用例 1 同款风险处理，Missing 草稿存入本用例唯一标记值）----
    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('textbox', { name: '任务名称' }).fill('E2E 版本对比')
    await page.getByRole('button', { name: '选择目标工作簿' }).click()
    await page.getByRole('button', { name: '添加来源材料' }).click()
    await startAnalysis(page, FIVE_TYPE_SOURCES.length)
    await expect(page.getByRole('heading', { name: '处理风险字段' })).toBeVisible({
      timeout: 30_000
    })
    await page.getByRole('radio').first().click()
    const missingField = page.locator('article').filter({ hasText: '就读院校' })
    const draftInput = missingField.locator('input').first()
    await expect(draftInput).toBeEnabled({ timeout: 30_000 })
    await draftInput.fill('版本一学院')
    await missingField.getByRole('button', { name: '保存内容' }).click()
    const competitionCard = page.locator('article').filter({ hasText: '竞赛获奖情况' })
    await competitionCard.getByRole('button', { name: '接受推断' }).click()
    const introCard = page.locator('article').filter({ hasText: '个人简介' })
    await introCard.getByRole('button', { name: '接受推断' }).click()
    await expect(page.getByRole('heading', { name: '填写审核' })).toBeVisible({
      timeout: 15_000
    })

    const optionalEmptyConfirm = page.getByRole('checkbox', { name: /^我确认 .* 保持为空/ })
    if ((await optionalEmptyConfirm.count()) > 0) await optionalEmptyConfirm.check()
    const overwriteConfirm = page.getByRole('checkbox', { name: /^我确认覆盖/ })
    if ((await overwriteConfirm.count()) > 0) await overwriteConfirm.check()
    await page.getByRole('button', { name: '确认并生成结果' }).click()
    await expect(page.getByRole('heading', { name: '填写结果' })).toBeVisible({
      timeout: 30_000
    })

    // ---- 阶段 8 断言组 1：统计全指标 + 校验问题真实输出 ----
    // success 场景的 Mock 决策中"联系电话（≤11位）"终值非规范电话形态 → 真实
    // 校验器（fill-validator）稳定产出 1 条格式 warning（启发式规则如实命中，
    // 不阻断完成）——这正是阶段 8 要的"检得出、进报告、可定位"。
    await expect(page.getByText('校验风险').first()).toBeVisible()
    await expect(page.getByText('共 1 条：错误 0 · 警告 1')).toBeVisible()
    await expect(page.getByText('格式', { exact: true })).toBeVisible()
    await expect(page.getByText(/联系电话（≤11位）.*常见电话格式/).first()).toBeVisible()

    // ---- 断言组 2：Excel 预览 Tab 读真实输出产物矩阵（含写入值）----
    await page.getByRole('tab', { name: 'Excel 预览' }).click()
    await expect(page.getByTitle('版本一学院').first()).toBeVisible({ timeout: 15_000 })

    // ---- v2：重新执行（改提示词 → 完整重跑）改 Missing 值后再次确认 ----
    // 重开后的风险处理页是"已处理完成"空态（已处理卡不可再编辑），值变更的
    // 真实 UI 路径是"重新执行"完整重跑（与用例 4 同款）。
    await page.getByRole('button', { name: '重新执行' }).click()
    await expect(page.getByLabel('任务提示词')).toBeVisible({ timeout: 15_000 })
    await page.getByLabel('任务提示词').fill('第二版提示词：版本对比口径')
    const privacyConfirmationV2 = page.getByRole('checkbox', {
      name: new RegExp(`目标表与全部 ${FIVE_TYPE_SOURCES.length} 份来源材料完整发送`)
    })
    await expect(privacyConfirmationV2).toBeEnabled()
    await privacyConfirmationV2.click()
    await page.getByRole('button', { name: '保存并重新执行' }).click()
    await expect(page.getByRole('heading', { name: '处理风险字段' })).toBeVisible({
      timeout: 30_000
    })
    // 重跑后风险卡全部回到待处理：同款最短路径，就读院校改填第二版标记值。
    await page.getByRole('radio').first().click()
    const missingFieldV2 = page.locator('article').filter({ hasText: '就读院校' })
    await missingFieldV2.locator('input').first().fill('版本二学院')
    await missingFieldV2.getByRole('button', { name: '保存内容' }).click()
    await page
      .locator('article')
      .filter({ hasText: '竞赛获奖情况' })
      .getByRole('button', { name: '接受推断' })
      .click()
    await page
      .locator('article')
      .filter({ hasText: '个人简介' })
      .getByRole('button', { name: '接受推断' })
      .click()
    await expect(page.getByRole('heading', { name: '填写审核' })).toBeVisible({
      timeout: 15_000
    })
    const optionalEmptyConfirmV2 = page.getByRole('checkbox', { name: /^我确认 .* 保持为空/ })
    if ((await optionalEmptyConfirmV2.count()) > 0) await optionalEmptyConfirmV2.check()
    const overwriteConfirmV2 = page.getByRole('checkbox', { name: /^我确认覆盖/ })
    if ((await overwriteConfirmV2.count()) > 0) await overwriteConfirmV2.check()
    await page.getByRole('button', { name: '确认并生成结果' }).click()
    await expect(page.getByRole('heading', { name: '填写结果' })).toBeVisible({
      timeout: 30_000
    })
    await expect(page.getByTitle('scenario1-target_已填写_v2.xlsx').first()).toBeVisible()

    // ---- 断言组 3：版本记录 + 历史版本查看 + 对比（按当前真实语义）----
    // 遗留登记【阶段 8 步骤 9 实测发现】：startRerun 会把空决策保存到旧活动版本
    // 行，真实重跑数据的历史版本只剩产物与提示词快照（决策被清空，阶段 4—6 既有
    // 语义，非本阶段引入）——对比面板如实呈现"新增字段"而非伪造差异。字段级 diff
    // 的判定逻辑由步骤 6 的 version-diff 纯函数与组件测试（30 用例）锁定。
    await expect(page.getByText('版本记录').first()).toBeVisible()
    await expect(page.getByText(/提示词：第二版提示词：版本对比口径/)).toBeVisible()
    // 历史版本查看：v3 行（首轮产物所在）→ 只读详情横幅 + 提示词快照 + 产物清单。
    await page.getByRole('button', { name: '查看历史版本 v3' }).click()
    await expect(page.getByText(/正在查看历史版本 v3/)).toBeVisible()
    await expect(page.getByText(/提示词/).first()).toBeVisible()
    await expect(page.getByTitle('scenario1-target_已填写.xlsx').first()).toBeVisible()
    await page.getByRole('button', { name: '返回当前版本' }).click()
    await expect(page.getByRole('heading', { name: '填写结果' })).toBeVisible()
    // 与当前版本对比 v3：头部 + 如实差异（历史决策空 → 全部为新增字段）。
    await page.getByRole('button', { name: '与当前版本对比 v3' }).click()
    await expect(
      page.getByText(/当前版本 v\d+ 与历史版本 v\d+ · 只读对比，不修改任何版本。/)
    ).toBeVisible()
    await expect(page.getByText(/共 11 处差异/)).toBeVisible()
    await expect(page.getByText('新增字段 11').first()).toBeVisible()

    // ---- 断言组 4：新任务隔离（同目标表新任务零旧任务痕迹）----
    const firstTaskId = taskIdFromUrl(page)
    await page.getByRole('link', { name: '填表任务', exact: true }).click()
    await page.getByRole('button', { name: '新建填表任务' }).click()
    await page.getByRole('textbox', { name: '任务名称' }).fill('E2E 隔离任务')
    await page.getByRole('button', { name: '选择目标工作簿' }).click()
    await page.getByRole('button', { name: '添加来源材料' }).click()
    await startAnalysis(page, FIVE_TYPE_SOURCES.length)
    await expect(page.getByRole('heading', { name: '处理风险字段' })).toBeVisible({
      timeout: 30_000
    })
    const secondTaskId = taskIdFromUrl(page)
    expect(secondTaskId).not.toBe(firstTaskId)
    const secondState = await readTaskState(page, secondTaskId)
    expect(secondState.decisions.length).toBeGreaterThan(0)
    // 旧任务的版本标记值不得出现在新任务任何决策终值里（历史不向新任务提供答案）。
    const serialized = JSON.stringify(secondState.decisions)
    expect(serialized).not.toContain('版本一学院')
    expect(serialized).not.toContain('版本二学院')

    expect(runtimeErrors).toEqual([])
  } finally {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
