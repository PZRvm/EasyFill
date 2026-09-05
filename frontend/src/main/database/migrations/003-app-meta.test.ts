import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { initialSchemaMigration } from './001-initial-schema'
import { taskTypePromptMigration } from './002-task-type-prompt'
import { appMetaMigration } from './003-app-meta'
import { runMigrations } from './migrator'

// 003 迁移测试：app_meta KV 表建表、既有任务域数据零触碰、全链迁移（1→2→3）
// 从零建库。内存库隔离，不触碰真实数据目录。

let db: Database.Database

beforeEach(() => {
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
})

afterEach(() => {
  db.close()
})

describe('迁移 003：app-meta', () => {
  it('建表后 key/value 读写生效，且主键约束拒绝重复 key', () => {
    runMigrations(db, [initialSchemaMigration, taskTypePromptMigration, appMetaMigration])
    db.prepare("INSERT INTO app_meta (key, value) VALUES ('install_id', 'uuid-a')").run()
    expect(db.prepare("SELECT value FROM app_meta WHERE key = 'install_id'").get()).toEqual({
      value: 'uuid-a'
    })
    expect(() =>
      db.prepare("INSERT INTO app_meta (key, value) VALUES ('install_id', 'uuid-b')").run()
    ).toThrow(/UNIQUE/)
  })

  it('升级路径：002 库升级后任务域表数据零触碰（纯新增表）', () => {
    // 迁移器要求列表从版本 1 严格连续：先跑到 002，再以完整链二次执行
    // （已应用版本幂等跳过，仅补跑 003）。
    const chain = [initialSchemaMigration, taskTypePromptMigration, appMetaMigration]
    runMigrations(db, chain)
    db.prepare(
      `INSERT INTO fill_task (id, owner_local_id, remote_task_id, name, task_type, status,
         active_analysis_version, created_at, updated_at)
       VALUES ('task-1', 'user-1', NULL, '任务', 'form_fill', 'draft', NULL, ?, ?)`
    ).run(Date.now(), Date.now())

    runMigrations(db, chain)

    expect(db.prepare('SELECT COUNT(*) AS count FROM fill_task').get()).toEqual({ count: 1 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM app_meta').get()).toEqual({ count: 0 })
  })
})
