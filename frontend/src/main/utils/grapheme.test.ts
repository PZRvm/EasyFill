import { describe, expect, it } from 'vitest'
import { countGraphemes, splitGraphemes, takeGraphemes } from './grapheme'

// grapheme 工具测试【审查 B2 残余】：代理对与 ZWJ 组合序列不切开、
// 计数与截断口径一致；常规中文/ASCII 与码点口径等价。
describe('grapheme 工具（用户感知字符口径）', () => {
  it('代理对（emoji/扩展汉字）不被切开', () => {
    expect(splitGraphemes('你好🌍')).toHaveLength(3)
    expect(takeGraphemes('你好🌍世界', 3)).toBe('你好🌍')
    expect(countGraphemes('😀😀')).toBe(2)
  })

  it('ZWJ 组合序列按一个视觉字符计（grapheme 口径）', () => {
    // 家庭 emoji = 多个码点 + ZWJ 组成的一个视觉字符
    const family = '👨‍👩‍👧'
    expect(countGraphemes(family)).toBe(1)
    expect(takeGraphemes(`A${family}B`, 2)).toBe(`A${family}`)
  })

  it('常规中文与 ASCII 与码点口径等价；空串与边界', () => {
    expect(countGraphemes('')).toBe(0)
    expect(countGraphemes('abc')).toBe(3)
    expect(countGraphemes('四个中文字')).toBe(5)
    expect(takeGraphemes('任意', 0)).toBe('')
    expect(takeGraphemes('任意', 99)).toBe('任意')
  })
})
