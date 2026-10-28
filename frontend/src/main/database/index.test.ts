import Database from 'better-sqlite3'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isEasyFillError } from '@shared/errors'
import {
  closeDatabase,
  fromStoredTime,
  nowCstIso,
  openDatabase,
  toStoredTime,
  withTransaction
} from './index'

// 连接与事务助手测试：全部使用操作系统临时目录（mkdtempSync），绝不触碰真实用户数据目录。

let tempDir: string
let dbPath: string
let db: Database.Database | undefined

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'easyfill-database-test-'))
  dbPath = join(tempDir, 'easyfill.db')
})

afterEach(() => {
  // 先关连接再删目录，避免句柄悬挂；db 可能因用例异常未赋值。
  if (db) closeDatabase(db)
  db = undefined
  rmSync(tempDir, { recursive: true, force: true })
})

function businessTableNames(connection: Database.Database): string[] {
  return (
    connection
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as {
      name: string
    }[]
  )
    .map((row) => row.name)
    .filter((name) => !name.startsWith('sqlite_') && name !== 'schema_version')
}

describe('openDatabase 连接与迁移入口', () => {
  it('全新路径建库：迁移到 v4、WAL 与外键就绪', () => {
    db = openDatabase(dbPath)

    expect(businessTableNames(db)).toHaveLength(16)
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal')
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
    const version = db.prepare('SELECT MAX(version) AS version FROM schema_version').get() as {
      version: number
    }
    // MIGRATIONS 当前为 001+002+003+004：全新库链式迁移到最新版本 4。
    expect(version.version).toBe(4)
  })

  it('重复打开幂等：不重复迁移也不产生备份文件', () => {
    db = openDatabase(dbPath)
    closeDatabase(db)
    // WAL 正常关闭后伴生文件被清理，目录应只剩库文件本身。
    expect(readdirSync(tempDir)).toEqual(['easyfill.db'])

    db = openDatabase(dbPath)
    const version = db.prepare('SELECT COUNT(*) AS count FROM schema_version').get() as {
      count: number
    }
    // 每个已发布迁移恰登记一行：001 + 002 + 003 + 004 共四行，重复打开不再增加。
    expect(version.count).toBe(4)
    closeDatabase(db)
    expect(readdirSync(tempDir).filter((name) => name.endsWith('.bak'))).toEqual([])
    db = openDatabase(dbPath)
  })

  it('0 字节文件按全新建库处理', () => {
    writeFileSync(dbPath, '')
    db = openDatabase(dbPath)
    expect(businessTableNames(db)).toHaveLength(16)
  })

  it('旧知识库库文件被备份改名，新库为空且不含旧表', () => {
    // 模拟旧版本应用留下的知识库库文件（含 document_unit 与数据）。
    const legacy = new Database(dbPath)
    legacy.exec('CREATE TABLE document_unit (id INTEGER PRIMARY KEY, content TEXT)')
    legacy.prepare('INSERT INTO document_unit VALUES (1, ?)').run('旧数据')
    legacy.close()

    db = openDatabase(dbPath)

    // 新库是全新 Schema：业务表齐全且不含任何旧知识库表。
    const tables = businessTableNames(db)
    expect(tables).toHaveLength(16)
    expect(tables).not.toContain('document_unit')

    // 旧文件被改名保留，数据字节原样。
    const [backupName] = readdirSync(tempDir).filter((name) => name.includes('legacy'))
    expect(backupName).toMatch(/^easyfill\.db\.legacy-\d{8}T\d{6}_\d{3}Z\.bak$/)
    const backup = new Database(join(tempDir, backupName), { readonly: true })
    const row = backup.prepare('SELECT content FROM document_unit WHERE id = 1').get() as {
      content: string
    }
    backup.close()
    expect(row.content).toBe('旧数据')
  })

  it('损坏的库文件统一抛 DB_INIT_FAILED 且不可重试', () => {
    writeFileSync(dbPath, '这显然不是一个 SQLite 数据库文件')
    let thrown: unknown
    try {
      openDatabase(dbPath)
    } catch (error) {
      thrown = error
    }
    expect(isEasyFillError(thrown)).toBe(true)
    expect((thrown as { code: string }).code).toBe('DB_INIT_FAILED')
    expect((thrown as { retryable: boolean }).retryable).toBe(false)
  })

  it('closeDatabase 幂等：重复关闭不抛错', () => {
    db = openDatabase(dbPath)
    const opened = db
    closeDatabase(opened)
    expect(() => closeDatabase(opened)).not.toThrow()
  })
})

