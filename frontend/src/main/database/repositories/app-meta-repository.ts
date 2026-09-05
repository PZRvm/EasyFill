import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'

// 应用级元数据仓储（迁移 003，阶段 6 步骤 12）：app_meta KV 表的唯一读写入口。
// 当前只承载 install_id——本地安装的一次性随机标识，用于远程 client_task_id
// 的跨安装隔离（详见 003-app-meta.ts 模块头注释的缺陷背景）。

/** 安装标识在 app_meta 中的键名（冻结：写入口只有 getOrCreateInstallId）。 */
const INSTALL_ID_KEY = 'install_id'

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
