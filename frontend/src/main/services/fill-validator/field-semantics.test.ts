import { describe, expect, it } from 'vitest'
import {
  isValidEmailValue,
  isValidPhoneValue,
  looksLikeEmailLabel,
  looksLikePhoneLabel,
  pairDateRangeFields,
  type DateRangeFieldLike
} from './field-semantics'

// 标签启发式单测矩阵【阶段 8 步骤 2】
//
// 覆盖口径：命中/不命中/边界——"联系电话"命中"电话"、"电子邮箱"命中"邮箱"、
// "截止时间"不误配"结束时间"、"邮件地址"不命中邮箱关键词（保守清单：只有
// 邮箱/email/mail）、"从事专业"被 dataType 门挡在时间对之外等。
// 关键词清单是计划契约核对第 2 条冻结的保守集合：漏判/误判不构成缺陷口径。

/** 构造时间对配对输入（dataType 门与标签关键词的唯一载体）。 */
const dateField = (id: string, label: string): DateRangeFieldLike => ({
  id,
  label,
  dataType: 'date'
})

describe('looksLikePhoneLabel：电话类标签关键词', () => {
  it('命中：联系电话 / 手机号码 / 联系方式', () => {
    expect(looksLikePhoneLabel('联系电话')).toBe(true)
    expect(looksLikePhoneLabel('手机号码')).toBe(true)
    expect(looksLikePhoneLabel('紧急联系方式')).toBe(true)
  })

  it('不命中：无关键词标签与空串', () => {
    expect(looksLikePhoneLabel('姓名')).toBe(false)
    expect(looksLikePhoneLabel('电子邮箱')).toBe(false)
    expect(looksLikePhoneLabel('')).toBe(false)
  })
})

describe('looksLikeEmailLabel：邮箱类标签关键词', () => {
  it('命中：电子邮箱 / 邮箱 / E-mail（大小写不敏感）', () => {
    expect(looksLikeEmailLabel('电子邮箱')).toBe(true)
    expect(looksLikeEmailLabel('邮箱')).toBe(true)
    expect(looksLikeEmailLabel('E-mail 地址')).toBe(true)
    expect(looksLikeEmailLabel('Contact EMAIL')).toBe(true)
  })

  it('边界不命中："邮件地址"不含任何冻结关键词（邮箱/email/mail），保守放行', () => {
    // 关键词清单只有 邮箱/email/mail——"邮件"是另一个词，宁漏勿误
    expect(looksLikeEmailLabel('邮件地址')).toBe(false)
    expect(looksLikeEmailLabel('姓名')).toBe(false)
  })
})

describe('isValidPhoneValue：保守电话值格式', () => {
  it('命中：11 位手机号（1[3-9] 开头）与区号-号码座机形态', () => {
    expect(isValidPhoneValue('13812345678')).toBe(true)
    expect(isValidPhoneValue('19900001111')).toBe(true)
    expect(isValidPhoneValue('010-12345678')).toBe(true)
    expect(isValidPhoneValue('0755-1234567')).toBe(true)
  })

  it('不命中：号段非法 / 位数不足 / 无分隔座机 / 含多余字符（首尾空白容忍）', () => {
    expect(isValidPhoneValue('12812345678')).toBe(false) // 第二位 2，非 [3-9]
    expect(isValidPhoneValue('1381234567')).toBe(false) // 10 位
    expect(isValidPhoneValue('138123456789')).toBe(false) // 12 位
    expect(isValidPhoneValue('01012345678')).toBe(false) // 座机无区号分隔，保守不认
    expect(isValidPhoneValue('电话 13812345678')).toBe(false) // 含中文字符
    expect(isValidPhoneValue(' 13812345678 ')).toBe(true) // 首尾空白先 trim
  })
})

describe('isValidEmailValue：保守邮箱值格式', () => {
  it('命中：常规 user@domain 形态', () => {
    expect(isValidEmailValue('zhangsan@example.com')).toBe(true)
    expect(isValidEmailValue('张三@example.com')).toBe(true) // 本地段非 ASCII 合法
    expect(isValidEmailValue('a.b+c@sub.example.co')).toBe(true)
  })

  it('不命中：缺域名层级 / 缺本地段 / 含空白', () => {
    expect(isValidEmailValue('zhangsan@example')).toBe(false)
    expect(isValidEmailValue('@example.com')).toBe(false)
    expect(isValidEmailValue('zhang san@example.com')).toBe(false)
    expect(isValidEmailValue('zhangsan@example.')).toBe(false)
  })
})

describe('pairDateRangeFields：开始/结束时间对配对启发式', () => {
  it('命中：同上下文的开始/结束对（"开始时间"配"结束时间"）', () => {
    const pairs = pairDateRangeFields([
      dateField('f-start', '开始时间'),
      dateField('f-end', '结束时间')
    ])
    expect(pairs).toHaveLength(1)
    expect(pairs[0]).toMatchObject({
      start: { id: 'f-start' },
      end: { id: 'f-end' }
    })
  })

  it('多组并存按上下文精确配对：时间对与日期对各自成对不交叉', () => {
    const pairs = pairDateRangeFields([
      dateField('f-start-time', '开始时间'),
      dateField('f-end-time', '结束时间'),
      dateField('f-start-date', '开始日期'),
      dateField('f-end-date', '结束日期')
    ])
    expect(pairs.map((pair) => [pair.start.id, pair.end.id])).toEqual([
      ['f-start-time', 'f-end-time'],
      ['f-start-date', 'f-end-date']
    ])
  })

  it('带业务前缀也可配对：去除关键词后的剩余上下文一致（"合同开始日期"对"合同结束日期"）', () => {
    const pairs = pairDateRangeFields([
      dateField('f-c-start', '合同开始日期'),
      dateField('f-c-end', '合同结束日期')
    ])
    expect(pairs).toHaveLength(1)
  })

  it('边界不误配："截止时间"不含结束侧关键词（结束/至/到），与"开始时间"不成对', () => {
    const pairs = pairDateRangeFields([
      dateField('f-start', '开始时间'),
      dateField('f-deadline', '截止时间')
    ])
    expect(pairs).toHaveLength(0)
  })

  it('不命中：无关键词的日期对（"入学日期"对"毕业日期"）与单侧孤立字段', () => {
    expect(
      pairDateRangeFields([dateField('f-a', '入学日期'), dateField('f-b', '毕业日期')])
    ).toHaveLength(0)
    expect(pairDateRangeFields([dateField('f-start', '开始时间')])).toHaveLength(0)
    expect(pairDateRangeFields([dateField('f-end', '结束时间')])).toHaveLength(0)
  })

  it('dataType 门：含"从/到"关键词的非 date 字段不参与配对（"从事专业"对"到期时间"）', () => {
    const pairs = pairDateRangeFields([
      { id: 'f-major', label: '从事专业', dataType: 'string' },
      dateField('f-expire', '到期时间')
    ])
    expect(pairs).toHaveLength(0)
  })

  it('语义不明排除：标签同时命中两侧关键词（"开始至结束日期"）不参与配对', () => {
    const pairs = pairDateRangeFields([
      dateField('f-both', '开始至结束日期'),
      dateField('f-end', '结束日期')
    ])
    expect(pairs).toHaveLength(0)
  })

  it('上下文不一致不配："开始时间"对"到期时间"（去关键词后剩余文本不同）', () => {
    const pairs = pairDateRangeFields([
      dateField('f-start', '开始时间'),
      dateField('f-expire', '到期时间')
    ])
    expect(pairs).toHaveLength(0)
  })
})
