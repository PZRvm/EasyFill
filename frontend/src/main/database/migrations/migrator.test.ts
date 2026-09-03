import Database from 'better-sqlite3'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { initialSchemaMigration } from './001-initial-schema'
import { detectLegacyKnowledgeBase, prepareDatabaseFile, runMigrations } from './migrator'
import type { Migration } from './migrator'

// 迁移器测试：全部使用操作系统临时目录（mkdtempSync），绝不触碰真实用户数据目录。

let tempDir: string | undefined

function makeTempDbPath(): string {
  tempDir = mkdtempSync(join(tmpdir(), 'easyfill-migrator-test-'))
  return join(tempDir, 'easyfill.db')
}

afterEach(() => {
  // 逐用例清理临时目录，失败不影响其他用例。
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = undefined
})

function listBakFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.bak'))
    .sort()
}

/** 构造一个执行到一半必然失败的迁移，用于验证回滚。 */
function makeFailingMigration(): Migration {
  return {
    version: 2,
    name: 'failing-migration',
    up: (db) => {
      db.exec('CREATE TABLE should_not_exist (value TEXT)')
      db.prepare("INSERT INTO should_not_exist VALUES ('dirty')").run()
      throw new Error('模拟迁移中途失败')
    }
  }
}

/** 版本 1 夹具：父表 + 级联子表（模拟 fill_task 与其子表的外键形态）。 */
const parentChildMigration: Migration = {
  version: 1,
  name: 'parent-child',
  up: (db) => {
    db.exec('CREATE TABLE parent (id TEXT PRIMARY KEY)')
    db.exec(`
      CREATE TABLE child (
        id        TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL REFERENCES parent(id) ON DELETE CASCADE
      )
    `)
    db.exec("INSERT INTO parent VALUES ('p-1')")
    db.exec("INSERT INTO child VALUES ('c-1', 'p-1')")
  }
}

describe('runMigrations 迁移执行', () => {
  it('空库迁移到 v1：业务表齐全且 schema_version 登记', () => {
    const db = new Database(':memory:')
    try {
      const before = runMigrations(db, [initialSchemaMigration])
      expect(before).toBe(0)

      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
          name: string
        }[]
      ).map((row) => row.name)
      expect(tables).toContain('fill_task')
      expect(tables).toContain('library_entry_tag')

      const version = db.prepare('SELECT version, name FROM schema_version').get() as {
        version: number
        name: string
      }
      expect(version).toEqual({ version: 1, name: 'initial-schema' })
    } finally {
      db.close()
    }
  })

  it('重复执行幂等：已应用版本跳过，不重复建表也不重复登记', () => {
    const db = new Database(':memory:')
    try {
      runMigrations(db, [initialSchemaMigration])
      const secondRun = runMigrations(db, [initialSchemaMigration])
      expect(secondRun).toBe(1)

      const count = db.prepare('SELECT COUNT(*) AS count FROM schema_version').get() as {
        count: number
      }
      expect(count.count).toBe(1)
    } finally {
      db.close()
    }
  })

  it('迁移列表版本号不连续时拒绝执行', () => {
    const db = new Database(':memory:')
    try {
      const broken: Migration[] = [
        initialSchemaMigration,
        { version: 3, name: 'gap', up: () => undefined }
      ]
      expect(() => runMigrations(db, broken)).toThrow('严格连续')
    } finally {
      db.close()
    }
  })

  it('库内版本高于程序已知版本时拒绝（防降级写坏新库）', () => {
    const db = new Database(':memory:')
    try {
      runMigrations(db, [initialSchemaMigration])
      db.prepare('INSERT INTO schema_version (version, name, applied_at) VALUES (5, ?, ?)').run(
        'future',
        Date.now()
      )
      expect(() => runMigrations(db, [initialSchemaMigration])).toThrow('拒绝继续迁移')
    } finally {
      db.close()
    }
  })

  it('中途失败自动回滚且原库文件字节不变', () => {
    const dbPath = makeTempDbPath()

    // 第一阶段：正常建库并迁移到 v1，关闭连接让 WAL 落盘。
    let db = new Database(dbPath)
    db.pragma('journal_mode = WAL')
    runMigrations(db, [initialSchemaMigration])
    db.close()
    const bytesBefore = readFileSync(dbPath)

    // 第二阶段：v2 迁移中途失败，DDL 与版本登记都必须回滚。
    db = new Database(dbPath)
    db.pragma('journal_mode = WAL')
    expect(() => runMigrations(db, [initialSchemaMigration, makeFailingMigration()])).toThrow(
      '模拟迁移中途失败'
    )

    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
        name: string
      }[]
    ).map((row) => row.name)
    expect(tables).not.toContain('should_not_exist')

    const version = db.prepare('SELECT MAX(version) AS version FROM schema_version').get() as {
      version: number
    }
    expect(version.version).toBe(1)
    db.close()

    // 主库文件字节与失败迁移前完全一致（WAL 回滚未触碰主文件）。
    const bytesAfter = readFileSync(dbPath)
    expect(bytesAfter.equals(bytesBefore)).toBe(true)
  })

  it('外键窗口内重建父表不级联清空子表，结束后恢复外键强制', () => {
    const db = new Database(':memory:')
    try {
      // 与生产一致：连接先开启外键，再执行迁移。
      db.pragma('foreign_keys = ON')
      runMigrations(db, [parentChildMigration])

      let foreignKeysDuringUp = -1
      const rebuildParent: Migration = {
        version: 2,
        name: 'rebuild-parent',
        up: (connection) => {
          // 记录迁移执行期间的外键状态：读取在事务内有效（设置才是空操作）。
          foreignKeysDuringUp = connection.pragma('foreign_keys', { simple: true }) as number
          // 002 同款"建新表 → 回填 → DROP → 改名"重建：外键开启时 DROP 父表会
          // 级联清空 child，本迁移能成功执行且子表数据保留即证明窗口生效。
          connection.exec('CREATE TABLE parent_v2 (id TEXT PRIMARY KEY, extra TEXT)')
          connection.exec('INSERT INTO parent_v2 (id) SELECT id FROM parent')
          connection.exec('DROP TABLE parent')
          connection.exec('ALTER TABLE parent_v2 RENAME TO parent')
        }
      }
      runMigrations(db, [parentChildMigration, rebuildParent])

      expect(foreignKeysDuringUp).toBe(0)
      const childCount = db.prepare('SELECT COUNT(*) AS count FROM child').get() as {
        count: number
      }
      expect(childCount.count).toBe(1)

      // 结束后恢复调用前的开启状态，且级联删除重新生效（外键关系重新绑定新表）。
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
      db.prepare("DELETE FROM parent WHERE id = 'p-1'").run()
      const cascaded = db.prepare('SELECT COUNT(*) AS count FROM child').get() as {
        count: number
      }
      expect(cascaded.count).toBe(0)
    } finally {
      db.close()
    }
  })

  it('迁移失败后外键设置同样恢复为进入窗口前的原值', () => {
    const db = new Database(':memory:')
    try {
      db.pragma('foreign_keys = ON')
      runMigrations(db, [initialSchemaMigration])
      expect(() => runMigrations(db, [initialSchemaMigration, makeFailingMigration()])).toThrow(
        '模拟迁移中途失败'
      )
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
    } finally {
      db.close()
    }
  })
})

