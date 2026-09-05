import type Database from 'better-sqlite3'
import type { Migration } from './migrator'

// 版本 3：应用级元数据 KV 表（阶段 6 步骤 12 发现的真实缺陷修复，2026-09-06）。
//
// 背景：远程任务以 (user_id, client_task_id) 做幂等登记，而本地任务 ID 形如
// task-direct-N、每个安装从 1 起序。两个独立安装（或卸载重装、或测试中多个
// 临时数据目录）登录同一账号时，同名 client_task_id 会命中对方的既有远程任务
// 并走 restart_version 重开——任务类型不可变，"生成任务撞填表 ID"会让填表
// analyze 被 409（分析端点只服务填表任务）拒绝，且互相冲掉对方的版本历史。
//
// 修复：为每个本地库生成一次性安装标识（install_id，随机 UUID，首读时落库），
// 远程 client_task_id 以 `${install_id}/${taskId}` 形式上送——同安装内幂等语义
// 不变（重启后 ID 稳定），跨安装天然隔离（各自登记各自的远程任务行）。
//
// 表设计：key/value 双列 KV，只为承载 install_id 一行；后续安装级元数据（如
// 设备名）可复用，不与任务域表建立任何外键关系。

/** 版本 3：应用级元数据 KV 表（无外键、无时间列，纯安装级事实）。 */
export const appMetaMigration: Migration = {
  version: 3,
  name: 'app-meta',
  up: (db: Database.Database) => {
    db.exec(`
CREATE TABLE app_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);`)
  }
}
