// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { LibraryEntry } from '@shared/contracts/library'

vi.mock('../../services/easyfill-api', () => ({
  easyfillApi: { library: {} }
}))

import { collectLibraryTags, filterLibraryEntries } from './index'

// 虚构演示条目：只覆盖筛选与标签池计算所需字段形态。
function createEntry(name: string, tags: string[]): LibraryEntry {
  return {
    entryId: `entry-${name}`,
    name,
    tags,
    fileName: `${name}.pdf`,
    extension: '.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 1024,
    contentHash: 'sha256-demo',
    createdAt: '2026-08-17T00:00:00.000Z',
    updatedAt: '2026-08-17T00:00:00.000Z'
  }
}

const entries = [
  createEntry('本科成绩单', ['成绩', '个人信息']),
  createEntry('个人简历', ['个人信息', '实习']),
  createEntry('家庭收入明细', ['财务'])
]

describe('资料库列表筛选派生', () => {
  it('无筛选条件时返回全量条目的副本', () => {
    const result = filterLibraryEntries(entries, { tag: '', keyword: '' })
    expect(result).toHaveLength(3)
    // 返回副本：调用方排序或裁剪不会污染 feature 层持有的全量快照。
    result.pop()
    expect(entries).toHaveLength(3)
  })

  it('标签按精确匹配筛选，关键词按名称包含匹配并忽略大小写', () => {
    expect(
      filterLibraryEntries(entries, { tag: '个人信息', keyword: '' }).map((e) => e.name)
    ).toEqual(['本科成绩单', '个人简历'])
    expect(filterLibraryEntries(entries, { tag: '', keyword: '简历' }).map((e) => e.name)).toEqual([
      '个人简历'
    ])
    // 关键词两侧空白不参与匹配；标签为精确匹配，前缀或部分标签不命中。
    expect(filterLibraryEntries(entries, { tag: '', keyword: '  成绩  ' })).toHaveLength(1)
    expect(filterLibraryEntries(entries, { tag: '成', keyword: '' })).toHaveLength(0)
  })

  it('标签池按首次出现顺序去重汇总', () => {
    expect(collectLibraryTags(entries)).toEqual(['成绩', '个人信息', '实习', '财务'])
    expect(collectLibraryTags([])).toEqual([])
  })
})
