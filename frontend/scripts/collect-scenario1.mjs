// 场景1真实材料受控复制脚本【阶段 6 步骤 2】
//
// 用途：把 `~/Desktop/测试数据/场景1` 中选用的 7 份真实来源材料复制为仓库根
// `testdata/scenario1/` 下的受控副本，作为 Form Schema 黄金夹具、真实百炼冒烟
// 与手工验收的统一测试数据集（选用口径：整批上传上限 8 文件 = 目标表 1 + 来源 7，
// 见阶段 6 开发计划第 1 节基线）。
//
// 隐私红线：真实个人材料（含身份证影像等敏感数据）只允许存在于 gitignore 的
// testdata/ 目录，绝不入库、不进日志；本脚本只打印文件名与字节数，不输出内容。
//
// 纯 Node ESM 数据生产脚本：不 import 应用代码、不触碰 IPC；重复执行幂等
// （已存在且 SHA-256 一致的文件跳过，源为唯一事实源）。
//
// 用法：node frontend/scripts/collect-scenario1.mjs [源目录]
//   缺省源目录为默认数据源路径，可用第一个参数覆盖。

/* eslint-disable @typescript-eslint/explicit-function-return-type --
   纯 Node ESM 脚本（.mjs）无法书写 TS 返回类型注解；上游 TS 规则集对 *.mjs 的
   豁免 glob（非递归）覆盖不到 scripts/ 子目录，这里按同等意图做文件级豁免 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 仓库根目录（本脚本位于 frontend/scripts/ 下，避免依赖调用方 cwd）
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
// 默认数据源路径（受控真实材料原始位置），可用命令行参数覆盖
const defaultSourceDir = '/Users/pangzerui/Desktop/测试数据/场景1'
// 受控副本目标目录（仓库根 testdata/scenario1/，已被 .gitignore 整体忽略）
const targetDir = join(repoRoot, 'testdata/scenario1')

// 冻结清单：选用的 7 份来源材料（与 MANIFEST.md 的"选用"口径一致，不得随意增删；
// 筛除口径与理由见 MANIFEST.md 第 ③⑤ 节）
const SELECTED_FILES = [
  '教育部学籍在线验证报告_庞泽锐.pdf',
  '附件简历-庞泽锐_副本.pdf',
  '带图简历文档.docx',
  '庞泽锐-二届国赛金牌-1.png',
  '星光计划.JPG',
  '身份证正面.JPG',
  '初级.png'
]

// 计算字节内容的 SHA-256（幂等比对依据：内容一致即视为同一份材料）
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex')

const main = async () => {
  const sourceDir = process.argv[2] ?? defaultSourceDir
  await mkdir(targetDir, { recursive: true })

  // 逐份处理：源缺失即失败（清单冻结，不允许静默缩水）；内容一致即跳过
  const summary = []
  for (const fileName of SELECTED_FILES) {
    const sourcePath = join(sourceDir, fileName)
    const targetPath = join(targetDir, fileName)

    const sourceInfo = await stat(sourcePath).catch(() => null)
    if (!sourceInfo?.isFile()) {
      throw new Error(`源文件缺失：${sourcePath}（请确认源目录或补齐材料）`)
    }
    const sourceBytes = await readFile(sourcePath)
    const sourceHash = sha256(sourceBytes)

    const targetInfo = await stat(targetPath).catch(() => null)
    if (targetInfo?.isFile() && targetInfo.size === sourceBytes.byteLength) {
      const targetHash = sha256(await readFile(targetPath))
      if (targetHash === sourceHash) {
        summary.push({ fileName, bytes: sourceBytes.byteLength, action: '跳过（内容一致）' })
        continue
      }
    }

    // 覆盖写入：以源目录为唯一事实源，修复被篡改/过期的副本
    await writeFile(targetPath, sourceBytes)
    summary.push({ fileName, bytes: sourceBytes.byteLength, action: '已复制' })
  }

  console.log(`场景1受控副本目录：${targetDir}`)
  for (const item of summary) {
    console.log(`  [${item.action}] ${item.fileName}（${item.bytes} 字节）`)
  }
  console.log(`共 ${summary.length} 份（选用清单冻结），全部就绪`)
}

main().catch((error) => {
  console.error(`collect-scenario1 执行失败：${error.message}`)
  process.exitCode = 1
})
