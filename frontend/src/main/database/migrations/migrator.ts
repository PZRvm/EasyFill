import Database from 'better-sqlite3'
import { copyFileSync, existsSync, renameSync, statSync } from 'node:fs'

// 迁移器：负责 schema_version 表维护、逐版本事务迁移、失败自动回滚，
// 以及打开连接前的库文件级操作（旧知识库库文件备份改名、迁移前带时间戳备份）。
// 本模块只做结构演进，不读写任何业务表数据；表结构权威来源为
// docs/architecture/database-design.md，已发布迁移的 DDL 入口是
// 001-initial-schema.ts（冻结，后续演进一律新增编号迁移文件）。
//
// ===== 迁移外键窗口 =====
// PRAGMA foreign_keys 是连接级开关，且在事务内是空操作（BEGIN 之后切换不生效），
// 因此必须在任何 BEGIN 之前切换。runMigrations 会先读取并关闭外键、等全部
// 待执行版本 COMMIT 后再恢复原值：表重建类迁移（002 起"建新表 → 回填 → DROP →
// 改名"）需要 DROP 被子表引用的父表，若在外键开启下执行，DROP 会级联清空子表
// 数据。窗口关闭期间引用完整性由迁移内的 PRAGMA foreign_key_check 空结果断言
// 与迁移前字节级备份兜底。

/** 单个迁移定义：up 在独立事务中执行，抛错即整体回滚该版本。 */
export interface Migration {
  version: number
  name: string
  up: (db: Database.Database) => void
}

// 旧知识库表名清单：命中任意一张即认定整个库文件属于旧知识库时代，
// 策略是"只备份改名、不读不写旧表、全新建库"（是否删除备份由后续独立任务决定）。
// 本工程为重建项目、从未发布过 SQLite 数据文件，此处按防御策略保留可扩展清单。
export const LEGACY_KNOWLEDGE_TABLES = ['document_unit', 'fact', 'document_chunk'] as const

/** 库文件级预处理结果，供调用方记录日志或向启动检查汇报。 */
export interface DatabaseFilePreparation {
  /** 本次将全新建库（此前文件不存在、0 字节，或旧库已改名让位）。 */
  createdFresh: boolean
  /** 迁移前带时间戳备份副本路径（仅当既有库存在待执行迁移时生成）。 */
  backupPath?: string
  /** 旧知识库库文件改名后的路径。 */
  legacyBackupPath?: string
}

// 备份文件名时间戳：UTC 精确到毫秒，形如 20260902T035912_123Z，
// 保证同一次会话内多次操作也不会相互覆盖。
function formatBackupTimestamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace('.', '_')
}

// 读取当前已应用版本；调用前需保证 schema_version 表已存在。
function readCurrentVersion(db: Database.Database): number {
  const row = db
    .prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_version')
    .get() as {
    version: number
  }
  return row.version
}

/**
 * 在已打开的数据库连接上执行迁移（纯函数，不触碰文件系统）。
 *
 * - 每个待执行版本包裹在独立 BEGIN IMMEDIATE 事务中：DDL 与 schema_version 写入
 *   要么同时生效、要么同时回滚（SQLite 的 DDL 可回滚），中途失败自动回滚该版本；
 * - 已应用版本幂等跳过；迁移列表版本号必须从 1 开始严格连续，库内版本高于
 *   程序已知版本时拒绝执行（防降级运行旧程序写坏新库）；
 * - 存在待执行版本时开启"外键窗口"（见模块头注释）：事务外关闭 foreign_keys、
 *   全部版本 COMMIT（或失败回滚）后恢复调用前的原值，保证迁移结束后连接的
 *   外键强制状态与调用前完全一致。
 */