describe('withTransaction 事务助手', () => {
  beforeEach(() => {
    db = openDatabase(dbPath)
    db.exec('CREATE TABLE demo (value TEXT)')
  })

  function insertDemo(value: string): void {
    db?.prepare('INSERT INTO demo (value) VALUES (?)').run(value)
  }

  function demoValues(): string[] {
    return (db?.prepare('SELECT value FROM demo ORDER BY value').all() as { value: string }[]).map(
      (row) => row.value
    )
  }

  it('外层事务提交后写入可见', () => {
    withTransaction(db as Database.Database, () => insertDemo('a'))
    expect(demoValues()).toEqual(['a'])
  })

  it('外层事务抛错整体回滚', () => {
    expect(() =>
      withTransaction(db as Database.Database, () => {
        insertDemo('a')
        throw new Error('外层失败')
      })
    ).toThrow('外层失败')
    expect(demoValues()).toEqual([])
  })

  it('嵌套调用转为保存点：内层失败外层捕获时只回滚内层', () => {
    withTransaction(db as Database.Database, () => {
      insertDemo('outer')
      try {
        withTransaction(db as Database.Database, () => {
          insertDemo('inner-dirty')
          throw new Error('内层失败')
        })
      } catch {
        // 外层捕获内层异常：内层写入回滚、外层继续提交。
      }
    })
    expect(demoValues()).toEqual(['outer'])
  })

  it('内层成功但外层失败时整体回滚', () => {
    expect(() =>
      withTransaction(db as Database.Database, () => {
        withTransaction(db as Database.Database, () => insertDemo('inner-ok'))
        insertDemo('outer')
        throw new Error('外层失败')
      })
    ).toThrow('外层失败')
    expect(demoValues()).toEqual([])
  })
})

describe('时间转换助手', () => {
  it('ISO 字符串、Date 与毫秒值统一转换为存储毫秒', () => {
    const iso = '2026-09-02T03:00:00.000Z'
    const expected = Date.parse(iso)
    expect(toStoredTime(iso)).toBe(expected)
    expect(toStoredTime(new Date(expected))).toBe(expected)
    expect(toStoredTime(expected)).toBe(expected)
    expect(toStoredTime(expected + 0.9)).toBe(expected) // 小数毫秒截断
  })

  it('存储毫秒读出为中国标准时间（+08:00）ISO 字符串且空值透传为 null', () => {
    // UTC 03:00 与北京 11:00 是同一 instant：读出应为北京墙钟 + 偏移后缀
    const iso = '2026-09-02T03:00:00.000Z'
    expect(fromStoredTime(toStoredTime(iso))).toBe('2026-09-02T11:00:00.000+08:00')
    expect(fromStoredTime(null)).toBeNull()
    expect(fromStoredTime(undefined)).toBeNull()
  })

  it('nowCstIso 产出当前时刻的 +08:00 北京时间 ISO 字符串', () => {
    // 服务层 DTO 时间字段的统一入口：与 fromStoredTime 共用同一格式化路径，
    // 任何服务路径产出的时间 DTO 都不得再出现 UTC Z 后缀。
    const before = Date.now()
    const iso = nowCstIso()
    const after = Date.now()
    expect(iso).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+08:00$/)
    // 解析回毫秒落在取样窗口内：取的是"当前时刻"，不是固定值。
    expect(Date.parse(iso)).toBeGreaterThanOrEqual(before)
    expect(Date.parse(iso)).toBeLessThanOrEqual(after)
    // 同一 instant 经 fromStoredTime 读出应逐字符一致，锁定"单一格式化实现"。
    expect(iso).toBe(fromStoredTime(Date.parse(iso)))
  })

  it('无法解析的时间字符串抛 TypeError', () => {
    expect(() => toStoredTime('not-a-time')).toThrow(TypeError)
  })
})
