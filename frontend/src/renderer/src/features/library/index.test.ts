// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { LibraryEntry } from '@shared/contracts/library'

vi.mock('../../services/easyfill-api', () => ({
  easyfillApi: { library: {} }
}))

import { collectLibraryTags } from './index'

// 虚构演示条目：只覆盖标签池计算所需字段形态。
// （步骤 8 起筛选与分页全部由服务端执行，客户端过滤纯函数已随双轨退役删除。）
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

describe('资料库标签池派生', () => {
  it('标签池按首次出现顺序去重汇总', () => {
    expect(collectLibraryTags(entries)).toEqual(['成绩', '个人信息', '实习', '财务'])
    expect(collectLibraryTags([])).toEqual([])
  })
})
