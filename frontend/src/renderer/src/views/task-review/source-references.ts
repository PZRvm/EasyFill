import type { FieldDecision, SourceReference } from '@shared/contracts/task'

// 审核页只使用直接来源或用户选中的冲突候选来源，不读取兼容期 Evidence。
export function getDecisionSources(field: FieldDecision): SourceReference[] {
  if (field.status === 'Conflict' && field.selectedAlternativeIndex !== undefined) {
    return field.alternatives?.[field.selectedAlternativeIndex]?.sources ?? []
  }
  return field.sources ?? []
}

export function hasValidConfirmedSource(field: FieldDecision): boolean {
  return field.status !== 'Confirmed' || getDecisionSources(field).length > 0
}
