import { describe, expect, it } from 'vitest'
import { formatBytes, formatTaskTimestamp } from './index'

describe('formatBytes', () => {
  it('1 KB 以下直接以字节展示', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1023)).toBe('1023 B')
  })

  it('KB 档向上取整，MB 档保留一位小数', () => {
    expect(formatBytes(1024)).toBe('1 KB')
    expect(formatBytes(1536)).toBe('2 KB')
    // 1 MB 差一个字节仍停留在 KB 档，并进位到 1024 KB。
    expect(formatBytes(1048575)).toBe('1024 KB')
    expect(formatBytes(1048576)).toBe('1.0 MB')
    expect(formatBytes(8_912_896)).toBe('8.5 MB')
    expect(formatBytes(10_485_760)).toBe('10.0 MB')
  })
})

describe('formatTaskTimestamp', () => {
  it('按 zh-CN 两位月/日与时:分展示任务时间戳', () => {
    // 期望值从本地时区分量推导（Intl 同样按本地时区格式化），保证测试跨时区稳定。
    const pad = (value: number): string => String(value).padStart(2, '0')
    for (const instant of ['2026-08-17T12:34:00.000Z', '2026-01-05T09:07:00.000Z']) {
      const localTime = new Date(instant)
      const expected = [
        `${pad(localTime.getMonth() + 1)}/${pad(localTime.getDate())}`,
        `${pad(localTime.getHours())}:${pad(localTime.getMinutes())}`
      ].join(' ')
      expect(formatTaskTimestamp(instant)).toBe(expected)
    }
  })
})
