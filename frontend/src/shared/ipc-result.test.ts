import { describe, expect, it } from 'vitest'
import { isIpcResult } from './ipc-result'

// 回归测试保证 Preload 的轻量结构守卫既接受合法信封，也拒绝畸形错误数据。
describe('IPC 结果信封守卫', () => {
  it('接受成功结果和完整 EasyFillError', () => {
    expect(isIpcResult({ ok: true, data: { id: 'result-1' } })).toBe(true)
    expect(
      isIpcResult({
        ok: false,
        error: {
          code: 'AUTH_REQUIRED',
          message: '请先登录',
          retryable: false,
          details: { source: 'session', attempt: 1 }
        }
      })
    ).toBe(true)
  })

  it('拒绝缺失错误字段或包含不可序列化详情的结果', () => {
    expect(isIpcResult({ ok: false, error: { code: 'BROKEN' } })).toBe(false)
    expect(
      isIpcResult({
        ok: false,
        error: {
          code: 'BROKEN',
          message: '错误详情无效',
          retryable: false,
          details: { callback: () => undefined }
        }
      })
    ).toBe(false)
  })
})
