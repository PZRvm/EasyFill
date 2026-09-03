import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { initialSchemaMigration } from './001-initial-schema'
import { taskTypePromptMigration } from './002-task-type-prompt'
import { runMigrations } from './migrator'
import type { Migration } from './migrator'

// 002 迁移测试：v1 种子数据无损升级、新约束生效、幂等、失败回滚与全新库链式建库。
// 全部使用内存库（迁移含 DROP/ALTER，内存库隔离风险且不触碰真实数据目录）。

const NOW = Date.parse('2026-09-02T03:00:00.000Z')
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

let db: Database.Database

beforeEach(() => {
  db = new Database(':memory:')
  // 与生产连接一致：外键强制开启，验证迁移器外键窗口的关-恢复闭环。
  db.pragma('foreign_keys = ON')
  runMigrations(db, [initialSchemaMigration])
})

afterEach(() => {
  db.close()
})

// ---------- v1 种子数据（列形态与 001 完全一致，不含 002 的新列）----------

function seedV1Data(): void {
  db.prepare(
    `INSERT INTO fill_task (id, owner_local_id, remote_task_id, name, status,
       active_analysis_version, created_at, updated_at, completed_at, error_code,
       error_message, presentation_json)
     VALUES ('task-1', 'user-1', 'remote-9', '奖学金申请', 'completed', 2, ?, ?, ?, NULL, NULL, ?)`
  ).run(NOW, NOW + 1000, NOW + 2000, '{"progress":100,"steps":[]}')

  db.prepare(
    `INSERT INTO task_file (id, task_id, role, source_id, name, extension, mime_type,
       size_bytes, content_hash, path_ref, status, created_at, updated_at)
     VALUES ('file-1', 'task-1', 'source', 'S-01', '个人信息.xlsx', '.xlsx', ?, 1024,
       'hash-file-1', 'tasks/task-1/files/file-1.xlsx', 'ready', ?, ?)`
  ).run(XLSX_MIME, NOW, NOW)

  db.prepare(
    `INSERT INTO analysis_version (id, task_id, version, file_set_hash, provider_id, model_id,
       adapter_version, capability_version, context_limit, estimated_input, reserved_output,
       safety_margin, budget_status, budget_context_json, output_schema_version, request_id,
       started_at, finished_at, status, created_at)
     VALUES ('version-1', 'task-1', 1, 'fileset-aaa', 'provider-mock', 'model-mock', '1.0.0',
       'cap-1', 128000, 24000, 8000, 2000, 'fits', NULL, 'schema-1', 'req-1', ?, ?, 'succeeded', ?)`
  ).run(NOW, NOW + 500, NOW)

  db.prepare(
    `INSERT INTO analysis_version (id, task_id, version, file_set_hash, provider_id, model_id,
       adapter_version, capability_version, context_limit, estimated_input, reserved_output,
       safety_margin, budget_status, budget_context_json, output_schema_version, request_id,
       started_at, finished_at, status, created_at)
     VALUES ('version-2', 'task-1', 2, 'fileset-bbb', 'provider-mock', 'model-mock', '1.0.0',
       'cap-1', 128000, 26000, 8000, 2000, 'fits', NULL, 'schema-1', 'req-2', ?, ?, 'succeeded', ?)`
  ).run(NOW, NOW + 900, NOW + 400)

  const insertArtifact = db.prepare(
    `INSERT INTO task_artifact (id, task_id, analysis_version_id, artifact_type, artifact_version,
       file_name, path_ref, content_hash, created_at)
     VALUES (?, 'task-1', 'version-1', ?, ?, ?, ?, ?, ?)`
  )
  insertArtifact.run(
    'artifact-1',
    'original_excel',
    1,
    '奖学金申请.xlsx',
    'tasks/task-1/a1',
    'hash-a1',
    NOW
  )
  insertArtifact.run(
    'artifact-2',
    'output_excel',
    1,
    '奖学金申请_已填写.xlsx',
    'tasks/task-1/a2',
    'hash-a2',
    NOW + 100
  )
  insertArtifact.run(
    'artifact-3',
    'report',
    1,
    '分析报告.json',
    'tasks/task-1/a3',
    'hash-a3',
    NOW + 200
  )
}

