import Database from 'better-sqlite3'
import { createEasyFillError, isEasyFillError } from '@shared/errors'
import { initialSchemaMigration } from './migrations/001-initial-schema'
import { taskTypePromptMigration } from './migrations/002-task-type-prompt'
import { appMetaMigration } from './migrations/003-app-meta'
import { versionReasonMigration } from './migrations/004-version-reason'
import { prepareDatabaseFile, runMigrations } from './migrations/migrator'
import type { Migration } from './migrations/migrator'

// 客户端 SQLite 基座：连接管理、连接级 PRAGMA、嵌套安全的事务助手与迁移执行入口。
// 本模块是 database/ 内唯一允许创建连接的位置；仓储（repositories/）只接收连接，
// 不得自行 new Database 或执行 DDL。
//
// ===== 时间列存储规范（全部表统一，后续仓储必须遵循）=====
// 所有 *_at 时间列统一为 INTEGER，存储 Unix 毫秒（epoch milliseconds，时区无关的时间 instant）：
// - 写入：toStoredTime(Date | ISO 字符串 | 毫秒值) → number；
// - 读出：fromStoredTime(毫秒) → 中国标准时间 ISO 字符串（+08:00 偏移，对齐契约
//   z.string().datetime({ offset: true })；2026-09-03 裁决：全库时间口径为北京时间），
//   空值（NULL/undefined）原样返回 null，由调用方映射为可选字段；
// - 排序/比较直接使用整数列；界面展示时再按本地时区格式化。

/** 全部迁移列表：版本号从 1 开始严格连续（runMigrations 会校验）。 */
export const MIGRATIONS: readonly Migration[] = [
  initialSchemaMigration,
  taskTypePromptMigration,
  appMetaMigration,
  versionReasonMigration
]

/** 配置单条连接的运行参数：外键强制、WAL 日志与桌面单进程下的稳妥默认值。 */
function configureConnection(db: Database.Database): void {
  // 外键约束默认关闭且为连接级开关，必须每次打开后显式开启，
  // 否则任务/版本/产物间的级联与引用完整性全部失效。
  db.pragma('foreign_keys = ON')
  // WAL 日志：写入不改写主库文件（利于迁移失败时保持原文件字节不变），
  // 读写并发表现也更稳；该模式持久化在库文件头，重复设置是无害幂等操作。
  db.pragma('journal_mode = WAL')
  // WAL 推荐搭配 NORMAL 同步级别：断电最多丢失最后事务，不损坏库文件。
  db.pragma('synchronous = NORMAL')
  // 出现跨连接持锁的极端情况时等待而非立刻报 SQLITE_BUSY。
  db.pragma('busy_timeout = 5000')
}

// 嵌套事务的保存点序号：模块级递增保证同一次外层事务内保存点名称不重复。
let savepointSequence = 0

/**
 * 嵌套安全的事务助手（同步执行）。
 *
 * 嵌套策略：最外层调用执行 BEGIN IMMEDIATE ... COMMIT/ROLLBACK；
 * 若检测到已在事务中（db.inTransaction，包括外部用 better-sqlite3 原生
 * transaction() 开启的事务），内层不再开新事务，而是建立命名 SAVEPOINT——
 * 内层抛错只回滚到该保存点并继续向外传播，由最外层决定整体回滚，
 * 因此"外层捕获内层异常继续提交"的半提交语义可以成立。
 */
export function withTransaction<T>(db: Database.Database, fn: () => T): T {
  if (db.inTransaction) {
    savepointSequence += 1
    const savepoint = `easyfill_sp_${savepointSequence}`
    db.exec(`SAVEPOINT "${savepoint}"`)
    try {
      const result = fn()
      db.exec(`RELEASE SAVEPOINT "${savepoint}"`)
      return result
    } catch (error) {
      // 先回滚到保存点撤销内层局部写入，再 RELEASE 移除保存点本身，
      // 把回滚决策交还外层事务。
      db.exec(`ROLLBACK TO SAVEPOINT "${savepoint}"`)
      db.exec(`RELEASE SAVEPOINT "${savepoint}"`)
      throw error
    }
  }

  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    // 防御：回调若自行 COMMIT/ROLLBACK 结束了事务，再做 ROLLBACK 只会
    // 抛出"无活动事务"并掩盖原始错误。
    if (db.inTransaction) db.exec('ROLLBACK')
    throw error
  }
}

