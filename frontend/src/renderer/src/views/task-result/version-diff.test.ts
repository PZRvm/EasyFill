import { describe, expect, it } from 'vitest'
import type { FieldDecision } from '@shared/contracts/task'
import { diffFieldDecisions, summarizeFieldDiff } from './version-diff'

// 字段级 diff 纯函数测试【阶段 8 步骤 6】：值变化 / 状态变化 / 两者皆变 / 新增字段 /
// 移除字段 / 完全一致六类口径，以及差异计数摘要的对应关系。

/** 最小决策夹具（diff 只消费 fieldId/label/status/finalValue 四个字段）。 */
function decision(overrides: Partial<FieldDecision> & { fieldId: string }): FieldDecision {
  return {
    label: `字段 ${overrides.fieldId}`,
    required: false,
    status: 'Confirmed',
    candidates: [],
    userModified: false,
    requiresReview: false,
    ...overrides
  }
}

describe('diffFieldDecisions 字段级差异计算', () => {
  it('完全一致的两版本不产出任何差异行', () => {
    const versionA = [
      decision({ fieldId: 'f1', finalValue: '张明远', status: 'Confirmed' }),
      decision({ fieldId: 'f2', status: 'Missing' })
    ]
    const versionB = [
      decision({ fieldId: 'f1', finalValue: '张明远', status: 'Confirmed' }),
      decision({ fieldId: 'f2', status: 'Missing' })
    ]

    expect(diffFieldDecisions(versionA, versionB)).toEqual([])
  })

  it('值变化行：仅最终值不同的字段列出，change=value 且携带两版值', () => {
    const versionA = [
      decision({ fieldId: 'f1', finalValue: '旧值', status: 'Confirmed' }),
      decision({ fieldId: 'f2', finalValue: '不变', status: 'Confirmed' })
    ]
    const versionB = [
      decision({ fieldId: 'f1', finalValue: '新值', status: 'Confirmed' }),
      decision({ fieldId: 'f2', finalValue: '不变', status: 'Confirmed' })
    ]

    const rows = diffFieldDecisions(versionA, versionB)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      fieldId: 'f1',
      change: 'value',
      valueA: '旧值',
      valueB: '新值',
      statusA: 'Confirmed',
      statusB: 'Confirmed'
    })
  })

  it('值比较按有效终值归一：缺省 finalValue 与空串等价，不算差异', () => {
    const versionA = [decision({ fieldId: 'f1', finalValue: undefined, status: 'Missing' })]
    const versionB = [decision({ fieldId: 'f1', finalValue: '', status: 'Missing' })]

    expect(diffFieldDecisions(versionA, versionB)).toEqual([])
  })

  it('状态变化行：值相同但状态不同，change=status 且携带两版状态', () => {
    const versionA = [decision({ fieldId: 'f1', finalValue: '同值', status: 'Confirmed' })]
    const versionB = [decision({ fieldId: 'f1', finalValue: '同值', status: 'Conflict' })]

    const rows = diffFieldDecisions(versionA, versionB)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      fieldId: 'f1',
      change: 'status',
      statusA: 'Confirmed',
      statusB: 'Conflict'
    })
  })

  it('值与状态同时变化合并为一行 change=value+status', () => {
    const versionA = [decision({ fieldId: 'f1', finalValue: '旧', status: 'Inferred' })]
    const versionB = [decision({ fieldId: 'f1', finalValue: '新', status: 'Confirmed' })]

    const rows = diffFieldDecisions(versionA, versionB)
    expect(rows).toHaveLength(1)
    expect(rows[0].change).toBe('value+status')
  })

  it('新增/移除字段：仅 A 存在为 only-in-a（当前新增），仅 B 存在为 only-in-b（已移除）', () => {
    const versionA = [
      decision({ fieldId: 'f-kept', finalValue: '一致', status: 'Confirmed' }),
      decision({ fieldId: 'f-added', finalValue: '新增字段值', status: 'Confirmed' })
    ]
    const versionB = [
      decision({ fieldId: 'f-kept', finalValue: '一致', status: 'Confirmed' }),
      decision({ fieldId: 'f-removed', finalValue: '历史字段值', status: 'Missing' })
    ]

    const rows = diffFieldDecisions(versionA, versionB)
    expect(rows).toHaveLength(2)
    const added = rows.find((row) => row.fieldId === 'f-added')
    const removed = rows.find((row) => row.fieldId === 'f-removed')
    // 仅 A 存在：valueA 携带、valueB 缺省（UI 呈现"无此字段"）。
    expect(added).toMatchObject({ change: 'only-in-a', valueA: '新增字段值' })
    expect(added?.valueB).toBeUndefined()
    expect(added?.statusB).toBeUndefined()
    // 仅 B 存在：valueB 携带、valueA 缺省。
    expect(removed).toMatchObject({ change: 'only-in-b', valueB: '历史字段值' })
    expect(removed?.valueA).toBeUndefined()
  })

  it('差异计数摘要与行口径一一对应（value+status 在两项中各计一次）', () => {
    const versionA = [
      decision({ fieldId: 'f-value', finalValue: '旧', status: 'Confirmed' }),
      decision({ fieldId: 'f-status', finalValue: '同', status: 'Confirmed' }),
      decision({ fieldId: 'f-both', finalValue: '旧', status: 'Inferred' }),
      decision({ fieldId: 'f-added', finalValue: 'x', status: 'Confirmed' }),
      decision({ fieldId: 'f-same', finalValue: '一致', status: 'Confirmed' })
    ]
    const versionB = [
      decision({ fieldId: 'f-value', finalValue: '新', status: 'Confirmed' }),
      decision({ fieldId: 'f-status', finalValue: '同', status: 'Missing' }),
      decision({ fieldId: 'f-both', finalValue: '新', status: 'Confirmed' }),
      decision({ fieldId: 'f-removed', finalValue: 'y', status: 'Missing' }),
      decision({ fieldId: 'f-same', finalValue: '一致', status: 'Confirmed' })
    ]

    const rows = diffFieldDecisions(versionA, versionB)
    expect(rows).toHaveLength(5)
    expect(summarizeFieldDiff(rows)).toEqual({
      valueChanges: 2,
      statusChanges: 2,
      addedFields: 1,
      removedFields: 1
    })
  })
})
