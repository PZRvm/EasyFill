import type Database from 'better-sqlite3'
import type { Migration } from './migrator'

// 版本 4：分析版本说明列（用户实测反馈，2026-10-29）。
//
// 背景：版本记录面板此前只呈现"版本号 / 创建时间 / 产物数 / 提示词摘要"，用户
// 无法分辨一个版本是由哪次输入变化（建草稿、增删文件、改提示词）产生的——一次
// 生成前的准备动作会连续产生多个版本，缺说明时看起来像"一次生成出了四个版本"。
//
// 变更：analysis_version 增加可空 reason 列，由服务层在"会产生新版本行"的入口
// （创建草稿 / 目标表选择与更换 / 添加来源材料 / 移除文件 / 修改提示词）随版本行
// 一次性写入；版本不可变语义不变——说明文字随版本行落库后不再更新，仓储依旧
// 只提供插入与查询。可空设计使迁移前的历史行保持 NULL，界面按"无说明"省略展示，
// 不伪造历史事实。
//
// 结构：纯 ADD COLUMN（SQLite 支持的列追加），无需表重建；无 CHECK/索引需求，
// 说明文字为自由短文本，长度由服务层生成口径约束（短语，非用户自由输入）。

/** 版本 4：analysis_version 增加可空版本说明列。 */
export const versionReasonMigration: Migration = {
  version: 4,
  name: 'version-reason',
  up: (db: Database.Database) => {
    db.exec('ALTER TABLE analysis_version ADD COLUMN reason TEXT')
  }
}
