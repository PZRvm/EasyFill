import type { LocalFileType, SourceLocation } from '@shared/contracts/library'

export const fileTypeLabels: Record<LocalFileType, string> = {
  word: 'Word',
  excel: 'Excel',
  pdf: 'PDF',
  text: '文本',
  image: '图片'
}

export const fileTypeSymbols: Record<LocalFileType, string> = {
  word: 'W',
  excel: 'X',
  pdf: 'P',
  text: 'T',
  image: 'I'
}

// 文件大小统一在展示层格式化，Shared DTO 仍保持可计算的字节数。
export function formatFileSize(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`
  return `${(sizeBytes / 1024 / 1024).toFixed(1)} MB`
}

export function formatUpdatedAt(value: string): string {
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  }).format(new Date(value))
}

// 来源位置按可用字段组合，避免详情页展示空的 Sheet、页码或段落标签。
export function formatSourceLocation(source: SourceLocation): string {
  const parts = [
    source.sheet ? `Sheet：${source.sheet}` : null,
    source.range ? `Range：${source.range}` : null,
    source.page ? `第 ${source.page} 页` : null,
    source.section ? `章节：${source.section}` : null,
    source.paragraph !== undefined ? `第 ${source.paragraph + 1} 段` : null
  ].filter(Boolean)

  return parts.length > 0 ? parts.join(' · ') : '未提供精确位置'
}
