import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { LibraryEntry } from '@shared/contracts/library'
import { fromStoredTime, nowStoredTime, toStoredTime, withTransaction } from '../index'

// library 三表仓储（library_entry / library_tag / library_entry_tag）：资料库条目的
// 写入、owner 隔离读取、同 owner 查重、参数化筛选与"副本清理成功才提交"的事务删除。
//
// 表职责（DDL 见 migrations/001-initial-schema.ts，语义见 database-design §2.12）：
// - 资料库表与任务表零外键、零 Join；storage_key 永不进入 Renderer DTO，
//   仅存在于本仓储导出的 Main 内部超集类型 StoredLibraryEntry；
// - content_hash 只用于完整性记录与重复提示（findByOwnerAndHash），不设唯一约束；
// - 标签名 owner 内唯一（UNIQUE(owner_local_id, name)），条目标签经
//   library_entry_tag 全量替换；单条目标签 ≤20 与字符约束由服务层复用契约 Schema 校验
//   （SQLite 无法用约束表达数量上限，DDL 注释已约定由步骤 7 服务层实现）。
//
// 映射决策：
// - 时间列 INTEGER（UTC 毫秒）↔ 契约 ISO 字符串，转换助手来自 database/index；
// - description 可空列 ↔ 契约可选字段（NULL 时不写键）；
// - 列表固定"最新在前"（created_at DESC, rowid DESC），与任务列表口径一致。

/** Main 内部条目超集：多携带 storageKey 供服务层定位物理副本，永不跨 IPC。 */
export type StoredLibraryEntry = LibraryEntry & { storageKey: string }

/** 新条目写入输入：拷贝期事实由 file-store 复制结果提供，条目不携带标签。 */
export interface LibraryEntryInsertInput {
  ownerLocalId: string
  name: string
  description?: string
  fileName: string
  extension: string
  mimeType: string
  sizeBytes: number
  contentHash: string
  storageKey: string
  createdAt?: string | number | Date
}

/** 元数据更新输入：name/description 部分更新，tags 全量替换。 */
export interface LibraryMetadataUpdate {
  name?: string
  description?: string
  tags?: string[]
}

/** 列表筛选参数：tag 精确匹配、keyword 名称包含（LIKE 转义）；分页可选。 */
export interface LibraryEntryFilter {
  tag?: string
  keyword?: string
  page?: number
  pageSize?: number
}

/** 列表返回形状：items 为当前页（或全量），total 恒为满足筛选的总数。 */
export interface LibraryListResult {
  items: StoredLibraryEntry[]
  total: number
}

/** library_entry 行形状：列名与 001-initial-schema 完全一致，仅作仓储内部映射用。 */
interface LibraryEntryRow {
  id: string
  owner_local_id: string
  name: string
  description: string | null
  file_name: string
  extension: string
  mime_type: string
  size_bytes: number
  content_hash: string
  storage_key: string
  created_at: number
  updated_at: number
}

/** 查询列清单：显式列出而非 SELECT *，避免列漂移时静默读到 undefined。 */
const ENTRY_COLUMNS = `id, owner_local_id, name, description, file_name, extension, mime_type,
  size_bytes, content_hash, storage_key, created_at, updated_at`

/**
 * 时间列异常为 NULL 时的兜底值：走 fromStoredTime(0) 保持与正常路径同一 +08:00
 * 格式（1970-01-01T08:00:00.000+08:00），不再输出 UTC Z 后缀的双格式。行时间列
 * 按 DDL 约束恒非空，兜底仅防御异常行，字段非空契约不变。
 */
const EPOCH_TIME_CST = fromStoredTime(0)!

/** join 查询（tag 筛选）用的带表前缀列清单：library_tag 存在同名列，必须消歧。 */
const ENTRY_COLUMNS_E = `e.id, e.owner_local_id, e.name, e.description, e.file_name, e.extension,
  e.mime_type, e.size_bytes, e.content_hash, e.storage_key, e.created_at, e.updated_at`

