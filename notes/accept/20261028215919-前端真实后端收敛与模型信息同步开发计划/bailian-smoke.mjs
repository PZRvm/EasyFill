// 百炼真模型冒烟（计划步骤 8.2）：连接真实 Flask（127.0.0.1:5000，实际百炼
// qwen3.8-flash），完成一次最小生成任务与一次填表→人工确认→Excel 导出；
// 仅使用 frontend/tests/e2e/fixtures 下的合成材料。断言：
//   1) 状态接口 providerId=bailian / modelId=qwen3.8-flash / healthy / valid；
//   2) 两个任务执行后的 providerBinding 均为 bailian/qwen3.8-flash；
//   3) 生成 Markdown 产物可读回且非空；填表导出 Excel 可用 exceljs 读回，
//      每个人工终值能匹配到工作簿中的单元格文本；
//   4) 截图落盘同目录 screenshots/（启动/设置/进度/结果/风险/审核等）。
// 运行：node <本脚本>（在 frontend 目录外任意位置皆可，路径已内置）。
import { createRequire } from 'node:module'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'

const FRONTEND = '/Users/pangzerui/SSPU/ai lab/EasyFill-Rebuild/frontend'
const ACCEPT_DIR = '/Users/pangzerui/SSPU/ai lab/EasyFill-Rebuild/notes/accept/20261028215919-前端真实后端收敛与模型信息同步开发计划'
const SHOT_DIR = join(ACCEPT_DIR, 'screenshots')
const REAL_BACKEND = 'http://127.0.0.1:5000'
const FIXTURES = join(FRONTEND, 'tests/e2e/fixtures')

const require = createRequire(join(FRONTEND, 'package.json'))
const { _electron: electron } = require('@playwright/test')

const log = (msg) => console.log(`[smoke] ${msg}`)
const fail = (msg) => {
  console.error(`[smoke][FAIL] ${msg}`)
  process.exitCode = 1
  throw new Error(msg)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(label, predicate, timeoutMs, intervalMs = 2000) {
  const start = Date.now()
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() - start > timeoutMs) fail(`${label} 超时（${timeoutMs}ms）`)
    await sleep(intervalMs)
  }
}

async function shot(page, name) {
  await page.screenshot({ path: join(SHOT_DIR, name), fullPage: true })
  log(`截图 ${name}`)
}

