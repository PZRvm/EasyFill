import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { initialSchemaMigration } from './001-initial-schema'
import { taskTypePromptMigration } from './002-task-type-prompt'
import { appMetaMigration } from './003-app-meta'
import { versionReasonMigration } from './004-version-reason'
import { runMigrations } from './migrator'

// 004 迁移测试：analysis_version 增加可空 reason 列——列存在可写可读、既有行
// 读回 NULL（不伪造历史说明）、全链迁移（1→2→3→4）从零建库。内存库隔离，
// 不触碰真实数据目录。

let db: Database.Database

beforeEach(() => {
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
})

afterEach(() => {
  db.close()
})

/** 建一条最小可用的版本行（reason 之外列全空/退役占位），仅作迁移列读写载体。 */
function insertMinimalVersion(id: string): void {
  db.prepare(
    `INSERT INTO analysis_version (id, task_id, version, file_set_hash, provider_id, model_id,
       adapter_version, capability_version, context_limit, estimated_input, reserved_output,
       safety_margin, budget_status, output_schema_version, status, created_at)
     VALUES (?, 'task-1', 1, 'hash', 'provider', 'model', 'adapter', '', 0, 0, 0, 0,
       'unknown', 'v1', 'prepared', ?)`
  ).run(id, Date.now())
}

describe('迁移 004：version-reason', () => {
  it('reason 列可写可读，NULL 与非 NULL 均如实落库', () => {
    runMigrations(db, [
      initialSchemaMigration,
      taskTypePromptMigration,
      appMetaMigration,
      versionReasonMigration
    ])
    db.prepare(
      `INSERT INTO fill_task (id, owner_local_id, remote_task_id, name, task_type, status,
         active_analysis_version, created_at, updated_at)
       VALUES ('task-1', 'user-1', NULL, '任务', 'form_fill', 'draft', NULL, ?, ?)`
    ).run(Date.now(), Date.now())
    insertMinimalVersion('version-with-reason')
    db.prepare('UPDATE analysis_version SET reason = ? WHERE id = ?').run(
      '创建任务草稿',
      'version-with-reason'
    )

    expect(
      db.prepare('SELECT reason FROM analysis_version WHERE id = ?').get('version-with-reason')
    ).toEqual({ reason: '创建任务草稿' })
  })

  it('升级路径：003 库既有版本行迁移后 reason 读回 NULL，其余列零触碰', () => {
    // 迁移器要求列表从版本 1 严格连续：先跑到 003 写入既有行，再以完整链二次执行
    // （已应用版本幂等跳过，仅补跑 004 的 ADD COLUMN）。
    const chain = [
      initialSchemaMigration,
      taskTypePromptMigration,
      appMetaMigration,
      versionReasonMigration
    ]
    runMigrations(db, chain.slice(0, 3))
    db.prepare(
      `INSERT INTO fill_task (id, owner_local_id, remote_task_id, name, task_type, status,
         active_analysis_version, created_at, updated_at)
       VALUES ('task-1', 'user-1', NULL, '任务', 'form_fill', 'draft', NULL, ?, ?)`
    ).run(Date.now(), Date.now())
    insertMinimalVersion('legacy-version')
    const before = db.prepare('SELECT * FROM analysis_version').get()

    runMigrations(db, chain)

    const after = db.prepare('SELECT * FROM analysis_version').get() as Record<string, unknown>
    expect(after.reason).toBeNull()
    // ADD COLUMN 不改写既有行：除新增列外整行逐列一致。
    delete (before as Record<string, unknown>).reason
    delete after.reason
    expect(after).toEqual(before)
  })
})
