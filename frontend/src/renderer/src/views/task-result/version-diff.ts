import type { FieldDecision, FieldStatus } from '@shared/contracts/task'

// 两版本字段级 diff 纯函数【阶段 8 步骤 6】：填表任务"当前版本 vs 历史版本"对比的
// 唯一计算源（组件只渲染不推导）。按 fieldId 对齐两版决策，仅产出差异行——
// 语义口径与计划一致：
// - 值比较按"有效终值"归一（finalValue 缺省视为空串），空值与未填等价；
// - 状态比较按 FieldStatus 字面量（Confirmed/Inferred/Missing/Conflict）；
// - 值与状态都变化时合并为一行（change='value+status'），避免同字段拆两行；
// - 字段只在其中一版存在时按"仅在该版本"列出（对比方向由调用方解释：A=当前、
//   B=历史时，only-in-a 即当前版本新增字段，only-in-b 即当前版本已移除字段）。
// 生成任务不消费本模块（markdown 对比为并排查看，不做算法化 diff）。

/** 单字段的差异类型：值变化 / 状态变化 / 两者皆变 / 仅在 A 版 / 仅在 B 版。 */
export type FieldDiffChange = 'value' | 'status' | 'value+status' | 'only-in-a' | 'only-in-b'

/** 差异行：值与状态仅在对应版本存在该字段时携带（否则缺省，由 UI 呈现"无此字段"）。 */
export interface FieldDiffRow {
  fieldId: string
  label: string
  change: FieldDiffChange
  valueA?: string
  valueB?: string
  statusA?: FieldStatus
  statusB?: FieldStatus
}

/** 差异计数摘要：值变化与状态变化分别计数，同字段"两者皆变"在两项中各计一次。 */
export interface FieldDiffSummary {
  valueChanges: number
  statusChanges: number
  addedFields: number
  removedFields: number
}

/** 终值归一：缺省与空串等价（与 deriveFillReport 的 missing 判定同口径）。 */
function effectiveValue(decision: FieldDecision): string {
  return decision.finalValue ?? ''
}

/**
 * 计算两版本决策的字段级差异（仅差异行）。行序：先按 A 版本顺序列出双方共有与
 * A 独有字段，再按 B 版本顺序追加 B 独有字段——稳定且贴近"新版本为主视角"的阅读。
 */
export function diffFieldDecisions(
  versionA: readonly FieldDecision[],
  versionB: readonly FieldDecision[]
): FieldDiffRow[] {
  const byIdA = new Map(versionA.map((decision) => [decision.fieldId, decision]))
  const byIdB = new Map(versionB.map((decision) => [decision.fieldId, decision]))
  const rows: FieldDiffRow[] = []

  for (const decisionA of versionA) {
    const decisionB = byIdB.get(decisionA.fieldId)
    if (!decisionB) {
      // 仅当前（A）版本存在：对比方向上为"新增字段"。
      rows.push({
        fieldId: decisionA.fieldId,
        label: decisionA.label,
        change: 'only-in-a',
        valueA: decisionA.finalValue,
        statusA: decisionA.status
      })
      continue
    }
    const valueChanged = effectiveValue(decisionA) !== effectiveValue(decisionB)
    const statusChanged = decisionA.status !== decisionB.status
    if (!valueChanged && !statusChanged) continue
    rows.push({
      fieldId: decisionA.fieldId,
      label: decisionA.label,
      // 值与状态都变时合并为一行，优先标记值变化（对用户最直观）。
      change: valueChanged && statusChanged ? 'value+status' : valueChanged ? 'value' : 'status',
      valueA: decisionA.finalValue,
      valueB: decisionB.finalValue,
      statusA: decisionA.status,
      statusB: decisionB.status
    })
  }

  for (const decisionB of versionB) {
    if (byIdA.has(decisionB.fieldId)) continue
    // 仅历史（B）版本存在：对比方向上为"当前版本已移除字段"。
    rows.push({
      fieldId: decisionB.fieldId,
      label: decisionB.label,
      change: 'only-in-b',
      valueB: decisionB.finalValue,
      statusB: decisionB.status
    })
  }
  return rows
}

/** 汇总差异行计数：addedFields=A 独有（当前新增），removedFields=B 独有（已移除）。 */
export function summarizeFieldDiff(rows: readonly FieldDiffRow[]): FieldDiffSummary {
  const summary: FieldDiffSummary = {
    valueChanges: 0,
    statusChanges: 0,
    addedFields: 0,
    removedFields: 0
  }
  for (const row of rows) {
    if (row.change === 'value' || row.change === 'value+status') summary.valueChanges += 1
    if (row.change === 'status' || row.change === 'value+status') summary.statusChanges += 1
    if (row.change === 'only-in-a') summary.addedFields += 1
    if (row.change === 'only-in-b') summary.removedFields += 1
  }
  return summary
}