/** 行 → 契约 DTO + storageKey 超集；可选字段仅在列非空时写入键。 */
function toStoredEntry(row: LibraryEntryRow, tags: string[]): StoredLibraryEntry {
  const entry: StoredLibraryEntry = {
    entryId: row.id,
    name: row.name,
    tags,
    fileName: row.file_name,
    extension: row.extension,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    contentHash: row.content_hash,
    storageKey: row.storage_key,
    createdAt: fromStoredTime(row.created_at) ?? EPOCH_TIME_CST,
    updatedAt: fromStoredTime(row.updated_at) ?? EPOCH_TIME_CST
  }
  if (row.description !== null) entry.description = row.description
  return entry
}

/** 批量读取条目标签（按关联行写入序），一次查询覆盖列表页全部条目。 */
function loadEntryTags(db: Database.Database, entryIds: string[]): Map<string, string[]> {
  const tagsByEntry = new Map<string, string[]>()
  if (entryIds.length === 0) return tagsByEntry
  // IN 占位符按条目数生成；条目列表单页规模有限（契约 pageSize ≤20 或全量），无撑爆风险。
  const placeholders = entryIds.map(() => '?').join(', ')
  const rows = db
    .prepare(
      `SELECT et.entry_id AS entryId, t.name AS name
       FROM library_entry_tag et
       JOIN library_tag t ON t.id = et.tag_id
       WHERE et.entry_id IN (${placeholders})
       ORDER BY et.created_at ASC, et.rowid ASC`
    )
    .all(...entryIds) as { entryId: string; name: string }[]
  for (const row of rows) {
    const list = tagsByEntry.get(row.entryId) ?? []
    list.push(row.name)
    tagsByEntry.set(row.entryId, list)
  }
  return tagsByEntry
}

