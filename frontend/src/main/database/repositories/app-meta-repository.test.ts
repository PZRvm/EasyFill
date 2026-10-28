import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase } from '..'
import { DEFAULT_CLIENT_SETTINGS, resolveClientSettings } from '../../services/client-settings'
import { appMetaMigration } from '../migrations/003-app-meta'
import { initialSchemaMigration } from '../migrations/001-initial-schema'
import { taskTypePromptMigration } from '../migrations/002-task-type-prompt'
import { runMigrations } from '../migrations/migrator'
import {
  getOrCreateInstallId,
  readClientSettings,
  writeClientSettings
} from './app-meta-repository'

// 安装标识与公开配置边界测试；重开场景只使用临时目录，不触碰真实用户库。

let db: Database.Database
let tempDir: string | undefined

beforeEach(() => {
  db = new Database(':memory:')
  runMigrations(db, [initialSchemaMigration, taskTypePromptMigration, appMetaMigration])
})

afterEach(() => {
  if (db.open) db.close()
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = undefined
})

describe('客户端公开设置', () => {
  const settings = { flaskBaseUrl: 'https://saved.example.test/root/', autoCheckUpdates: false }

  it('未保存时不创建配置行，保存后同库读回且安装标识不变', () => {
    const installId = getOrCreateInstallId(db)
    expect(readClientSettings(db)).toEqual({ settings: null })
    expect(writeClientSettings(db, settings)).toEqual(settings)
    expect(readClientSettings(db)).toEqual({ settings })
    expect(getOrCreateInstallId(db)).toBe(installId)
    expect(db.prepare('SELECT key FROM app_meta ORDER BY key').all()).toEqual([
      { key: 'client_settings' },
      { key: 'install_id' }
    ])
  })

  it('UPSERT 只保存两项公开字段，丢弃模式、秘密、路径和安装标识写入', () => {
    const installId = getOrCreateInstallId(db)
    writeClientSettings(db, settings)
    const updated = { flaskBaseUrl: 'http://127.0.0.1:5999', autoCheckUpdates: true }
    const extra = {
      ...updated,
      backendConnection: 'mock',
      token: 'test-token',
      localDataPath: '/test-only/path',
      install_id: 'must-not-overwrite'
    }
    expect(writeClientSettings(db, extra)).toEqual(updated)
    expect(readClientSettings(db)).toEqual({ settings: updated })
    const row = db.prepare('SELECT value FROM app_meta WHERE key = ?').get('client_settings') as {
      value: string
    }
    expect(JSON.parse(row.value)).toEqual(updated)
    expect(getOrCreateInstallId(db)).toBe(installId)
  })

  it('旧 JSON 丢弃模式键，损坏 JSON 与无效 URL 返回可恢复错误，不影响安装标识', () => {
    const installId = getOrCreateInstallId(db)
    db.prepare('INSERT INTO app_meta (key, value) VALUES (?, ?)').run(
      'client_settings',
      JSON.stringify({ ...settings, backendConnection: 'mock' })
    )
    expect(readClientSettings(db)).toEqual({ settings })
    for (const value of ['{broken', JSON.stringify({ ...settings, flaskBaseUrl: 'file:///tmp' })]) {
      db.prepare('UPDATE app_meta SET value = ? WHERE key = ?').run(value, 'client_settings')
      const result = readClientSettings(db)
      expect(result.settings).toBeNull()
      expect(result.error).toMatchObject({ code: 'CLIENT_SETTINGS_INVALID', retryable: false })
      expect(resolveClientSettings(result.settings)).toEqual(DEFAULT_CLIENT_SETTINGS)
      expect(getOrCreateInstallId(db)).toBe(installId)
    }
    // 设置页重新保存后能清除损坏提示，不需要迁移或清库。
    writeClientSettings(db, settings)
    expect(readClientSettings(db)).toEqual({ settings })
  })

  it('非法保存不会覆盖原配置或安装标识', () => {
    const installId = getOrCreateInstallId(db)
    writeClientSettings(db, settings)
    expect(() => writeClientSettings(db, { ...settings, flaskBaseUrl: 'invalid' })).toThrow(
      expect.objectContaining({ code: 'CLIENT_SETTINGS_INVALID' })
    )
    expect(readClientSettings(db)).toEqual({ settings })
    expect(getOrCreateInstallId(db)).toBe(installId)
  })

  it('同一本地库关闭再重开仍读回公开设置与相同 install_id', () => {
    db.close()
    tempDir = mkdtempSync(join(tmpdir(), 'easyfill-public-settings-test-'))
    const dbPath = join(tempDir, 'client.sqlite')
    db = openDatabase(dbPath)
    const installId = getOrCreateInstallId(db)
    writeClientSettings(db, settings)
    db.close()

    db = openDatabase(dbPath)
    expect(readClientSettings(db)).toEqual({ settings })
    expect(getOrCreateInstallId(db)).toBe(installId)
    expect(db.prepare('SELECT version FROM schema_version ORDER BY version').all()).toEqual([
      { version: 1 },
      { version: 2 },
      { version: 3 },
      { version: 4 }
    ])
  })
})

describe('getOrCreateInstallId', () => {
  it('首读创建随机 UUID，同库重复读取返回同一值', () => {
    const first = getOrCreateInstallId(db)
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(getOrCreateInstallId(db)).toBe(first)
    expect(getOrCreateInstallId(db)).toBe(first)
  })

  it('不同库（不同安装）标识互不相同：跨安装 client_task_id 天然隔离', () => {
    const other = new Database(':memory:')
    try {
      runMigrations(other, [initialSchemaMigration, taskTypePromptMigration, appMetaMigration])
      expect(getOrCreateInstallId(other)).not.toBe(getOrCreateInstallId(db))
    } finally {
      other.close()
    }
  })
})
