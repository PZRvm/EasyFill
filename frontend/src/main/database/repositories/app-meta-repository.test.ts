import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appMetaMigration } from '../migrations/003-app-meta'
import { initialSchemaMigration } from '../migrations/001-initial-schema'
import { taskTypePromptMigration } from '../migrations/002-task-type-prompt'
import { runMigrations } from '../migrations/migrator'
import { getOrCreateInstallId } from './app-meta-repository'

// 安装标识仓储测试：首读创建、幂等稳定、UUID 形态。内存库隔离。

let db: Database.Database

beforeEach(() => {
  db = new Database(':memory:')
  runMigrations(db, [initialSchemaMigration, taskTypePromptMigration, appMetaMigration])
})

afterEach(() => {
  db.close()
})

describe('getOrCreateInstallId', () => {
  it('首读创建随机 UUID，同库重复读取返回同一值', () => {
    const first = getOrCreateInstallId(db)
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(getOrCreateInstallId(db)).toBe(first)
    expect(getOrCreateInstallId(db)).toBe(first)
  })

  it('不同库（不同安装）标识互不相同：跨安装 client_task_id 天然隔离', () => {
    const other = new Database(':memory:')
    try {
      runMigrations(other, [initialSchemaMigration, taskTypePromptMigration, appMetaMigration])
      expect(getOrCreateInstallId(other)).not.toBe(getOrCreateInstallId(db))
    } finally {
      other.close()
    }
  })
})
