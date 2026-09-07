import { createEasyFillError } from '@shared/errors'

// 输出命名模块【阶段 7 步骤 2】
//
// 职责：按 PRD §5.9/OUT-003 生成输出文件名，两族命名同口径：
// - 填写输出 `<原名>_已填写[_vN].xlsx`；
// - 填写报告 `<原名>_报告[_vN].json`（mock 与 real 确认链路共用的 _报告 命名收敛至此）。
// 共同规则：
// - v1 无版本后缀，v2 起追加 `_vN`——与 mock 链路（easyfill-service confirmTask 既有
//   后缀口径）对 .xlsx 原名逐字符一致，real 与 mock 产物名不漂移；
// - `.xlsx` 扩展名大小写不敏感替换（.XLSX/.Xlsx 同口径）；
// - 原名不以 .xlsx 结尾时兜底追加（如 `统计表.xls` → `统计表.xls_已填写.xlsx`），
//   不吞掉原扩展名，保证输出仍是独立的新文件。
// 纯字符串函数：无路径写权限、无文件系统访问，仅产出名称，落盘位置由调用方负责。

/** 填写输出与报告文件的固定标记。 */
const FILLED_MARKER = '_已填写'
const REPORT_MARKER = '_报告'
const XLSX_EXTENSION_PATTERN = /\.xlsx$/i

/**
 * 命名入参的公共复核与拆解（两族命名同口径）：空名与非法版本号在此拦截，
 * 版本后缀与剥扩展名基名只算一次。fileKindDesc 仅用于拼装报错文案（输出文件/报告文件）。
 */
function prepareNamingParts(
  originalFileName: string,
  version: number,
  fileKindDesc: string
): { baseName: string; suffix: string } {
  // 空名无法产出可打开的文件，固定入参错误（不虚构默认名——命名语义由调用方保证）。
  // 显式契约（审查 B1 登记）：该边界相对旧 mock 内联 replace 是行为收紧——旧实现
  // 对空名产出退化名（如 "_已填写.xlsx"），新实现拒绝；空名只可能来自上层装配
  // 缺陷（任务必有 originalFileName/targetFile），拒绝即暴露而非静默产出坏文件。
  if (typeof originalFileName !== 'string' || originalFileName.trim() === '') {
    throw createEasyFillError('INVALID_INPUT', `原文件名不能为空，无法生成${fileKindDesc}名`, false)
  }
  // 版本号必须是大等于 1 的整数（产物版本只增不改，v1 无后缀）
  if (!Number.isInteger(version) || version < 1) {
    throw createEasyFillError('INVALID_INPUT', `${fileKindDesc}版本号必须是不小于 1 的整数`, false)
  }

  const suffix = version === 1 ? '' : `_v${version}`
  // .xlsx 原名剥扩展名后拼标记；非 .xlsx 原名保留全名兜底追加
  const baseName = XLSX_EXTENSION_PATTERN.test(originalFileName)
    ? originalFileName.replace(XLSX_EXTENSION_PATTERN, '')
    : originalFileName
  return { baseName, suffix }
}

/**
 * 生成填写输出文件名。
 *
 * @param originalFileName 原目标文件名（含扩展名）
 * @param version 产物版本号（1 起始；= 该任务既有 output_excel 产物行数 + 1）
 */
export function buildFilledOutputFileName(originalFileName: string, version: number): string {
  const { baseName, suffix } = prepareNamingParts(originalFileName, version, '输出文件')
  return `${baseName}${FILLED_MARKER}${suffix}.xlsx`
}

/**
 * 生成填写报告文件名（与输出 xlsx 同一基名/版本口径，扩展名换 .json）：
 * `<原名>_报告[_vN].json`，v1 无后缀——与确认链路既有内联命名逐字符一致。
 */
export function buildFilledReportFileName(originalFileName: string, version: number): string {
  const { baseName, suffix } = prepareNamingParts(originalFileName, version, '报告文件')
  return `${baseName}${REPORT_MARKER}${suffix}.json`
}