/** 取指定连接的表列名（主连接与全新库用例的独立连接共用）。 */
function columnNames(connection: Database.Database, table: string): string[] {
  return (connection.pragma(`table_info(${table})`) as { name: string }[]).map(
    (column) => column.name
  )
}

function countRows(table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count
}
describe('002 迁移：v1 数据无损升级', () => {
  it('种子数据（任务+文件+版本+产物）迁移后全量保留，task_type 回填 form_fill、prompt 为 NULL', () => {
    seedV1Data()
    runMigrations(db, [initialSchemaMigration, taskTypePromptMigration])

    // fill_task：既有列逐字段保留 + task_type 回填缺省值。
    const task = db
      .prepare(
        `SELECT id, owner_local_id, remote_task_id, name, task_type, status,
           active_analysis_version, created_at, updated_at, completed_at, error_code,
           error_message, presentation_json
         FROM fill_task WHERE id = 'task-1'`
      )
      .get() as Record<string, unknown>
    expect(task).toEqual({
      id: 'task-1',
      owner_local_id: 'user-1',
      remote_task_id: 'remote-9',
      name: '奖学金申请',
      task_type: 'form_fill',
      status: 'completed',
      active_analysis_version: 2,
      created_at: NOW,
      updated_at: NOW + 1000,
      completed_at: NOW + 2000,
      error_code: null,
      error_message: null,
      presentation_json: '{"progress":100,"steps":[]}'
    })

    // 子表数据全量保留（外键窗口内 DROP 父表未级联清空任何子表）。
    expect(countRows('task_file')).toBe(1)
    expect(countRows('analysis_version')).toBe(2)
    expect(countRows('task_artifact')).toBe(3)

    // analysis_version：既有事实保留 + prompt 为 NULL（未填写）。
    const versions = db
      .prepare(
        'SELECT id, version, file_set_hash, status, prompt FROM analysis_version ORDER BY version'
      )
      .all() as {
      id: string
      version: number
      file_set_hash: string
      status: string
      prompt: string | null
    }[]
    expect(versions).toEqual([
      {
        id: 'version-1',
        version: 1,
        file_set_hash: 'fileset-aaa',
        status: 'succeeded',
        prompt: null
      },
      {
        id: 'version-2',
        version: 2,
        file_set_hash: 'fileset-bbb',
        status: 'succeeded',
        prompt: null
      }
    ])

    // 产物类型事实原样保留，且重建后外键关系仍然有效（迁移内已做 foreign_key_check 断言）。
    const types = (
      db.prepare('SELECT artifact_type FROM task_artifact ORDER BY created_at, rowid').all() as {
        artifact_type: string
      }[]
    ).map((row) => row.artifact_type)
    expect(types).toEqual(['original_excel', 'output_excel', 'report'])
    expect(db.pragma('foreign_key_check')).toEqual([])

    // 迁移结束后外键强制恢复为开启状态（进入迁移前为 ON）。
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1)

    // 版本登记：001 与 002 各一行。
    const registered = db
      .prepare('SELECT version, name FROM schema_version ORDER BY version')
      .all() as { version: number; name: string }[]
    expect(registered).toEqual([
      { version: 1, name: 'initial-schema' },
      { version: 2, name: 'task-type-prompt' }
    ])
  })

  it('task_type 的 CHECK 与 DEFAULT 生效：缺省 form_fill，接受 generate，拒绝非法值', () => {
    runMigrations(db, [initialSchemaMigration, taskTypePromptMigration])

    // 省略 task_type 的插入落列默认值。
    db.prepare(
      `INSERT INTO fill_task (id, owner_local_id, name, status, created_at, updated_at)
       VALUES ('task-default', 'user-1', '缺省类型任务', 'draft', ?, ?)`
    ).run(NOW, NOW)
    expect(
      (
        db.prepare("SELECT task_type FROM fill_task WHERE id = 'task-default'").get() as {
          task_type: string
        }
      ).task_type
    ).toBe('form_fill')

    db.prepare(
      `INSERT INTO fill_task (id, owner_local_id, name, task_type, status, created_at, updated_at)
       VALUES ('task-generate', 'user-1', '生成任务', 'generate', 'draft', ?, ?)`
    ).run(NOW, NOW)

    expect(() =>
      db
        .prepare(
          `INSERT INTO fill_task (id, owner_local_id, name, task_type, status, created_at, updated_at)
         VALUES ('task-bad', 'user-1', '非法类型', 'unknown', 'draft', ?, ?)`
        )
        .run(NOW, NOW)
    ).toThrow(/CHECK constraint failed/)
  })
})

