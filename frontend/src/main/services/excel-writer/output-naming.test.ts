import { describe, expect, it } from 'vitest'
import { buildFilledOutputFileName, buildFilledReportFileName } from './output-naming'

// 输出命名单测【阶段 7 步骤 2】
//
// 覆盖：v1 无后缀基础形态（与 mock 链路命名逐字符一致）、版本后缀 _vN、.xlsx 大小写
// 不敏感替换、非 .xlsx 原名兜底追加（不吞原扩展名）、非法入参（空名/非法版本号）；
// buildFilledReportFileName（L3 收敛新增）额外锁定与确认链路退役内联命名的
// 新旧逐字符一致（含 v1/v2 与大小写后缀）。

/** 捕获同步抛出的错误对象（createEasyFillError 产出纯对象，非 Error 实例）。 */
const captureSyncError = (fn: () => unknown): unknown => {
  try {
    fn()
  } catch (error) {
    return error
  }
  return undefined
}

describe('buildFilledOutputFileName：基础命名口径', () => {
  it('v1 无版本后缀：<原名>_已填写.xlsx（与 mock 链路命名逐字符一致）', () => {
    expect(buildFilledOutputFileName('个人信息与竞赛成果汇总表.xlsx', 1)).toBe(
      '个人信息与竞赛成果汇总表_已填写.xlsx'
    )
  })

  it('v2 起追加 _vN 版本后缀（多字符版本号同样成立）', () => {
    expect(buildFilledOutputFileName('个人信息与竞赛成果汇总表.xlsx', 2)).toBe(
      '个人信息与竞赛成果汇总表_已填写_v2.xlsx'
    )
    expect(buildFilledOutputFileName('任务结果.xlsx', 10)).toBe('任务结果_已填写_v10.xlsx')
  })

  it('.xlsx 扩展名大小写不敏感替换（.XLSX/.Xlsx 同口径）', () => {
    expect(buildFilledOutputFileName('REPORT.XLSX', 1)).toBe('REPORT_已填写.xlsx')
    expect(buildFilledOutputFileName('季度报表.Xlsx', 2)).toBe('季度报表_已填写_v2.xlsx')
  })
})

describe('buildFilledOutputFileName：非 .xlsx 原名兜底', () => {
  it('带其他扩展名的原名兜底追加，不吞原扩展名', () => {
    expect(buildFilledOutputFileName('统计表.xls', 1)).toBe('统计表.xls_已填写.xlsx')
  })

  it('无扩展名的原名直接追加（产物仍以 .xlsx 结尾）', () => {
    expect(buildFilledOutputFileName('无扩展名文件', 3)).toBe('无扩展名文件_已填写_v3.xlsx')
  })
})

describe('buildFilledOutputFileName：非法入参', () => {
  it('空名/空白名 → INVALID_INPUT（不虚构默认名）', () => {
    expect(captureSyncError(() => buildFilledOutputFileName('', 1))).toMatchObject({
      code: 'INVALID_INPUT',
      retryable: false
    })
    expect(captureSyncError(() => buildFilledOutputFileName('   ', 1))).toMatchObject({
      code: 'INVALID_INPUT'
    })
  })

  it('版本号小于 1 或非整数 → INVALID_INPUT', () => {
    expect(captureSyncError(() => buildFilledOutputFileName('报表.xlsx', 0))).toMatchObject({
      code: 'INVALID_INPUT'
    })
    expect(captureSyncError(() => buildFilledOutputFileName('报表.xlsx', 1.5))).toMatchObject({
      code: 'INVALID_INPUT'
    })
  })
})

describe('buildFilledReportFileName：报告命名口径', () => {
  it('v1 无版本后缀：<原名>_报告.json', () => {
    expect(buildFilledReportFileName('个人信息与竞赛成果汇总表.xlsx', 1)).toBe(
      '个人信息与竞赛成果汇总表_报告.json'
    )
  })

  it('v2 起追加 _vN 版本后缀（多字符版本号同样成立）', () => {
    expect(buildFilledReportFileName('个人信息与竞赛成果汇总表.xlsx', 2)).toBe(
      '个人信息与竞赛成果汇总表_报告_v2.json'
    )
    expect(buildFilledReportFileName('任务结果.xlsx', 10)).toBe('任务结果_报告_v10.json')
  })

  it('.xlsx 扩展名大小写不敏感替换（.XLSX/.Xlsx 同口径）', () => {
    expect(buildFilledReportFileName('REPORT.XLSX', 1)).toBe('REPORT_报告.json')
    expect(buildFilledReportFileName('季度报表.Xlsx', 2)).toBe('季度报表_报告_v2.json')
  })

  it('非 .xlsx 原名兜底追加，不吞原扩展名（与输出 xlsx 同口径）', () => {
    expect(buildFilledReportFileName('统计表.xls', 1)).toBe('统计表.xls_报告.json')
    expect(buildFilledReportFileName('无扩展名文件', 3)).toBe('无扩展名文件_报告_v3.json')
  })

  it('新旧命名逐字符一致：与确认链路退役的内联 replace 实现同输入同输出', () => {
    // 旧实现（easyfill-service mock/real 分支退役前内联）：
    //   baseName.replace(/\.xlsx$/i, `_报告${suffix}.json`)，suffix 同为 v1 空/vN。
    // 报告与输出 xlsx 一并镜像锁定（含 v1/v2 与大小写后缀）。
    const legacyReportName = (baseName: string, version: number): string => {
      const suffix = version === 1 ? '' : `_v${version}`
      return baseName.replace(/\.xlsx$/i, `_报告${suffix}.json`)
    }
    const legacyOutputName = (baseName: string, version: number): string => {
      const suffix = version === 1 ? '' : `_v${version}`
      return baseName.replace(/\.xlsx$/i, `_已填写${suffix}.xlsx`)
    }
    const cases = [
      ['奖学金申请.xlsx', 1],
      ['奖学金申请.xlsx', 2],
      ['个人信息与竞赛成果汇总表.xlsx', 10],
      ['REPORT.XLSX', 1],
      ['季度报表.Xlsx', 2]
    ] as const
    for (const [baseName, version] of cases) {
      expect(buildFilledReportFileName(baseName, version)).toBe(legacyReportName(baseName, version))
      expect(buildFilledOutputFileName(baseName, version)).toBe(legacyOutputName(baseName, version))
    }
  })

  it('空名/非法版本号 → INVALID_INPUT（与输出命名同口径）', () => {
    expect(captureSyncError(() => buildFilledReportFileName('', 1))).toMatchObject({
      code: 'INVALID_INPUT',
      retryable: false
    })
    expect(captureSyncError(() => buildFilledReportFileName('   ', 1))).toMatchObject({
      code: 'INVALID_INPUT'
    })
    expect(captureSyncError(() => buildFilledReportFileName('报表.xlsx', 0))).toMatchObject({
      code: 'INVALID_INPUT'
    })
    expect(captureSyncError(() => buildFilledReportFileName('报表.xlsx', 1.5))).toMatchObject({
      code: 'INVALID_INPUT'
    })
  })
})