describe('prepareDatabaseFile 库文件预处理', () => {
  it('文件不存在或为 0 字节时按全新建库处理，不产生备份', () => {
    const dbPath = makeTempDbPath()
    expect(prepareDatabaseFile(dbPath, 1)).toEqual({ createdFresh: true })

    writeFileSync(dbPath, '')
    expect(prepareDatabaseFile(dbPath, 1)).toEqual({ createdFresh: true })
    expect(listBakFiles(tempDir as string)).toEqual([])
  })

  it('存在待执行迁移时生成带时间戳备份且原文件字节不变', () => {
    const dbPath = makeTempDbPath()
    const db = new Database(dbPath)
    runMigrations(db, [initialSchemaMigration])
    db.close()
    const bytesBefore = readFileSync(dbPath)

    const result = prepareDatabaseFile(dbPath, 2)
    expect(result.createdFresh).toBe(false)
    expect(result.backupPath).toMatch(/easyfill\.db\.pre-migrate-\d{8}T\d{6}_\d{3}Z\.bak$/)
    expect(readFileSync(result.backupPath as string).equals(bytesBefore)).toBe(true)
    expect(readFileSync(dbPath).equals(bytesBefore)).toBe(true)

    // 无待执行迁移时不产生新备份。
    const noop = prepareDatabaseFile(dbPath, 1)
    expect(noop).toEqual({ createdFresh: false })
    expect(listBakFiles(tempDir as string)).toHaveLength(1)
  })

  it('旧知识库库文件触发备份改名且数据原样保留在备份中', () => {
    const dbPath = makeTempDbPath()
    const legacy = new Database(dbPath)
    legacy.exec('CREATE TABLE document_unit (id INTEGER PRIMARY KEY, content TEXT)')
    legacy.exec('CREATE TABLE fact (id INTEGER PRIMARY KEY, value TEXT)')
    legacy.prepare('INSERT INTO document_unit VALUES (1, ?)').run('旧知识库数据')
    legacy.close()
    const legacyBytes = readFileSync(dbPath)

    const result = prepareDatabaseFile(dbPath, 1)
    expect(result.createdFresh).toBe(true)
    expect(result.legacyBackupPath).toMatch(/easyfill\.db\.legacy-\d{8}T\d{6}_\d{3}Z\.bak$/)

    // 原路径让位给全新建库；旧库文件以字节不变的形式保留在备份里。
    const backup = new Database(result.legacyBackupPath as string, { readonly: true })
    const row = backup.prepare('SELECT content FROM document_unit WHERE id = 1').get() as {
      content: string
    }
    backup.close()
    expect(row.content).toBe('旧知识库数据')
    expect(readFileSync(result.legacyBackupPath as string).equals(legacyBytes)).toBe(true)
    expect(listBakFiles(tempDir as string)).toEqual([
      (result.legacyBackupPath as string).split('/').pop()
    ])
  })

  it('detectLegacyKnowledgeBase 只认旧知识库表名，现行 Schema 不误报', () => {
    const legacy = new Database(':memory:')
    legacy.exec('CREATE TABLE document_unit (a)')
    expect(detectLegacyKnowledgeBase(legacy)).toBe(true)
    legacy.close()

    const current = new Database(':memory:')
    runMigrations(current, [initialSchemaMigration])
    expect(detectLegacyKnowledgeBase(current)).toBe(false)
    current.close()
  })
})
