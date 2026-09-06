// 敏感字段纯函数测试矩阵：证件 / 联系方式 / 住址命中、普通字段不命中、英文关键词大小写不敏感。
import { describe, expect, it } from 'vitest'
import { isSensitiveField } from './sensitive-fields'

describe('敏感字段保守关键词判定', () => {
  it('证件类 label 命中：证件号码 / 身份证号 / 护照号', () => {
    expect(isSensitiveField('证件号码')).toBe(true)
    expect(isSensitiveField('身份证号')).toBe(true)
    expect(isSensitiveField('护照号')).toBe(true)
  })

  it('联系方式类 label 命中：联系电话 / 手机号码 / 电子邮箱', () => {
    expect(isSensitiveField('联系电话')).toBe(true)
    expect(isSensitiveField('手机号码')).toBe(true)
    expect(isSensitiveField('电子邮箱')).toBe(true)
  })

  it('住址类 label 命中：家庭住址 / 通讯地址', () => {
    expect(isSensitiveField('家庭住址')).toBe(true)
    expect(isSensitiveField('通讯地址')).toBe(true)
  })

  it('英文关键词大小写不敏感：Email 地址 / EMAIL', () => {
    expect(isSensitiveField('Email 地址')).toBe(true)
    expect(isSensitiveField('EMAIL')).toBe(true)
  })

  it('普通 label 不命中：姓名 / 就读院校 / 项目简介', () => {
    expect(isSensitiveField('姓名')).toBe(false)
    expect(isSensitiveField('就读院校')).toBe(false)
    expect(isSensitiveField('项目简介')).toBe(false)
  })

  it('空白 label 恒为不敏感（安全默认值）', () => {
    expect(isSensitiveField('')).toBe(false)
    expect(isSensitiveField('   ')).toBe(false)
  })
})