/** 插入一条资料库条目（拷贝期事实整体写入，条目创建时不带标签）。 */
export function insertLibraryEntry(
  db: Database.Database,
  input: LibraryEntryInsertInput
): StoredLibraryEntry {
  const id = randomUUID()
  const now = nowStoredTime()
  const createdAt = input.createdAt === undefined ? now : toStoredTime(input.createdAt)
  db.prepare(
    `INSERT INTO library_entry (
       id, owner_local_id, name, description, file_name, extension, mime_type, size_bytes,
       content_hash, storage_key, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.ownerLocalId,
    input.name,
    input.description ?? null,
    input.fileName,
    input.extension,
    input.mimeType,
    input.sizeBytes,
    input.contentHash,
    input.storageKey,
    createdAt,
    now
  )
  return toStoredEntry(
    {
      id,
      owner_local_id: input.ownerLocalId,
      name: input.name,
      description: input.description ?? null,
      file_name: input.fileName,
      extension: input.extension,
      mime_type: input.mimeType,
      size_bytes: input.sizeBytes,
      content_hash: input.contentHash,
      storage_key: input.storageKey,
      created_at: createdAt,
      updated_at: now
    },
    []
  )
}

/** owner 隔离读取单条条目；不存在或不属于该 owner 时返回 null（不泄露存在性）。 */
export function getLibraryEntryById(
  db: Database.Database,
  ownerLocalId: string,
  entryId: string
): StoredLibraryEntry | null {
  const row = db
    .prepare(`SELECT ${ENTRY_COLUMNS} FROM library_entry WHERE id = ? AND owner_local_id = ?`)
    .get(entryId, ownerLocalId) as LibraryEntryRow | undefined
  if (!row) return null
  return toStoredEntry(row, loadEntryTags(db, [entryId]).get(entryId) ?? [])
}

/**
 * 按 id 批量读取当前 owner 的条目【阶段 4 步骤 5 追加】：任务来源回链（libraryOrigin）
 * 的组装态查询——任务侧持有的 entryId 列表经一次 IN 查询对齐当前条目存在性，
 * 避免逐文件查询造成 N+1 放大。
 *
 * owner 隔离与 getLibraryEntryById 同口径：他 owner 的 id 视同不存在（不泄露存在性）。
 * 返回 entryId → 条目映射；调用方负责入参去重（重复 id 映射天然幂等）。
 * tags 固定为空数组：回链消费方只读 name/存在性，不触发标签 join 的额外查询。
 */
export function getLibraryEntriesByIds(
  db: Database.Database,
  ownerLocalId: string,
  entryIds: readonly string[]
): Map<string, StoredLibraryEntry> {
  const entriesById = new Map<string, StoredLibraryEntry>()
  const uniqueIds = [...new Set(entryIds)]
  if (uniqueIds.length === 0) return entriesById
  const placeholders = uniqueIds.map(() => '?').join(', ')
  const rows = db
    .prepare(
      `SELECT ${ENTRY_COLUMNS} FROM library_entry
       WHERE owner_local_id = ? AND id IN (${placeholders})`
    )
    .all(ownerLocalId, ...uniqueIds) as LibraryEntryRow[]
  for (const row of rows) {
    entriesById.set(row.id, toStoredEntry(row, []))
  }
  return entriesById
}

/** 同 owner 同内容 Hash 查重（重复提示依据）；跨 owner 的相同内容不算重复。 */
export function findByOwnerAndHash(
  db: Database.Database,
  ownerLocalId: string,
  contentHash: string
): StoredLibraryEntry[] {
  const rows = db
    .prepare(
      `SELECT ${ENTRY_COLUMNS} FROM library_entry
       WHERE owner_local_id = ? AND content_hash = ?
       ORDER BY created_at ASC, rowid ASC`
    )
    .all(ownerLocalId, contentHash) as LibraryEntryRow[]
  const tagsByEntry = loadEntryTags(
    db,
    rows.map((row) => row.id)
  )
  return rows.map((row) => toStoredEntry(row, tagsByEntry.get(row.id) ?? []))
}

// LIKE 关键字转义：把用户输入中的 %、_、\ 逐个加反斜杠前缀，配合 ESCAPE '\' 使用，
// 保证关键字按字面量匹配（搜索"100%"不会变成任意字符通配）。
function escapeLikeKeyword(keyword: string): string {
  return keyword.replace(/[\\%_]/g, (char) => `\\${char}`)
}

/**
 * owner 隔离的参数化列表：
 * - tag：经 library_entry_tag + library_tag join 精确匹配（同名标签按 owner 域隔离）；
 * - keyword：对 name 做 LIKE 包含匹配，%/_/\ 已转义（SQLite LIKE 对 ASCII 不区分大小写，
 *   与旧内存实现 toLowerCase().includes 的行为在 ASCII 名称上等价）；
 * - 提供page/pageSize 时返回对应 LIMIT/OFFSET 页并给出全量 total；
 *   省略分页参数时返回全部匹配（total = items.length），供步骤 8 之前的调用方使用。
 */
export function listLibraryEntries(
  db: Database.Database,
  ownerLocalId: string,
  filter: LibraryEntryFilter = {}
): LibraryListResult {
  const conditions: string[] = ['e.owner_local_id = ?']
  const params: (string | number)[] = [ownerLocalId]
  const tagJoins =
    'JOIN library_entry_tag et ON et.entry_id = e.id ' +
    'JOIN library_tag t ON t.id = et.tag_id AND t.owner_local_id = e.owner_local_id'
  if (filter.tag !== undefined && filter.tag !== '') {
    conditions.push('t.name = ?')
    params.push(filter.tag)
  }
  if (filter.keyword !== undefined && filter.keyword !== '') {
    conditions.push("e.name LIKE ? ESCAPE '\\'")
    params.push(`%${escapeLikeKeyword(filter.keyword)}%`)
  }
  const where = `WHERE ${conditions.join(' AND ')}`
  const joins = filter.tag !== undefined && filter.tag !== '' ? tagJoins : ''
  const orderBy = 'ORDER BY e.created_at DESC, e.rowid DESC'

  const total = (
    db
      .prepare(`SELECT COUNT(DISTINCT e.id) AS count FROM library_entry e ${joins} ${where}`)
      .get(...params) as { count: number }
  ).count

  let items: LibraryEntryRow[]
  if (filter.page !== undefined && filter.pageSize !== undefined) {
    // 分页参数属内部约定：page 从 1 起、pageSize 至少 1，越界形态按调用错误抛出。
    if (!Number.isInteger(filter.page) || filter.page < 1) {
      throw new Error(`非法分页页码：${filter.page}`)
    }
    if (!Number.isInteger(filter.pageSize) || filter.pageSize < 1) {
      throw new Error(`非法分页大小：${filter.pageSize}`)
    }
    items = db
      .prepare(
        `SELECT DISTINCT ${ENTRY_COLUMNS_E}
         FROM library_entry e ${joins} ${where} ${orderBy}
         LIMIT ? OFFSET ?`
      )
      .all(...params, filter.pageSize, (filter.page - 1) * filter.pageSize) as LibraryEntryRow[]
  } else {
    items = db
      .prepare(
        `SELECT DISTINCT ${ENTRY_COLUMNS_E} FROM library_entry e ${joins} ${where} ${orderBy}`
      )
      .all(...params) as LibraryEntryRow[]
  }

  const tagsByEntry = loadEntryTags(
    db,
    items.map((row) => row.id)
  )
  return {
    items: items.map((row) => toStoredEntry(row, tagsByEntry.get(row.id) ?? [])),
    total
  }
}

/**
 * 更新条目元数据：name/description 部分更新，tags 全量替换
 * （旧关联行整体删除后按 upsert 复用/新建 library_tag 再重建 library_entry_tag）。
 * 标签数量 ≤20 与字符约束由服务层先行校验；owner 内标签重名复用同一行，
 * 条目级重复标签（UNIQUE(entry_id, tag_id)）由数据库约束拒绝。
 * 条目不存在或 owner 不符时返回 null。
 */
export function updateLibraryEntryMetadata(
  db: Database.Database,
  ownerLocalId: string,
  entryId: string,
  update: LibraryMetadataUpdate
): StoredLibraryEntry | null {
  const existing = getLibraryEntryById(db, ownerLocalId, entryId)
  if (!existing) return null

  const now = nowStoredTime()
  withTransaction(db, () => {
    if (update.name !== undefined || update.description !== undefined) {
      db.prepare(
        `UPDATE library_entry SET name = ?, description = ?, updated_at = ?
         WHERE id = ? AND owner_local_id = ?`
      ).run(
        update.name ?? existing.name,
        update.description ?? existing.description ?? null,
        now,
        entryId,
        ownerLocalId
      )
    }
    if (update.tags !== undefined) {
      // 全量替换：先撤销旧关联，再逐个 upsert 标签并重建关联（updated_at 一并刷新）。
      db.prepare('DELETE FROM library_entry_tag WHERE entry_id = ?').run(entryId)
      const upsertTag = db.prepare(
        `INSERT INTO library_tag (id, owner_local_id, name, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(owner_local_id, name) DO NOTHING`
      )
      const findTagId = db.prepare(
        'SELECT id FROM library_tag WHERE owner_local_id = ? AND name = ?'
      )
      const linkTag = db.prepare(
        'INSERT INTO library_entry_tag (entry_id, tag_id, created_at) VALUES (?, ?, ?)'
      )
      for (const name of update.tags) {
        upsertTag.run(randomUUID(), ownerLocalId, name, now)
        const tagId = (findTagId.get(ownerLocalId, name) as { id: string }).id
        linkTag.run(entryId, tagId, now)
      }
      if (update.name === undefined && update.description === undefined) {
        // 仅改标签也要刷新 updated_at，保证"编辑即更新时间"契约。
        db.prepare('UPDATE library_entry SET updated_at = ? WHERE id = ?').run(now, entryId)
      }
    }
  })

  const refreshed = getLibraryEntryById(db, ownerLocalId, entryId)
  // 事务内刚写入成功，读回不可能为空；防御分支只为类型收窄。
  if (!refreshed) throw new Error(`条目更新后读回失败：${entryId}`)
  return refreshed
}

/**
 * 事务删除条目行（entry_tag 关联行经 ON DELETE CASCADE 级联清理）。
 *
 * 分层约定：物理副本的清理由服务层在调用本函数**之前**完成——文件系统操作
 * 不得夹在数据库事务的 BEGIN/COMMIT 之间，否则 await 期间同连接的其他写会
 * 经保存点被卷进未提交事务（ROLLBACK 时"已成功"的写入消失），写锁也会跨
 * IO 持有（其他连接排队吃满 busy_timeout）。对外语义仍满足 database-design
 * §2.12"副本删除成功后才提交"：调用方先物化清理副本，再提交行删除。
 *
 * 条目不存在或 owner 不符时返回 null。
 */
export function deleteLibraryEntry(
  db: Database.Database,
  ownerLocalId: string,
  entryId: string
): StoredLibraryEntry | null {
  const existing = getLibraryEntryById(db, ownerLocalId, entryId)
  if (!existing) return null
  withTransaction(db, () => {
    db.prepare('DELETE FROM library_entry WHERE id = ? AND owner_local_id = ?').run(
      entryId,
      ownerLocalId
    )
  })
  return existing
}
