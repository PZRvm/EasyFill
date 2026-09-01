import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { initialSchemaMigration } from '../migrations/001-initial-schema'
import { runMigrations } from '../migrations/migrator'
import {
  findByOwnerAndHash,
  getLibraryEntryById,
  insertLibraryEntry,
  listLibraryEntries,
  removeLibraryEntryInTransaction,
  updateLibraryEntryMetadata
} from './library-repository'

// library 三表仓储测试：内存库 + 外键开启。覆盖 owner 隔离读写、同 owner 查重、
// 标签 upsert/全量替换、LIKE 转义、分页与 total、事务删除（成功与回滚两条路径）。

let db: Database.Database

beforeEach(() => {
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db, [initialSchemaMigration])
})

afterEach(() => {
  db.close()
})

const OWNER_A = 'user-a'
const OWNER_B = 'user-b'

interface EntrySeed {
  entryId?: string
  ownerLocalId?: string
  name: string
  fileName?: string
  contentHash?: string
  storageKey?: string
  createdAt?: string | number
}

/** 插入一条最小可用条目，其余拷贝期事实给确定性默认值。 */
function seedEntry(seed: EntrySeed): ReturnType<typeof insertLibraryEntry> {
  return insertLibraryEntry(db, {
    ownerLocalId: seed.ownerLocalId ?? OWNER_A,
    name: seed.name,
    fileName: seed.fileName ?? `${seed.name}.pdf`,
    extension: '.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 100,
    contentHash: seed.contentHash ?? `hash-${seed.name}`,
    storageKey: seed.storageKey ?? `2026/09/${seed.name}.pdf`,
    ...(seed.createdAt !== undefined ? { createdAt: seed.createdAt } : {})
  })
}

describe('insertLibraryEntry / getLibraryEntryById', () => {
  it('插入后可按 owner 读回，可选 description 缺省不写键', () => {
    const stored = seedEntry({ name: '本科成绩单' })
    expect(stored.entryId).toMatch(/^[0-9a-f-]{36}$/)
    expect(stored.tags).toEqual([])
    expect(stored.description).toBeUndefined()
    expect(stored.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)

    const read = getLibraryEntryById(db, OWNER_A, stored.entryId)
    expect(read).toEqual(stored)
  })

  it('owner 隔离：另一 owner 按同 ID 读取得到 null', () => {
    const stored = seedEntry({ name: '个人简历' })
    expect(getLibraryEntryById(db, OWNER_B, stored.entryId)).toBeNull()
    expect(getLibraryEntryById(db, OWNER_A, 'library-entry-missing')).toBeNull()
  })

  it('storage_key 全局唯一约束拒绝重复键', () => {
    seedEntry({ name: 'a', storageKey: '2026/09/same.pdf' })
    expect(() => seedEntry({ name: 'b', storageKey: '2026/09/same.pdf' })).toThrow(/UNIQUE/)
  })
})

describe('findByOwnerAndHash', () => {
  it('同 owner 同 Hash 可查回，跨 owner 相同内容不算重复', () => {
    const a1 = seedEntry({ name: '成绩单-甲', contentHash: 'hash-same', ownerLocalId: OWNER_A })
    seedEntry({ name: '成绩单-乙', contentHash: 'hash-same', ownerLocalId: OWNER_B })

    const hits = findByOwnerAndHash(db, OWNER_A, 'hash-same')
    expect(hits.map((entry) => entry.entryId)).toEqual([a1.entryId])
    expect(findByOwnerAndHash(db, OWNER_A, 'hash-other')).toEqual([])
  })
})

