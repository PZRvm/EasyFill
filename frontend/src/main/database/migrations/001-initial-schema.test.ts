import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../index'
import type Database from 'better-sqlite3'

// 初始 Schema 约束测试：全部约束以 SQLite 异常（唯一/CHECK/外键冲突）为断言，
// 证明规则由数据库层强制而不是应用层预检查；测试库位于操作系统临时目录。

const NOW = Date.parse('2026-09-02T03:00:00.000Z')

let tempDir: string
let db: Database.Database

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'easyfill-schema-test-'))
  db = openDatabase(join(tempDir, 'easyfill.db'))
})

afterEach(() => {
  db.close()
  rmSync(tempDir, { recursive: true, force: true })
})

// 断言 callable 触发指定扩展码的 SQLite 约束异常（better-sqlite3 的 SqliteError.code）。
function expectSqliteError(fn: () => unknown, code: string): void {
  let thrown: unknown
  try {
    fn()
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(Error)
  expect((thrown as { code?: string }).code).toBe(code)
}

function insert(table: string, record: Record<string, string | number | null>): void {
  const columns = Object.keys(record)
  const placeholders = columns.map(() => '?').join(', ')
  db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`).run(
    ...columns.map((column) => record[column])
  )
}

function insertTask(id: string, owner = 'user-mock-001'): void {
  insert('fill_task', {
    id,
    owner_local_id: owner,
    name: `任务 ${id}`,
    status: 'draft',
    created_at: NOW,
    updated_at: NOW
  })
}

function insertTaskFile(
  id: string,
  taskId: string,
  role: 'target_workbook' | 'source',
  sourceId: string | null
): void {
  insert('task_file', {
    id,
    task_id: taskId,
    role,
    source_id: sourceId,
    name: `${id}.xlsx`,
    extension: '.xlsx',
    mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    size_bytes: 1024,
    content_hash: `hash-${id}`,
    path_ref: `tasks/${taskId}/${id}.xlsx`,
    status: 'ready',
    created_at: NOW,
    updated_at: NOW
  })
}

function insertAnalysisVersion(id: string, taskId: string, version: number): void {
  insert('analysis_version', {
    id,
    task_id: taskId,
    version,
    file_set_hash: `fsh-${id}`,
    provider_id: 'provider-a',
    model_id: 'model-a',
    adapter_version: '1.0.0',
    capability_version: '1.0.0',
    context_limit: 100000,
    estimated_input: 1000,
    reserved_output: 2000,
    safety_margin: 500,
    budget_status: 'fits',
    output_schema_version: '1.0.0',
    status: 'prepared',
    created_at: NOW
  })
}

function insertFieldDecision(id: string, versionId: string, fieldId: string): void {
  insert('field_decision', {
    id,
    analysis_version_id: versionId,
    field_id: fieldId,
    label: `字段 ${fieldId}`,
    required: 1,
    status: 'Confirmed',
    requires_review: 0,
    created_at: NOW,
    updated_at: NOW
  })
}

function insertEntry(id: string, storageKey: string, owner = 'user-mock-001'): void {
  insert('library_entry', {
    id,
    owner_local_id: owner,
    name: `条目 ${id}`,
    file_name: `${id}.pdf`,
    extension: '.pdf',
    mime_type: 'application/pdf',
    size_bytes: 2048,
    content_hash: `hash-${id}`,
    storage_key: storageKey,
    created_at: NOW,
    updated_at: NOW
  })
}

function insertTag(id: string, name: string, owner = 'user-mock-001'): void {
  insert('library_tag', { id, owner_local_id: owner, name, created_at: NOW })
}

describe('初始 Schema 结构', () => {
  it('恰好创建 16 张业务表（不含 sqlite 内部表与 schema_version；经 openDatabase 全链迁移）', () => {
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
        name: string
      }[]
    )
      .map((row) => row.name)
      .filter((name) => !name.startsWith('sqlite_') && name !== 'schema_version')

    expect(tables).toEqual([
      'analysis_version',
      'app_meta',
      'field_candidate',
      'field_decision',
      'fill_task',
      'form_field',
      'form_schema',
      'library_entry',
      'library_entry_tag',
      'library_tag',
      'source_reference',
      'task_artifact',
      'task_event',
      'task_file',
      'user_action',
      'validation_issue'
    ])
  })

  it('连接上外键强制处于开启状态', () => {
    // 外键是连接级开关，openDatabase 每次打开都必须显式开启。
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
  })
})

describe('task_file 约束', () => {
  beforeEach(() => {
    insertTask('task-1')
    insertTask('task-2')
  })

  it('每个任务只能有一个目标表：第二个目标表被部分唯一索引拒绝', () => {
    insertTaskFile('file-target-1', 'task-1', 'target_workbook', null)
    expectSqliteError(
      () => insertTaskFile('file-target-2', 'task-1', 'target_workbook', null),
      'SQLITE_CONSTRAINT_UNIQUE'
    )
    // 其他任务的目标表不受影响。
    insertTaskFile('file-target-3', 'task-2', 'target_workbook', null)
  })

  it('source_id 在任务内唯一，跨任务允许同号且互不引用', () => {
    insertTaskFile('file-source-1', 'task-1', 'source', 'src-1')
    insertTaskFile('file-source-2', 'task-2', 'source', 'src-1')
    expectSqliteError(
      () => insertTaskFile('file-source-3', 'task-1', 'source', 'src-1'),
      'SQLITE_CONSTRAINT_UNIQUE'
    )
  })

  it('role 与 source_id 一致性由 CHECK 约束强制', () => {
    // 目标表携带 source_id、来源文件缺失 source_id 都必须被数据库拒绝。
    expectSqliteError(
      () => insertTaskFile('file-bad-1', 'task-1', 'target_workbook', 'src-1'),
      'SQLITE_CONSTRAINT_CHECK'
    )
    expectSqliteError(
      () => insertTaskFile('file-bad-2', 'task-1', 'source', null),
      'SQLITE_CONSTRAINT_CHECK'
    )
  })

  it('引用不存在任务的文件被外键拒绝', () => {
    expectSqliteError(
      () => insertTaskFile('file-orphan', 'task-missing', 'source', 'src-1'),
      'SQLITE_CONSTRAINT_FOREIGNKEY'
    )
  })
})

describe('analysis_version 与字段决策约束', () => {
  it('同一任务的版本号唯一，重复版本被拒绝', () => {
    insertTask('task-1')
    insertAnalysisVersion('ver-1', 'task-1', 1)
    expectSqliteError(() => insertAnalysisVersion('ver-2', 'task-1', 1), 'SQLITE_CONSTRAINT_UNIQUE')
    insertAnalysisVersion('ver-3', 'task-1', 2)
  })

  it('同一分析版本内重复字段决策被拒绝，不同版本允许同字段', () => {
    insertTask('task-1')
    insertAnalysisVersion('ver-1', 'task-1', 1)
    insertAnalysisVersion('ver-2', 'task-1', 2)
    insertFieldDecision('decision-1', 'ver-1', 'field-a')
    insertFieldDecision('decision-2', 'ver-2', 'field-a')
    expectSqliteError(
      () => insertFieldDecision('decision-3', 'ver-1', 'field-a'),
      'SQLITE_CONSTRAINT_UNIQUE'
    )
  })

  it('来源引用的 decision/candidate 必须二选一', () => {
    insertTask('task-1')
    insertAnalysisVersion('ver-1', 'task-1', 1)
    insertFieldDecision('decision-1', 'ver-1', 'field-a')

    const base = {
      id: 'ref-1',
      source_id: 'src-1',
      file_name_snapshot: '来源.pdf',
      created_at: NOW
    }
    insert('source_reference', { ...base, decision_id: 'decision-1' })

    // 同时缺省或同时给出都被 CHECK 拒绝。
    expectSqliteError(
      () => insert('source_reference', { ...base, id: 'ref-2' }),
      'SQLITE_CONSTRAINT_CHECK'
    )
    expectSqliteError(
      () =>
        insert('source_reference', {
          ...base,
          id: 'ref-3',
          decision_id: 'decision-1',
          candidate_id: 'candidate-1'
        }),
      'SQLITE_CONSTRAINT_CHECK'
    )
  })
})

describe('资料库约束', () => {
  it('同一用户空间内标签重名被拒绝，不同用户互不影响', () => {
    insertTag('tag-1', '奖学金')
    expectSqliteError(() => insertTag('tag-2', '奖学金'), 'SQLITE_CONSTRAINT_UNIQUE')
    insertTag('tag-3', '奖学金', 'user-mock-002')
  })

  it('条目与标签的重复关联被拒绝', () => {
    insertEntry('entry-1', 'library/2026/09/uuid-a.pdf')
    insertTag('tag-1', '奖学金')
    insert('library_entry_tag', { entry_id: 'entry-1', tag_id: 'tag-1', created_at: NOW })
    expectSqliteError(
      () => insert('library_entry_tag', { entry_id: 'entry-1', tag_id: 'tag-1', created_at: NOW }),
      'SQLITE_CONSTRAINT_PRIMARYKEY'
    )
  })

  it('storage_key 全局唯一，两个条目不能指向同一物理副本', () => {
    insertEntry('entry-1', 'library/2026/09/uuid-a.pdf')
    expectSqliteError(
      () => insertEntry('entry-2', 'library/2026/09/uuid-a.pdf'),
      'SQLITE_CONSTRAINT_UNIQUE'
    )
  })

  it('条目名称长度上限由 CHECK 强制', () => {
    insertEntry('entry-1', 'library/2026/09/uuid-b.pdf')
    const updateName = db.prepare('UPDATE library_entry SET name = ? WHERE id = ?')
    expectSqliteError(() => updateName.run('x'.repeat(81), 'entry-1'), 'SQLITE_CONSTRAINT_CHECK')
  })
})

describe('聚合扩展列', () => {
  it('fill_task.presentation_json 与 analysis_version.budget_context_json 存在且可空', () => {
    // 两列均为聚合仓储专用的 JSON 快照列：未保存展示进度 / 未完成容量检查时不落值，
    // 因此必须允许 NULL（既有 insert 辅助函数不传这两列即为合法性证明）。
    const taskColumns = (
      db.pragma('table_info(fill_task)') as { name: string; notnull: number }[]
    ).map((column) => column)
    expect(taskColumns.map((column) => column.name)).toContain('presentation_json')
    expect(taskColumns.find((column) => column.name === 'presentation_json')?.notnull).toBe(0)

    const versionColumns = (
      db.pragma('table_info(analysis_version)') as { name: string; notnull: number }[]
    ).map((column) => column)
    expect(versionColumns.map((column) => column.name)).toContain('budget_context_json')
    expect(versionColumns.find((column) => column.name === 'budget_context_json')?.notnull).toBe(0)

    insertTask('task-ext-columns')
    insertAnalysisVersion('ver-ext-columns', 'task-ext-columns', 1)
  })
})

describe('任务聚合级联', () => {
  it('删除任务级联清理文件、版本与决策', () => {
    insertTask('task-1')
    insertTaskFile('file-source-1', 'task-1', 'source', 'src-1')
    insertTaskFile('file-target-1', 'task-1', 'target_workbook', null)
    insertAnalysisVersion('ver-1', 'task-1', 1)
    insertFieldDecision('decision-1', 'ver-1', 'field-a')

    db.prepare('DELETE FROM fill_task WHERE id = ?').run('task-1')

    const count = (table: string): number =>
      (db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count
    expect(count('task_file')).toBe(0)
    expect(count('analysis_version')).toBe(0)
    expect(count('field_decision')).toBe(0)
  })
})
