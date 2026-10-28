import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  normalizeClientSettings,
  parseStoredClientSettings,
  type ClientSettings,
  type StoredClientSettingsResult
} from '../../services/client-settings'

// 应用级元数据仓储：复用迁移 003 的 app_meta KV，不增加迁移或用户配置表。
// 安装标识与公开客户端设置使用不同的固定键，禁止向调用方开放任意 KV 写入口。

/** 安装标识在 app_meta 中的键名（冻结：写入口只有 getOrCreateInstallId）。 */
const INSTALL_ID_KEY = 'install_id'

/** 两项公开设置独占一个 JSON 值，确保保存时同时更新，且不能覆盖 install_id。 */
const CLIENT_SETTINGS_KEY = 'client_settings'

/**
 * 读取（必要时创建）本安装的唯一标识：首次调用以 INSERT OR IGNORE 落一个
 * 随机 UUID，之后任意次调用返回同一值——库文件不变则标识不变，幂等且并发安全
 * （主键冲突静默忽略，两次并发首读也只会留下先到的一个值）。
 */
export function getOrCreateInstallId(db: Database.Database): string {
  db.prepare('INSERT OR IGNORE INTO app_meta (key, value) VALUES (?, ?)').run(
    INSTALL_ID_KEY,
    randomUUID()
  )
  const row = db.prepare('SELECT value FROM app_meta WHERE key = ?').get(INSTALL_ID_KEY) as {
    value: string
  }
  return row.value
}

/** 读取公开设置并归一旧模式键；损坏配置返回可报告异常，不阻断设置页恢复。 */
export function readClientSettings(db: Database.Database): StoredClientSettingsResult {
  const row = db.prepare('SELECT value FROM app_meta WHERE key = ?').get(CLIENT_SETTINGS_KEY) as
    { value: string } | undefined
  return parseStoredClientSettings(row?.value)
}

/**
 * 只持久化经过校验、重新投影的公开字段；即使调用方带入额外键也不会保存。
 * 单条 UPSERT 保持两项配置原子更新，不触碰安装标识、会话凭据或本地路径。
 */
export function writeClientSettings(
  db: Database.Database,
  settings: ClientSettings
): ClientSettings {
  const normalized = normalizeClientSettings(settings)
  db.prepare(
    `INSERT INTO app_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(CLIENT_SETTINGS_KEY, JSON.stringify(normalized))
  return normalized
}