describe('updateLibraryEntryMetadata', () => {
  it('name/description 更新与标签全量替换（含跨条目复用同 owner 标签行）', () => {
    const first = seedEntry({ name: '本科成绩单' })
    const second = seedEntry({ name: '个人简历' })

    const updated = updateLibraryEntryMetadata(db, OWNER_A, first.entryId, {
      name: '本科成绩单（最新）',
      description: '大三学年成绩单',
      tags: ['成绩', '个人信息']
    })!
    expect(updated.name).toBe('本科成绩单（最新）')
    expect(updated.description).toBe('大三学年成绩单')
    expect(updated.tags).toEqual(['成绩', '个人信息'])
    expect(updated.updatedAt >= first.updatedAt).toBe(true)

    // 两个条目挂同一批标签：owner 内标签行复用（library_tag 行数不随条目数膨胀）。
    updateLibraryEntryMetadata(db, OWNER_A, second.entryId, { tags: ['个人信息'] })
    const tagRows = db.prepare('SELECT * FROM library_tag').all() as { name: string }[]
    expect(tagRows.map((row) => row.name).sort()).toEqual(['个人信息', '成绩'])

    // 全量替换：旧关联被撤销，只保留新集合。
    const replaced = updateLibraryEntryMetadata(db, OWNER_A, first.entryId, { tags: ['证件'] })!
    expect(replaced.tags).toEqual(['证件'])
    expect(getLibraryEntryById(db, OWNER_A, second.entryId)!.tags).toEqual(['个人信息'])

    // 条目级重复标签触发 UNIQUE(entry_id, tag_id) 约束（服务层负责先行拒绝）。
    expect(() =>
      updateLibraryEntryMetadata(db, OWNER_A, first.entryId, { tags: ['证件', '证件'] })
    ).toThrow(/UNIQUE/)
  })

  it('owner 隔离：其他 owner 的条目更新返回 null', () => {
    const stored = seedEntry({ name: '收入明细' })
    expect(updateLibraryEntryMetadata(db, OWNER_B, stored.entryId, { name: '越权改名' })).toBeNull()
    expect(getLibraryEntryById(db, OWNER_A, stored.entryId)!.name).toBe('收入明细')
  })
})

describe('listLibraryEntries', () => {
  beforeEach(() => {
    seedEntry({ name: '本科成绩单', createdAt: '2026-09-01T00:00:00.000Z' })
    seedEntry({ name: '个人简历', createdAt: '2026-09-02T00:00:00.000Z' })
    seedEntry({ name: '学生证扫描件', createdAt: '2026-09-03T00:00:00.000Z' })
    const transcript = getLibraryEntryById(
      db,
      OWNER_A,
      findByOwnerAndHash(db, OWNER_A, 'hash-本科成绩单')[0]!.entryId
    )!
    const resume = getLibraryEntryById(
      db,
      OWNER_A,
      findByOwnerAndHash(db, OWNER_A, 'hash-个人简历')[0]!.entryId
    )!
    updateLibraryEntryMetadata(db, OWNER_A, transcript.entryId, { tags: ['个人信息', '成绩'] })
    updateLibraryEntryMetadata(db, OWNER_A, resume.entryId, { tags: ['个人信息'] })
  })

  it('无筛选返回全部且最新在前', () => {
    const { items, total } = listLibraryEntries(db, OWNER_A)
    expect(total).toBe(3)
    expect(items.map((entry) => entry.name)).toEqual(['学生证扫描件', '个人简历', '本科成绩单'])
  })

  it('tag 走 join 精确匹配', () => {
    const { items, total } = listLibraryEntries(db, OWNER_A, { tag: '个人信息' })
    expect(total).toBe(2)
    expect(items.map((entry) => entry.name)).toEqual(['个人简历', '本科成绩单'])
    expect(listLibraryEntries(db, OWNER_A, { tag: '成绩' }).items).toHaveLength(1)
  })

  it('keyword 名称包含匹配且 %/_/\\ 按字面量转义', () => {
    expect(listLibraryEntries(db, OWNER_A, { keyword: '成绩' }).items).toHaveLength(1)
    // 未转义时 % 会匹配任意字符（三条全中）；转义后按字面量匹配为 0 条。
    expect(listLibraryEntries(db, OWNER_A, { keyword: '%' }).total).toBe(0)
    expect(listLibraryEntries(db, OWNER_A, { keyword: '_' }).total).toBe(0)
    expect(listLibraryEntries(db, OWNER_A, { keyword: '\\' }).total).toBe(0)
  })

  it('分页返回对应页与全量 total，省略分页返回全部', () => {
    const page1 = listLibraryEntries(db, OWNER_A, { page: 1, pageSize: 2 })
    const page2 = listLibraryEntries(db, OWNER_A, { page: 2, pageSize: 2 })
    expect(page1.total).toBe(3)
    expect(page1.items.map((entry) => entry.name)).toEqual(['学生证扫描件', '个人简历'])
    expect(page2.items.map((entry) => entry.name)).toEqual(['本科成绩单'])
    // 超出范围的页码返回空 items，total 不变。
    const beyond = listLibraryEntries(db, OWNER_A, { page: 9, pageSize: 2 })
    expect(beyond.items).toEqual([])
    expect(beyond.total).toBe(3)
    // 非法分页参数按调用错误抛出。
    expect(() => listLibraryEntries(db, OWNER_A, { page: 0, pageSize: 2 })).toThrow()
    expect(() => listLibraryEntries(db, OWNER_A, { page: 1, pageSize: 0 })).toThrow()
  })

  it('owner 隔离：列表与筛选只看本 owner', () => {
    seedEntry({ name: '他人简历', ownerLocalId: OWNER_B })
    updateLibraryEntryMetadata(
      db,
      OWNER_B,
      findByOwnerAndHash(db, OWNER_B, 'hash-他人简历')[0]!.entryId,
      { tags: ['个人信息'] }
    )
    const own = listLibraryEntries(db, OWNER_A, { tag: '个人信息' })
    expect(own.total).toBe(2)
    expect(own.items.every((entry) => entry.name !== '他人简历')).toBe(true)
    expect(listLibraryEntries(db, OWNER_B, { tag: '个人信息' }).total).toBe(1)
  })
})

