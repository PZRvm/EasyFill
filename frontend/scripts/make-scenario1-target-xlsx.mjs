// 场景1目标表夹具生成脚本【阶段 6 步骤 2】
//
// 用途：用 exceljs 生成《个人信息与竞赛成果汇总表》合成目标表，入库到
// `frontend/src/main/services/form-schema/fixtures/scenario1-target.xlsx`，
// 作为 Form Schema 构建的黄金夹具（步骤 3 识别形态全覆盖断言）、真实百炼
// 填表冒烟与手工验收的统一目标表。
//
// 隐私红线：本表为合成夹具——空表 + 占位已有值（仅"证件类型"预填"居民身份证"），
// 不含任何真实个人答案，可安全入库；真实材料只在 gitignore 的 testdata/。
//
// 结构设计（识别形态全集，坐标与阶段 6 计划步骤 2 裁决一致）：
//   - Sheet 名「申请表」；
//   - 标题合并区 B1:F1《个人信息与竞赛成果汇总表》（合并标题区 → 不可识别区域候选）；
//   - 字段布局 = 标签列 B + 待填位列 C（共 11 个字段，全部可由选用来源推导）；
//   - 必填字段标签尾部带 `*`（姓名*/证件号码*/就读院校*/专业*/学历层次*）；
//   - 长度提示写入标签：证件号码*（18位）、联系电话（≤11位）、个人简介（≤300字）；
//   - 已有值单元格：C6 预填"居民身份证"（FRM-005 已有值路径），其余待填位留空；
//   - generative 长文本合并区：竞赛获奖情况 C11:E14、个人简介 C16:E19。
//
// 幂等与确定性：docProps 时间戳固定；zip 条目时间戳受 exceljs 内部 JSZip 默认值
// 影响无法从外部钉死，故采用"字段断言等价"口径——已存在产物通过同一套读回断言
// 即跳过写入（磁盘字节保持不变）；仅当断言失败（形态变化）才覆盖重写。
//
// 用法：node frontend/scripts/make-scenario1-target-xlsx.mjs

/* eslint-disable @typescript-eslint/explicit-function-return-type --
   纯 Node ESM 脚本（.mjs）无法书写 TS 返回类型注解；上游 TS 规则集对 *.mjs 的
   豁免 glob（非递归）覆盖不到 scripts/ 子目录，这里按同等意图做文件级豁免 */
import ExcelJS from 'exceljs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 仓库根目录（本脚本位于 frontend/scripts/ 下，避免依赖调用方 cwd）
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
// 产物路径：Form Schema 黄金夹具（入库，合成表单）
const outputPath = join(
  repoRoot,
  'frontend/src/main/services/form-schema/fixtures/scenario1-target.xlsx'
)

const SHEET_NAME = '申请表'
const TITLE = '个人信息与竞赛成果汇总表'
// 已有值占位（合成口径：仅证件类型预填，不含真实个人答案）
const EXISTING_ID_TYPE = '居民身份证'
// docProps 固定时间戳：避免 created/modified 随执行时间变化（zip 条目时间戳见文首说明）
const FIXED_TIMESTAMP = new Date('2026-01-01T00:00:00Z')

// 字段清单（冻结）：row 为标签/待填位所在行；label 已含必填星标与长度提示文案；
// longTextFill 标记 generative 长文本字段（待填位为 C:E 多行合并区）。
// 字段事实与演练位说明见 testdata/scenario1/MANIFEST.md 第 ④⑥ 节。
const FIELDS = [
  { row: 3, label: '姓名*', fillRow: 3 },
  { row: 4, label: '证件号码*（18位）', fillRow: 4 },
  { row: 5, label: '就读院校*', fillRow: 5 },
  { row: 6, label: '证件类型', fillRow: 6, existingValue: EXISTING_ID_TYPE },
  { row: 7, label: '专业*', fillRow: 7 },
  { row: 8, label: '学历层次*', fillRow: 8 },
  { row: 9, label: '学制', fillRow: 9 },
  { row: 10, label: '联系电话（≤11位）', fillRow: 10 },
  { row: 11, label: '竞赛获奖情况', longTextFill: { from: 11, to: 14 } },
  { row: 15, label: '持有证书', fillRow: 15 },
  { row: 16, label: '个人简介（≤300字）', longTextFill: { from: 16, to: 19 } }
]