export function runMigrations(db: Database.Database, migrations: readonly Migration[]): number {
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new Error(`迁移列表版本号必须从 1 开始严格连续：第 ${index} 项为 ${migration.version}`)
    }
  })

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    )
  `)

  const current = readCurrentVersion(db)
  const latest = migrations.length
  if (current > latest) {
    throw new Error(`数据库 Schema 版本（${current}）高于程序已知版本（${latest}），拒绝继续迁移`)
  }

  const pending = migrations.filter((migration) => migration.version > current)
  if (pending.length === 0) return current

  // 外键窗口：在首个 BEGIN 之前读取并关闭外键（事务内切换是空操作，见模块头注释）。
  const originalForeignKeys = db.pragma('foreign_keys', { simple: true }) as number
  db.pragma('foreign_keys = OFF')
  try {
    for (const migration of pending) {
      db.exec('BEGIN IMMEDIATE')
      try {
        migration.up(db)
        db.prepare('INSERT INTO schema_version (version, name, applied_at) VALUES (?, ?, ?)').run(
          migration.version,
          migration.name,
          Date.now()
        )
        db.exec('COMMIT')
      } catch (error) {
        // 回滚整个迁移事务：恢复 DDL 并丢弃版本登记，原库内容保持迁移前状态。
        db.exec('ROLLBACK')
        throw error
      }
    }
  } finally {
    // 无论全部成功还是中途失败，都把连接的外键设置恢复为进入窗口前的原值；
    // 此时已不在任何事务内（COMMIT/ROLLBACK 均已结束），PRAGMA 切换真实生效。
    db.pragma(`foreign_keys = ${originalForeignKeys ? 'ON' : 'OFF'}`)
  }
  return current
}

/** 检查已打开的连接中是否存在旧知识库表（只读 sqlite_master 元数据，不触碰表数据）。 */
export function detectLegacyKnowledgeBase(db: Database.Database): boolean {
  const placeholders = LEGACY_KNOWLEDGE_TABLES.map(() => '?').join(', ')
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`
    )
    .get(...LEGACY_KNOWLEDGE_TABLES) as { count: number }
  return row.count > 0
}

// 对主库文件及其 -wal/-shm 伴生文件逐个执行改名，保持伴生文件与主备份同名相邻，
// 便于需要时整体还原。
function renameWithSidecars(dbPath: string, suffix: string): string {
  const timestamp = formatBackupTimestamp()
  const renamedMain = `${dbPath}.${suffix}-${timestamp}.bak`
  renameSync(dbPath, renamedMain)
  for (const sidecar of ['-wal', '-shm']) {
    const source = `${dbPath}${sidecar}`
    if (existsSync(source)) renameSync(source, `${renamedMain}${sidecar}`)
  }
  return renamedMain
}

// 以字节方式复制主库文件及伴生文件，生成一致性快照副本（源文件保持零改动）。
function copyWithSidecars(dbPath: string, suffix: string): string {
  const timestamp = formatBackupTimestamp()
  const backupPath = `${dbPath}.${suffix}-${timestamp}.bak`
  copyFileSync(dbPath, backupPath)
  for (const sidecar of ['-wal', '-shm']) {
    const source = `${dbPath}${sidecar}`
    if (existsSync(source)) copyFileSync(source, `${backupPath}${sidecar}`)
  }
  return backupPath
}

/**
 * 打开连接前的库文件预处理（应用启动时由 openDatabase 调用一次）：
 *
 * 1. 文件不存在或为 0 字节 → 全新建库，无需备份；
 * 2. 只读打开检查 sqlite_master：
 *    - 命中旧知识库表 → 整个库文件改名备份（含 -wal/-shm），让位给全新建库，
 *      全程不读不写旧表数据；
 *    - 未命中且存在待执行迁移 → 先生成带时间戳的字节级备份副本再进入迁移，
 *      迁移失败时可用该副本完整还原；
 *    - 无待执行迁移 → 不做任何文件操作（避免每次启动都产生备份）。
 */
export function prepareDatabaseFile(
  dbPath: string,
  latestVersion: number
): DatabaseFilePreparation {
  if (!existsSync(dbPath) || statSync(dbPath).size === 0) {
    return { createdFresh: true }
  }

  // 只读打开：元数据检查阶段绝不写入既有库文件。
  const inspect = new Database(dbPath, { readonly: true })
  let isLegacy = false
  let currentVersion = 0
  try {
    isLegacy = detectLegacyKnowledgeBase(inspect)
    if (!isLegacy) {
      const hasVersionTable =
        (
          inspect
            .prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name = 'schema_version'")
            .get() as {
            count: number
          }
        ).count > 0
      if (hasVersionTable) currentVersion = readCurrentVersion(inspect)
    }
  } finally {
    inspect.close()
  }

  if (isLegacy) {
    return { createdFresh: true, legacyBackupPath: renameWithSidecars(dbPath, 'legacy') }
  }
  if (currentVersion < latestVersion) {
    return { createdFresh: false, backupPath: copyWithSidecars(dbPath, 'pre-migrate') }
  }
  return { createdFresh: false }
}