/**
 * 打开（必要时创建）数据库并执行迁移，返回就绪连接。应用启动时调用一次。
 *
 * 打开流程：旧知识库库文件检测（命中则改名备份、全新建库）→ 存在待执行迁移时
 * 先做带时间戳的字节级备份 → 打开连接、设置 PRAGMA → 逐版本事务迁移。
 * 任一步失败都会抛出 DB_INIT_FAILED（retryable=false，startup 检查据此置
 * failed 且 canContinue=false），失败路径不会留下半迁移状态。
 */
export function openDatabase(dbPath: string): Database.Database {
  try {
    const latestVersion = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0
    prepareDatabaseFile(dbPath, latestVersion)

    const db = new Database(dbPath)
    try {
      configureConnection(db)
      runMigrations(db, MIGRATIONS)
      return db
    } catch (error) {
      // 连接已建立但初始化未完成：先关闭再统一转成 DB_INIT_FAILED，
      // 避免把半初始化连接交给调用方。
      closeDatabase(db)
      throw error
    }
  } catch (error) {
    if (isEasyFillError(error)) throw error
    const reason = error instanceof Error ? error.message : String(error)
    throw createEasyFillError('DB_INIT_FAILED', `本地数据库初始化失败：${reason}`, false)
  }
}

/** 幂等关闭连接（WAL 模式下正常关闭会顺带完成检查点并清理 -wal 文件）。 */
export function closeDatabase(db: Database.Database): void {
  if (db.open) db.close()
}

// ===== 时间转换助手（规范见文件顶部注释；仓储层读写时间列必须使用）=====

/** 存储值类型别名：Unix 毫秒（时区无关）。 */
export type StoredTime = number

/** 当前时刻的存储值。 */
export function nowStoredTime(): StoredTime {
  return Date.now()
}

/** Date / ISO 字符串 / 毫秒值 → 存储毫秒；无法解析的字符串直接抛 TypeError。 */
export function toStoredTime(input: Date | string | number): StoredTime {
  if (input instanceof Date) return input.getTime()
  if (typeof input === 'number') return Math.trunc(input)
  const parsed = Date.parse(input)
  if (Number.isNaN(parsed)) throw new TypeError(`无法解析为有效时间：${input}`)
  return parsed
}

/**
 * 中国标准时间偏移（UTC+8），单位毫秒。
 * 全库北京时间的唯一常量来源（2026-09-03 裁决）：时间列读出格式化
 * （formatCstIso/fromStoredTime）与资料库存储键的北京日期分桶
 * （library-file-store）共用，禁止在其他模块另建副本。
 */
export const CN_TZ_OFFSET_MS = 8 * 60 * 60 * 1000

/**
 * 毫秒 → +08:00 ISO 字符串的共享格式化实现：北京时间口径的唯一格式化入口。
 * 仓储读出（fromStoredTime）与服务层取当前时刻（nowCstIso）都必须经此函数，
 * 禁止在其他位置另行 new Date().toISOString() 产出 UTC Z 后缀的时间 DTO，
 * 保证全库时间 DTO 单一 +08:00 口径（2026-09-03 裁决）。
 */
function formatCstIso(stored: StoredTime): string {
  // 先平移到北京墙钟再取 ISO（避免依赖运行环境本地时区），最后把 Z 后缀替换为 +08:00 偏移
  return new Date(stored + CN_TZ_OFFSET_MS).toISOString().replace('Z', '+08:00')
}

/** 存储毫秒 → 中国标准时间 ISO 字符串（+08:00 偏移）；空值透传为 null。 */
export function fromStoredTime(stored: StoredTime | null | undefined): string | null {
  if (stored === null || stored === undefined) return null
  return formatCstIso(stored)
}

/**
 * 当前时刻的中国标准时间 ISO 字符串（+08:00 偏移）。
 * 服务层不经仓储直接产出 DTO 时间字段（任务 updatedAt、活动 createdAt、
 * checkedAt 等）时必须走本入口，与 fromStoredTime 共用同一格式化路径，
 * 避免服务路径与仓储路径出现 Z / +08:00 双格式混排。
 */
export function nowCstIso(): string {
  return formatCstIso(nowStoredTime())
}