// 构建工作簿：docProps 时间戳固定，内容纯静态（字段内容不随执行时间变化）
const buildWorkbook = () => {
  const workbook = new ExcelJS.Workbook()
  workbook.created = FIXED_TIMESTAMP
  workbook.modified = FIXED_TIMESTAMP
  const sheet = workbook.addWorksheet(SHEET_NAME)

  // 合并标题区（不可识别区域候选）：识别启发式应如实列举而非猜测字段
  sheet.getCell('B1').value = TITLE
  sheet.mergeCells('B1:F1')

  for (const field of FIELDS) {
    sheet.getCell(`B${field.row}`).value = field.label
    if (field.longTextFill) {
      // generative 长文本合并区：C 列到 E 列、多行合并（内容需综合生成的演练位）
      sheet.mergeCells(`C${field.longTextFill.from}:E${field.longTextFill.to}`)
    } else if (field.existingValue !== undefined) {
      // 已有值单元格：Form Schema 应捕获 existingValue 快照（FRM-005 路径）
      sheet.getCell(`C${field.fillRow}`).value = field.existingValue
    }
    // 其余待填位保持空单元格（空表口径：待填位存在但不预填任何答案）
  }
  return workbook
}

// 读回断言（自校验）：对新生成 buffer 与已存在产物使用同一套断言——全部通过才
// 允许落盘或判定等价，防止生成器与预期形态漂移（标签为精确清单比对，非仅计数）
const assertWorkbookShape = async (buffer) => {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(buffer)
  const sheet = workbook.getWorksheet(SHEET_NAME)
  if (!sheet) {
    throw new Error(`自校验失败：缺少 Sheet「${SHEET_NAME}」`)
  }
  if (sheet.getCell('B1').value !== TITLE) {
    throw new Error(`自校验失败：标题区 B1 应为《${TITLE}》`)
  }

  // 合并区精确集合：标题合并区 + 两个 generative 长文本合并区
  const merges = (sheet.model.merges ?? []).sort()
  const expectedMerges = ['B1:F1', 'C11:E14', 'C16:E19'].sort()
  if (merges.join(',') !== expectedMerges.join(',')) {
    throw new Error(
      `自校验失败：合并区应为 ${expectedMerges.join('、')}，实际为 ${merges.join('、')}`
    )
  }

  // 标签精确清单：11 个字段逐项比对（顺序与文本完全一致，覆盖 ≥10 要求）
  const actualLabels = FIELDS.map((field) => sheet.getCell(`B${field.row}`).value)
  const expectedLabels = FIELDS.map((field) => field.label)
  if (actualLabels.join('|') !== expectedLabels.join('|')) {
    throw new Error(`自校验失败：标签清单不一致，实际为 ${actualLabels.join('、')}`)
  }

  // 已有值命中：仅证件类型 C6 预填，其余待填位必须留空（空表 + 占位已有值口径）
  if (sheet.getCell('C6').value !== EXISTING_ID_TYPE) {
    throw new Error(`自校验失败：C6 已有值应为「${EXISTING_ID_TYPE}」`)
  }
  for (const field of FIELDS.filter((item) => !item.longTextFill && item.row !== 6)) {
    const fillValue = sheet.getCell(`C${field.fillRow}`).value
    if (fillValue !== null && fillValue !== undefined && fillValue !== '') {
      throw new Error(`自校验失败：待填位 C${field.fillRow} 应留空，实际为 ${String(fillValue)}`)
    }
  }

  return { labelCount: FIELDS.length, merges: expectedMerges }
}

const main = async () => {
  const workbook = buildWorkbook()
  const buffer = await workbook.xlsx.writeBuffer()
  // 先自校验新生成内容：任何形态断言失败都不产出夹具
  const { labelCount, merges } = await assertWorkbookShape(buffer)

  // 幂等：已存在产物经同一套断言等价则跳过写入（保持磁盘字节不变，git 零抖动）；
  // 断言失败（形态变化或文件损坏）才覆盖重写
  const existing = await readFile(outputPath).catch(() => null)
  let action = '已写入'
  if (existing !== null) {
    await assertWorkbookShape(existing)
    action = '已存在产物字段断言等价，跳过写入'
  }
  if (action === '已写入') {
    await mkdir(dirname(outputPath), { recursive: true })
    await writeFile(outputPath, Buffer.from(buffer))
  }

  console.log(`目标表夹具：${outputPath}`)
  console.log(`  Sheet「${SHEET_NAME}」｜标题合并区 B1:F1《${TITLE}》`)
  console.log(`  字段 ${labelCount} 个（标签列 B + 待填位列 C，含必填星标与长度提示）`)
  console.log(`  合并区：${merges.join('、')}`)
  console.log(`  已有值：C6 = ${EXISTING_ID_TYPE}（其余待填位留空）`)
  console.log(`  字节数：${buffer.byteLength}｜${action}`)
}

main().catch((error) => {
  console.error(`make-scenario1-target-xlsx 执行失败：${error.message}`)
  process.exitCode = 1
})