async function main() {
  mkdirSync(SHOT_DIR, { recursive: true })

  // ---- 1. 事实链核对：真实状态接口 ----
  const statusRes = await fetch(`${REAL_BACKEND}/api/provider/status`)
  const statusBody = await statusRes.json()
  const p = statusBody.data ?? statusBody
  log(
    `状态接口：providerId=${p.providerId} modelId=${p.modelId} health=${p.health} auth=${p.authStatus}`
  )
  if (p.providerId !== 'bailian' || p.modelId !== 'qwen3.8-flash') {
    fail(`状态接口不是 bailian/qwen3.8-flash：${p.providerId}/${p.modelId}`)
  }
  if (p.health !== 'healthy' || p.authStatus !== 'valid') {
    fail(`Provider 健康/认证异常：${p.health}/${p.authStatus}`)
  }

  // ---- 2. 启动真实客户端（隔离本地数据目录） ----
  const dataDir = mkdtempSync(join(tmpdir(), 'easyfill-bailian-smoke-'))
  const app = await electron.launch({
    args: ['.'],
    env: { ...process.env, EASYFILL_FLASK_BASE_URL: REAL_BACKEND, EASYFILL_DATA_DIR: dataDir }
  })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await sleep(1500)
  await shot(page, '01-startup-or-login.png')

  // 对话框桩：按调用次序返回目标表 / 来源材料批次；保存对话框固定写临时目录。
  const exportXlsx = join(dataDir, 'smoke-export.xlsx')
  let dialogIndex = 0
  const stubDialogs = (batches) => {
    dialogIndex = 0
    return app.evaluate(({ dialog }, plan) => {
      let i = 0
      dialog.showOpenDialog = async () => {
        const batch = plan.batches[i] ?? []
        i += 1
        return { canceled: batch.length === 0, filePaths: batch }
      }
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: plan.savePath })
    }, { batches, savePath: exportXlsx })
  }

  try {
    // ---- 3. 注册全新账号（不动既有账号数据） ----
    const account = `smoke${Date.now()}@easyfill.local`
    await page.evaluate(async (input) => {
      await window.easyfill.auth.register(input)
    }, {
      account,
      displayName: '百炼冒烟',
      password: 'SmokeTest#2026',
      confirmPassword: 'SmokeTest#2026',
      acceptedTerms: true
    })
    log(`注册成功：${account}`)

    // 注册经 preload 直达 Main，React SessionProvider 尚不知情；重载页面让
    // 启动流从 Main 恢复会话，否则设置路由会被守卫重定向回登录页。
    await page.reload()
    await page.waitForLoadState('domcontentloaded')
    await sleep(2000)

    // ---- 4. 设置页截图 + 界面模型事实断言 ----
    await page.evaluate(() => {
      location.hash = '#/settings'
    })
    await page.getByText('qwen3.8-flash').first().waitFor({ timeout: 30_000 })
    await sleep(600)
    await shot(page, '02-settings-real-bailian.png')
    log('设置页已显示服务端返回的 qwen3.8-flash')

    // ---- 5. 生成任务（真实百炼） ----
    await stubDialogs([[join(FIXTURES, '实习证明.docx'), join(FIXTURES, '成绩单.pdf')]])
    const gen = await page.evaluate(async (input) => {
      return await window.easyfill.tasks.createDraft(input)
    }, {
      name: '百炼冒烟-生成',
      taskType: 'generate',
      prompt: '请依据实习证明与成绩单，用100字以内总结该同学的实习表现。'
    })
    const genId = gen.taskId
    log(`生成草稿：${genId}`)
    await page.evaluate(async (id) => {
      await window.easyfill.tasks.addSourceFiles(id)
      await window.easyfill.tasks.prepareFiles(id)
    }, genId)
    await page.evaluate((id) => {
      location.hash = `#/tasks/${id}/progress`
    }, genId)
    await page.evaluate(async (id) => {
      await window.easyfill.tasks.confirm(id)
    }, genId)
    log('已受理生成请求，等待真实模型 SSE 完成…')
    await shot(page, '03-generation-progress.png')
    const genFinal = await waitFor('生成任务完成', async () => {
      const t = await page.evaluate(async (id) => await window.easyfill.tasks.get(id), genId)
      if (t.status === 'completed' || t.status === 'failed' || t.status === 'cancelled') return t
      return null
    }, 300_000)
    if (genFinal.status !== 'completed') {
      fail(`生成任务未完成：${genFinal.status} ${JSON.stringify(genFinal.error ?? {})}`)
    }
    const gb = genFinal.providerBinding
    log(`生成完成，绑定：${gb.providerId}/${gb.modelId}`)
    if (gb.providerId !== 'bailian' || gb.modelId !== 'qwen3.8-flash') {
      fail(`生成任务绑定不是百炼目标模型：${JSON.stringify(gb)}`)
    }
    const mdArtifact = (genFinal.artifacts ?? []).find((a) => a.artifactType === 'markdown')
    if (!mdArtifact) fail('生成任务缺少 markdown 产物')
    const md = await page.evaluate(
      async ({ id, artifactId }) =>
        await window.easyfill.tasks.readArtifactContent(id, artifactId),
      { id: genId, artifactId: mdArtifact.artifactId }
    )
    if (!md.text.trim()) fail('Markdown 产物为空')
    log(`Markdown 读回（前160字）：${md.text.slice(0, 160).replace(/\n/g, ' ')}`)
    await page.evaluate((id) => {
      location.hash = `#/tasks/${id}/result`
    }, genId)
    await sleep(1200)
    await shot(page, '04-generation-result.png')

    // ---- 6. 填表任务（真实百炼分析 → 风险处理 → 确认 → 导出） ----
    await stubDialogs([
      [join(FIXTURES, '奖学金申请.xlsx')],
      [join(FIXTURES, '个人简历.docx'), join(FIXTURES, '成绩单.pdf')]
    ])
    let fill
    {
      // IPC 错误对象经 Playwright 序列化会丢失字段：在浏览器内捕获并带回码与消息。
      const result = await page.evaluate(async () => {
        try {
          const task = await window.easyfill.tasks.createDraft({
            name: '百炼冒烟-填表',
            taskType: 'form_fill'
          })
          return { ok: true, task }
        } catch (error) {
          return {
            ok: false,
            code: String(error?.code ?? ''),
            message: String(error?.message ?? error)
          }
        }
      })
      if (!result.ok) fail(`填表草稿创建失败：[${result.code}] ${result.message}`)
      fill = result.task
    }
    const fillId = fill.taskId
    log(`填表草稿：${fillId}`)
    await page.evaluate(async (id) => {
      await window.easyfill.tasks.setTargetFile(id)
      await window.easyfill.tasks.addSourceFiles(id)
      await window.easyfill.tasks.prepareFiles(id)
      await window.easyfill.tasks.analyze(id)
    }, fillId)
    log('已触发真实分析，等待 Form Schema 与推断…')
    // 百炼上游存在偶发超时（process.md 已知偶发，重试即过）：与真实用户一致走 retry。
    let analysisRetries = 0
    const analyzed = await waitFor('填表分析完成', async () => {
      const t = await page.evaluate(async (id) => await window.easyfill.tasks.get(id), fillId)
      if (t.status === 'failed') {
        if (t.error?.retryable && analysisRetries < 2) {
          analysisRetries += 1
          log(`分析失败可重试（${t.error.code}），第 ${analysisRetries} 次重试…`)
          await page.evaluate(async (id) => {
            await window.easyfill.tasks.retry(id)
          }, fillId)
          return null
        }
        return t
      }
      if (['awaiting_user_input', 'awaiting_confirmation'].includes(t.status)) return t
      return null
    }, 300_000)
    if (analyzed.status === 'failed') {
      fail(`填表分析失败：${JSON.stringify(analyzed.error ?? {})}`)
    }
    const fb0 = analyzed.providerBinding
    log(`分析完成，绑定：${fb0.providerId}/${fb0.modelId}，风险字段 ${
      (analyzed.decisions ?? []).filter((d) => d.requiresReview).length
    } 个`)
    if (fb0.providerId !== 'bailian' || fb0.modelId !== 'qwen3.8-flash') {
      fail(`填表分析绑定不是百炼目标模型：${JSON.stringify(fb0)}`)
    }

    // 风险字段通用处理：冲突选首候选、缺失填占位值、推断接受（逐项镜像真实 UI 行为）。
    await page.evaluate((id) => {
      location.hash = `#/tasks/${id}/resolve`
    }, fillId)
    await sleep(1000)
    await shot(page, '05-fill-resolve.png')
    let resolveState = analyzed
    for (const field of (analyzed.decisions ?? []).filter((d) => d.requiresReview)) {
      const decision = (field.alternatives ?? []).length
        ? { fieldId: field.fieldId, action: 'select_candidate', candidateIndex: 0 }
        : field.status === 'Missing'
          ? { fieldId: field.fieldId, action: 'manual_input', value: '冒烟补充值' }
          : { fieldId: field.fieldId, action: 'accept' }
      resolveState = await page.evaluate(
        async ({ id, decision }) =>
          await window.easyfill.tasks.submitReview(id, { decisions: [decision] }),
        { id: fillId, decision }
      )
      log(`已决策 ${field.fieldId}（${decision.action}）`)
    }
    if (resolveState.status === 'awaiting_user_input') {
      fail(`风险处理后仍停在 awaiting_user_input：${
        JSON.stringify(resolveState.decisions?.filter((d) => d.requiresReview) ?? [])
      }`)
    }
    await page.evaluate((id) => {
      location.hash = `#/tasks/${id}/review`
    }, fillId)
    await sleep(1000)
    await shot(page, '06-fill-review.png')

    const confirmed = await page.evaluate(async (id) => {
      return await window.easyfill.tasks.confirm(id)
    }, fillId)
    log(`已确认生成结果，状态 ${confirmed.status}`)
    const fillFinal = await waitFor('填表任务完成', async () => {
      const t = await page.evaluate(async (id) => await window.easyfill.tasks.get(id), fillId)
      if (['completed', 'failed', 'cancelled'].includes(t.status)) return t
      return null
    }, 300_000)
    if (fillFinal.status !== 'completed') {
      fail(`填表任务未完成：${fillFinal.status} ${JSON.stringify(fillFinal.error ?? {})}`)
    }
    const fb = fillFinal.providerBinding
    log(`填表完成，绑定：${fb.providerId}/${fb.modelId}`)
    if (fb.providerId !== 'bailian' || fb.modelId !== 'qwen3.8-flash') {
      fail(`填表任务绑定不是百炼目标模型：${JSON.stringify(fb)}`)
    }
    await page.evaluate((id) => {
      location.hash = `#/tasks/${id}/result`
    }, fillId)
    await sleep(1200)
    await shot(page, '07-fill-result.png')

    // ---- 7. 导出 Excel 并读回 ----
    const outArtifact = (fillFinal.artifacts ?? []).find((a) => a.artifactType === 'output_excel')
    if (!outArtifact) fail('填表任务缺少 output_excel 产物')
    await page.evaluate(
      async ({ id, artifactId }) =>
        await window.easyfill.tasks.export(id, artifactId),
      { id: fillId, artifactId: outArtifact.artifactId }
    )
    log(`导出完成：${exportXlsx}`)

    const ExcelJS = require('exceljs')
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.readFile(exportXlsx)
    // 值规范化：date 字段写入后是原生日期单元格（exceljs 读回 Date），富文本对象
    // 拼接 text；与决策 finalValue（字符串）统一到可比对文本。
    const cellTextOf = (value) => {
      if (value instanceof Date) return value.toISOString().slice(0, 10)
      if (value && typeof value === 'object' && Array.isArray(value.richText)) {
        return value.richText.map((part) => part.text).join('')
      }
      return String(value ?? '')
    }
    const cellTexts = []
    for (const sheet of workbook.worksheets) {
      sheet.eachRow({ includeEmpty: false }, (row) => {
        row.eachCell({ includeEmpty: false }, (cell) => {
          const text = cellTextOf(cell.value)
          if (text) cellTexts.push(text)
        })
      })
    }
    const finalValues = (fillFinal.decisions ?? [])
      .map((d) => d.finalValue)
      .filter((v) => typeof v === 'string' && v.trim().length > 0)
    log(`工作簿非空单元格 ${cellTexts.length} 个，人工终值 ${finalValues.length} 个`)
    const workbookAll = cellTexts.join('\n')
    for (const value of finalValues) {
      if (!workbookAll.includes(value)) {
        fail(`终值未在导出工作簿中找到：「${value}」`)
      }
    }
    log('全部人工终值均可在导出 Excel 中读回')

    // ---- 8. 任务列表截图 ----
    await page.evaluate(() => {
      location.hash = '#/tasks'
    })
    await sleep(1000)
    await shot(page, '08-task-list.png')

    log('冒烟全部通过 ✅')
  } finally {
    await app.close()
  }
}

main().catch((error) => {
  console.error('[smoke][ABORT]', error)
  process.exit(1)
})