describe('002 迁移：task_artifact 约束', () => {
  beforeEach(() => {
    runMigrations(db, [initialSchemaMigration, taskTypePromptMigration])
    db.prepare(
      `INSERT INTO fill_task (id, owner_local_id, name, status, created_at, updated_at)
       VALUES ('task-1', 'user-1', '产物任务', 'draft', ?, ?)`
    ).run(NOW, NOW)
    db.prepare(
      `INSERT INTO analysis_version (id, task_id, version, file_set_hash, provider_id, model_id,
         adapter_version, capability_version, context_limit, estimated_input, reserved_output,
         safety_margin, budget_status, output_schema_version, status, created_at)
       VALUES ('version-1', 'task-1', 1, 'fileset-aaa', 'p', 'm', '1', '1', 1, 1, 1, 1,
         'fits', 'schema-1', 'succeeded', ?)`
    ).run(NOW)
  })

  it("CHECK 接受 'markdown'（生成任务产物），拒绝清单外非法值", () => {
    const insert = db.prepare(
      `INSERT INTO task_artifact (id, task_id, analysis_version_id, artifact_type, artifact_version,
         file_name, path_ref, content_hash, created_at)
       VALUES (?, 'task-1', 'version-1', ?, 1, ?, ?, ?, ?)`
    )
    expect(() =>
      insert.run('artifact-md', 'markdown', '生成结果.md', 'tasks/task-1/md', 'hash-md', NOW)
    ).not.toThrow()
    expect(() =>
      insert.run('artifact-pdf', 'pdf', 'a.pdf', 'tasks/task-1/pdf', 'hash-pdf', NOW)
    ).toThrow(/CHECK constraint failed/)
  })

  it('原 UNIQUE(task_id, artifact_type, artifact_version) 约束与 idx_task_artifact_task 索引保留', () => {
    const insert = db.prepare(
      `INSERT INTO task_artifact (id, task_id, analysis_version_id, artifact_type, artifact_version,
         file_name, path_ref, content_hash, created_at)
       VALUES (?, 'task-1', 'version-1', 'markdown', ?, '生成结果.md', ?, 'hash', ?)`
    )
    insert.run('artifact-md-1', 1, 'tasks/task-1/md1', NOW)
    // 同 (task, markdown, version) 重复登记被唯一约束拒绝；递增版本允许追加。
    expect(() => insert.run('artifact-md-2', 1, 'tasks/task-1/md2', NOW)).toThrow(
      /UNIQUE constraint failed/
    )
    expect(() => insert.run('artifact-md-3', 2, 'tasks/task-1/md3', NOW)).not.toThrow()

    const index = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get('idx_task_artifact_task') as { name: string; sql: string }
    expect(index.name).toBe('idx_task_artifact_task')
    expect(index.sql).toContain('task_artifact')
  })
})

