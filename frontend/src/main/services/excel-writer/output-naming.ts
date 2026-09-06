import { createEasyFillError } from '@shared/errors'

// 输出命名模块【阶段 7 步骤 2】
//
// 职责：按 PRD §5.9/OUT-003 生成输出文件名 `<原名>_已填写[_vN].xlsx`：
// - v1 无版本后缀，v2 起追加 `_vN`——与 mock 链路（easyfill-service confirmTask 既有
//   `_已填写{vN}.xlsx` 命名）对 .xlsx 原名逐字符一致，real 与 mock 产物名不漂移；
// - `.xlsx` 扩展名大小写不敏感替换（.XLSX/.Xlsx 同口径）；
// - 原名不以 .xlsx 结尾时兜底追加（如 `统计表.xls` → `统计表.xls_已填写.xlsx`），
//   不吞掉原扩展名，保证输出仍是独立的 .xlsx 新文件。
// 纯字符串函数：无路径写权限、无文件系统访问，仅产出名称，落盘位置由调用方负责。

/** 输出文件的固定填写标记与扩展名形态。 */
const FILLED_MARKER = '_已填写'
const XLSX_EXTENSION_PATTERN = /\.xlsx$/i

/**
 * 生成填写输出文件名。
 *
 * @param originalFileName 原目标文件名（含扩展名）
 * @param version 产物版本号（1 起始；= 该任务既有 output_excel 产物行数 + 1）
 */
export function buildFilledOutputFileName(originalFileName: string, version: number): string {
  // 空名无法产出可打开的文件，固定入参错误（不虚构默认名——命名语义由调用方保证）
  if (typeof originalFileName !== 'string' || originalFileName.trim() === '') {
    throw createEasyFillError('INVALID_INPUT', '原文件名不能为空，无法生成输出文件名', false)
  }
  // 版本号必须是大等于 1 的整数（产物版本只增不改，v1 无后缀）
  if (!Number.isInteger(version) || version < 1) {
    throw createEasyFillError('INVALID_INPUT', '输出文件版本号必须是不小于 1 的整数', false)
  }

  const suffix = version === 1 ? '' : `_v${version}`
  // .xlsx 原名剥扩展名后拼标记；非 .xlsx 原名保留全名兜底追加，产出仍以 .xlsx 结尾
  const baseName = XLSX_EXTENSION_PATTERN.test(originalFileName)
    ? originalFileName.replace(XLSX_EXTENSION_PATTERN, '')
    : originalFileName
  return `${baseName}${FILLED_MARKER}${suffix}.xlsx`
}