describe('removeLibraryEntryInTransaction', () => {
  it('删除成功：行与关联标签行消失且返回被删条目', async () => {
    const stored = seedEntry({ name: '本科成绩单' })
    updateLibraryEntryMetadata(db, OWNER_A, stored.entryId, { tags: ['成绩'] })

    const removed = await removeLibraryEntryInTransaction(db, OWNER_A, stored.entryId, async () => {
      // 模拟物理副本清理成功
    })
    expect(removed?.entryId).toBe(stored.entryId)
    expect(getLibraryEntryById(db, OWNER_A, stored.entryId)).toBeNull()
    const links = db
      .prepare('SELECT * FROM library_entry_tag WHERE entry_id = ?')
      .all(stored.entryId)
    expect(links).toEqual([])
  })

  it('副本删除失败：整体回滚，条目与标签关联行保留，错误原样上抛', async () => {
    const stored = seedEntry({ name: '本科成绩单' })
    updateLibraryEntryMetadata(db, OWNER_A, stored.entryId, { tags: ['成绩'] })

    await expect(
      removeLibraryEntryInTransaction(db, OWNER_A, stored.entryId, async () => {
        throw new Error('injected cleanup failure')
      })
    ).rejects.toThrow('injected cleanup failure')

    // 回滚后条目仍在，标签关联行随外键恢复。
    const survived = getLibraryEntryById(db, OWNER_A, stored.entryId)
    expect(survived?.name).toBe('本科成绩单')
    expect(survived?.tags).toEqual(['成绩'])
    // 事务已干净结束，后续写入不受影响。
    expect(db.inTransaction).toBe(false)
  })

  it('不存在或不属于该 owner 时返回 null 且不触发副本删除', async () => {
    const stored = seedEntry({ name: '本科成绩单' })
    let copyHookCalls = 0
    expect(
      await removeLibraryEntryInTransaction(db, OWNER_B, stored.entryId, async () => {
        copyHookCalls += 1
      })
    ).toBeNull()
    expect(
      await removeLibraryEntryInTransaction(db, OWNER_A, 'missing', async () => undefined)
    ).toBeNull()
    expect(copyHookCalls).toBe(0)
    expect(getLibraryEntryById(db, OWNER_A, stored.entryId)).not.toBeNull()
  })
})