describe('002 迁移：幂等与回滚', () => {
  it('runMigrations 二次执行幂等跳过：不重复迁移、不改动数据', () => {
    seedV1Data()
    const before = runMigrations(db, [initialSchemaMigration, taskTypePromptMigration])
    expect(before).toBe(1)

    const after = runMigrations(db, [initialSchemaMigration, taskTypePromptMigration])
    expect(after).toBe(2)
    expect(
      (db.prepare('SELECT COUNT(*) AS count FROM schema_version').get() as { count: number }).count
    ).toBe(2)
    // 数据与结构都保持稳定：task_type 回填值不因重复执行被改写。
    expect(
      (
        db.prepare("SELECT task_type FROM fill_task WHERE id = 'task-1'").get() as {
          task_type: string
        }
      ).task_type
    ).toBe('form_fill')
    expect(countRows('task_artifact')).toBe(3)
  })

  it('模拟迁移后置失败：库回滚到 v1 状态（结构、数据与版本登记全部还原）', () => {
    seedV1Data()
    // 先执行真实 002 的全部工作再抛错：证明重建本身在 ROLLBACK 面前完全可逆。
    // 列表以 failing 迁移占据版本 2（不与真实 002 并列，保持版本号严格连续）。
    const failing002: Migration = {
      version: 2,
      name: 'task-type-prompt-failing',
      up: (connection) => {
        taskTypePromptMigration.up(connection)
        throw new Error('模拟 002 迁移后置失败')
      }
    }
    expect(() => runMigrations(db, [initialSchemaMigration, failing002])).toThrow(
      '模拟 002 迁移后置失败'
    )

    // 版本登记回到 v1，002 的登记被回滚丢弃。
    expect(
      (
        db.prepare('SELECT MAX(version) AS version FROM schema_version').get() as {
          version: number
        }
      ).version
    ).toBe(1)

    // 结构回到 v1：新列不存在、临时表无残留。
    expect(columnNames(db, 'fill_task')).not.toContain('task_type')
    expect(columnNames(db, 'analysis_version')).not.toContain('prompt')
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((row) => row.name)
    expect(tables).not.toContain('fill_task_v2')
    expect(tables).not.toContain('task_artifact_v2')

    // 种子数据一字不丢。
    expect(countRows('fill_task')).toBe(1)
    expect(countRows('task_file')).toBe(1)
    expect(countRows('analysis_version')).toBe(2)
    expect(countRows('task_artifact')).toBe(3)

    // 约束回到 v1 口径：markdown 被 CHECK 拒绝；失败后外键设置恢复原值。
    db.prepare(
      `INSERT INTO fill_task (id, owner_local_id, name, status, created_at, updated_at)
       VALUES ('task-2', 'user-1', '回滚验证任务', 'draft', ?, ?)`
    ).run(NOW, NOW)
    expect(() =>
      db
        .prepare(
          `INSERT INTO task_artifact (id, task_id, analysis_version_id, artifact_type,
           artifact_version, file_name, path_ref, content_hash, created_at)
         VALUES ('artifact-md', 'task-2', 'version-1', 'markdown', 1, 'x.md', 'x', 'hash', ?)`
        )
        .run(NOW)
    ).toThrow(/CHECK constraint failed/)
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
  })
})

describe('002 迁移：全新库链式建库', () => {
  it('全新库 001+002 一次执行到 v2：三处结构演进同时就位', () => {
    const fresh = new Database(':memory:')
    try {
      fresh.pragma('foreign_keys = ON')
      const before = runMigrations(fresh, [initialSchemaMigration, taskTypePromptMigration])
      expect(before).toBe(0)

      expect(
        (
          fresh.prepare('SELECT MAX(version) AS version FROM schema_version').get() as {
            version: number
          }
        ).version
      ).toBe(2)
      expect(columnNames(fresh, 'fill_task')).toContain('task_type')
      expect(columnNames(fresh, 'analysis_version')).toContain('prompt')
      // 全新库的外键窗口同样正确恢复。
      expect(fresh.pragma('foreign_keys', { simple: true })).toBe(1)
      expect(fresh.pragma('foreign_key_check')).toEqual([])
    } finally {
      fresh.close()
    }
  })
})
