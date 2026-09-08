// 用户感知字符（grapheme cluster）工具【审查 B2 残余收敛，2026-09-08】。
//
// 背景：JS 字符串的 length/slice 按 UTF-16 code unit 计数——代理对（emoji/
// 扩展汉字）会被从中间切开产出乱码；码点口径（Array.from）解决代理对，但
// ZWJ 组合序列（如家庭 emoji，多码点一个视觉字符）仍可能被切开。本模块按
// Intl.Segmenter 的 grapheme 粒度切分，供"按字数截断/计数"的场景共用
// （版本提示词摘要 toPromptSnippet 与 fill-validator 的 length 规则——
// 两处口径同源，见审查 B2）。
//
// 环境兜底：Node 22 原生支持 Intl.Segmenter；万一运行时缺失则退回码点
// 口径（Array.from），保持"至少不切开代理对"的下限行为并如实注释。

type GraphemeSegmenter = { segment(input: string): Iterable<{ segment: string }> }

function resolveSegmenter(): GraphemeSegmenter | null {
  const SegmenterConstructor = (
    Intl as unknown as {
      Segmenter?: new (locale: string, options: { granularity: 'grapheme' }) => GraphemeSegmenter
    }
  ).Segmenter
  if (SegmenterConstructor === undefined) return null
  return new SegmenterConstructor('zh', { granularity: 'grapheme' })
}

const segmenter = resolveSegmenter()

/** 按用户感知字符切分为数组（grapheme 口径；缺失 Segmenter 时退回码点口径）。 */
export function splitGraphemes(value: string): string[] {
  if (segmenter !== null) {
    return Array.from(segmenter.segment(value), (part) => part.segment)
  }
  return Array.from(value)
}

/** 按用户感知字符计数（length 规则与摘要截断共用口径）。 */
export function countGraphemes(value: string): number {
  return splitGraphemes(value).length
}

/** 按用户感知字符截取前 count 个（不会切开代理对/组合序列）。 */
export function takeGraphemes(value: string, count: number): string {
  if (count <= 0) return ''
  return splitGraphemes(value).slice(0, count).join('')
}
