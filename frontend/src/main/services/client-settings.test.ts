import { describe, expect, it } from 'vitest'
import {
  DEFAULT_CLIENT_SETTINGS,
  normalizeClientSettings,
  parseFlaskBaseUrl,
  parseStoredClientSettings,
  resolveClientSettings
} from './client-settings'

// 配置用例直接注入环境值与存储文本，不修改进程环境，也不连接服务器。
const SAVED = { flaskBaseUrl: 'https://saved.example.test/api-root/', autoCheckUpdates: false }

describe('公开配置 URL 校验', () => {
  it.each(['http://127.0.0.1:5000', 'https://example.test/root/', 'http://[::1]:5000'])(
    '接受完整 HTTP(S) 地址 %s，保留服务路径',
    (value) => expect(parseFlaskBaseUrl(`  ${value}  `)).toBe(value)
  )

  it.each([
    undefined,
    42,
    '',
    '   ',
    '/relative',
    'localhost:5000',
    'http:example.test',
    'file:///tmp/server',
    'ftp://example.test',
    'http://',
    'https://user:secret@example.test'
  ])('拒绝非法或夹带凭据地址 %s，错误不回显原值', (value) => {
    expect(() => parseFlaskBaseUrl(value)).toThrow(
      expect.objectContaining({
        code: 'CLIENT_SETTINGS_INVALID',
        retryable: false
      })
    )
    try {
      parseFlaskBaseUrl(value)
    } catch (error) {
      expect(JSON.stringify(error)).not.toContain('secret')
    }
  })

  // B2 审查修复：长度上限与 Shared 契约同一常量，KV 存储不接受超大字符串。
  it('长度上限：恰好 2048 通过，2049 拒绝', () => {
    const base = 'http://127.0.0.1:5000/'
    expect(parseFlaskBaseUrl(base + 'a'.repeat(2048 - base.length))).toHaveLength(2048)
    expect(() => parseFlaskBaseUrl(base + 'a'.repeat(2049 - base.length))).toThrow(
      expect.objectContaining({ code: 'CLIENT_SETTINGS_INVALID' })
    )
  })
})

describe('配置归一与启动优先级', () => {
  it('正式默认值独立且不可修改；每次解析结果均可供设置页编辑', () => {
    expect(DEFAULT_CLIENT_SETTINGS).toEqual({
      flaskBaseUrl: 'http://127.0.0.1:5000',
      autoCheckUpdates: true
    })
    expect(Object.isFrozen(DEFAULT_CLIENT_SETTINGS)).toBe(true)
    const first = resolveClientSettings(null)
    first.flaskBaseUrl = 'https://changed.example.test'
    expect(resolveClientSettings(undefined)).toEqual(DEFAULT_CLIENT_SETTINGS)
  })

  it('已保存配置覆盖默认值，环境仅覆盖 URL 且不修改持久快照', () => {
    expect(resolveClientSettings(SAVED)).toEqual(SAVED)
    expect(resolveClientSettings(SAVED, 'https://env.example.test')).toEqual({
      flaskBaseUrl: 'https://env.example.test',
      autoCheckUpdates: false
    })
    expect(resolveClientSettings(null, 'http://127.0.0.1:5999')).toEqual({
      flaskBaseUrl: 'http://127.0.0.1:5999',
      autoCheckUpdates: true
    })
    expect(SAVED.flaskBaseUrl).toBe('https://saved.example.test/api-root/')
  })

  it.each(['', 'invalid', 'file:///tmp/server'])('显式非法环境 URL %s 必须拒绝初始化', (value) => {
    expect(() => resolveClientSettings(SAVED, value)).toThrow(
      expect.objectContaining({
        code: 'CLIENT_SETTINGS_INVALID',
        message: expect.stringContaining('EASYFILL_FLASK_BASE_URL')
      })
    )
  })

  it('旧模式及未知字段只在存储归一时丢弃，返回值只保留两项公开字段', () => {
    const legacy = {
      ...SAVED,
      backendConnection: 'mock',
      localDataPath: '/private/path',
      token: 'private-token'
    }
    expect(normalizeClientSettings(legacy)).toEqual(SAVED)
    expect(parseStoredClientSettings(JSON.stringify(legacy))).toEqual({ settings: SAVED })
  })

  it('缺失 KV 没有异常；损坏 JSON、非法结构、非法 URL 都报告恢复并可取默认值', () => {
    expect(parseStoredClientSettings(null)).toEqual({ settings: null })
    expect(parseStoredClientSettings(undefined)).toEqual({ settings: null })
    for (const raw of [
      '',
      '{broken',
      'null',
      '[]',
      '42',
      '{}',
      JSON.stringify({ ...SAVED, autoCheckUpdates: 'yes' }),
      JSON.stringify({ ...SAVED, flaskBaseUrl: 'not-a-url' })
    ]) {
      const result = parseStoredClientSettings(raw)
      expect(result.settings).toBeNull()
      expect(result.error).toMatchObject({ code: 'CLIENT_SETTINGS_INVALID', retryable: false })
      expect(resolveClientSettings(result.settings)).toEqual(DEFAULT_CLIENT_SETTINGS)
      expect(resolveClientSettings(result.settings, 'https://env.example.test').flaskBaseUrl).toBe(
        'https://env.example.test'
      )
    }
  })
})
