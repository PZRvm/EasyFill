import { describe, expect, it, vi } from 'vitest'
import { generationWatchSnapshotSchema } from '@shared/contracts/generation-stream'
import {
  GenerationStreamSessions,
  type GenerationStreamListener
} from './generation-stream-session'

// StreamSession 登记表单元测试【SSE 流式改造批次·步骤 8】：
// 覆盖快照形状（契约校验产物、snake_case 原样）、事件累积（status 推进 phase、
// delta 拼接 text）、容错口径（无会话/坏事件/终态重放重复均丢弃不崩流）、
// 订阅出口（回调收到校验后事件、解绑后不再收到、订阅者异常被隔离）与显式清理。

/** 服务端事件形状的最小合法 meta 载荷。 */
const META_DATA = {
  request_id: 'req-1',
  task_id: 'remote-uuid-1',
  analysis_version: 1,
  provider: { provider_id: 'mock', model_id: 'easyfill-direct-mock-v1' },
  replayed: false
}

describe('GenerationStreamSessions 快照与会话生命周期', () => {
  it('begin 后快照为首个节点 + 空文本；无会话与清理后返回 null', () => {
    const sessions = new GenerationStreamSessions()
    sessions.begin('task-1', '2026-09-05T10:00:00+08:00')
    expect(sessions.snapshot('task-1')).toEqual({
      task_id: 'task-1',
      phase: 'verify_files',
      text: '',
      started_at: '2026-09-05T10:00:00+08:00'
    })
    // 快照必须始终通过冻结契约（watch-generation 的返回形状）。
    expect(() => generationWatchSnapshotSchema.parse(sessions.snapshot('task-1'))).not.toThrow()

    expect(sessions.snapshot('task-other')).toBeNull()
    sessions.clear('task-1')
    expect(sessions.snapshot('task-1')).toBeNull()
  })

  it('重复 begin 是重开语义：旧累积整体作废，重新从空文本起步', () => {
    const sessions = new GenerationStreamSessions()
    sessions.begin('task-1', '2026-09-05T10:00:00+08:00')
    sessions.apply('task-1', { event: 'delta', id: 1, data: { seq: 1, text: '第一段' } })
    sessions.begin('task-1', '2026-09-05T11:00:00+08:00')
    expect(sessions.snapshot('task-1')).toMatchObject({ text: '', phase: 'verify_files' })
  })
})

describe('GenerationStreamSessions 事件入口', () => {
  it('SSE 原始形状（字符串 id）经契约校验入会：status 推进 phase、delta 拼接 text', () => {
    const sessions = new GenerationStreamSessions()
    sessions.begin('task-1', '2026-09-05T10:00:00+08:00')
    // sse-parser 产物形态：id 为字符串、data 已 JSON.parse。
    expect(sessions.apply('task-1', { event: 'meta', id: '1', data: META_DATA })).toMatchObject({
      event: 'meta'
    })
    expect(
      sessions.apply('task-1', {
        event: 'status',
        id: '2',
        data: { phase: 'adapt_inputs', started_at: '2026-09-05T10:00:01+08:00' }
      })
    ).toMatchObject({ event: 'status' })
    expect(sessions.snapshot('task-1')).toMatchObject({ phase: 'adapt_inputs', text: '' })
    sessions.apply('task-1', { event: 'delta', id: '3', data: { seq: 3, text: '第一段' } })
    sessions.apply('task-1', { event: 'delta', id: '4', data: { seq: 4, text: '第二段' } })
    expect(sessions.snapshot('task-1')).toMatchObject({ text: '第一段第二段' })
  })

  it('坏事件丢弃不崩流：未知事件类型 / 缺字段 / 非数值 id / 坏 JSON 原文', () => {
    const log = vi.fn()
    const sessions = new GenerationStreamSessions(log)
    sessions.begin('task-1', '2026-09-05T10:00:00+08:00')
    const listener = vi.fn()
    sessions.subscribe(listener)

    // 未知事件类型（心跳注释行不会产出事件，此处模拟协议外的 event 名）。
    expect(sessions.apply('task-1', { event: 'progress', id: '1', data: {} })).toBeNull()
    // delta 缺 seq 字段：契约拒绝。
    expect(sessions.apply('task-1', { event: 'delta', id: '2', data: { text: 'x' } })).toBeNull()
    // id 为 null（事件块未携带 id 行）：契约要求数值，拒绝。
    expect(
      sessions.apply('task-1', {
        event: 'status',
        id: null,
        data: { phase: 'validate', started_at: 't' }
      })
    ).toBeNull()
    // 坏 JSON 的 data 为原始字符串（sse-parser 约定）：必然拒绝。
    expect(sessions.apply('task-1', { event: 'delta', id: '3', data: 'not-json' })).toBeNull()

    // 全部被丢弃：会话状态与订阅出口零污染。
    expect(sessions.snapshot('task-1')).toMatchObject({ phase: 'verify_files', text: '' })
    expect(listener).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalled()
  })

  it('无会话的事件丢弃（未 begin / 已清理），不产生副作用', () => {
    const sessions = new GenerationStreamSessions()
    expect(
      sessions.apply('task-1', { event: 'delta', id: '1', data: { seq: 1, text: 'x' } })
    ).toBeNull()
    sessions.begin('task-1', '2026-09-05T10:00:00+08:00')
    sessions.clear('task-1')
    expect(
      sessions.apply('task-1', { event: 'delta', id: '1', data: { seq: 1, text: 'x' } })
    ).toBeNull()
  })

  it('终态事件封口：done/error/cancelled 后到达的事件按重放重复丢弃', () => {
    const sessions = new GenerationStreamSessions()
    sessions.begin('task-1', '2026-09-05T10:00:00+08:00')
    const done = sessions.apply('task-1', {
      event: 'done',
      id: '5',
      data: {
        result: {
          task_id: 'remote-uuid-1',
          status: 'completed',
          analysis_version: 1,
          markdown: '# 全文',
          artifact_meta: {
            artifact_type: 'markdown',
            content_hash: 'a'.repeat(64),
            character_count: 4
          }
        }
      }
    })
    expect(done).toMatchObject({ event: 'done' })
    // 断线重连场景：服务端重放的终态与迟到 delta 都不得二次累积。
    expect(
      sessions.apply('task-1', { event: 'delta', id: '6', data: { seq: 6, text: '迟到' } })
    ).toBeNull()
    expect(
      sessions.apply('task-1', {
        event: 'done',
        id: '5',
        data: {
          result: {
            task_id: 'remote-uuid-1',
            status: 'completed',
            analysis_version: 1,
            markdown: '# 全文',
            artifact_meta: {
              artifact_type: 'markdown',
              content_hash: 'a'.repeat(64),
              character_count: 4
            }
          }
        }
      })
    ).toBeNull()
    // 终态后快照保留（页面 reload 恢复显示依赖），清理前可读。
    expect(sessions.snapshot('task-1')).toMatchObject({ text: '' })
  })
})

describe('GenerationStreamSessions 订阅出口', () => {
  it('订阅者收到契约校验后的事件（snake_case 原样）；解绑后不再收到', () => {
    const sessions = new GenerationStreamSessions()
    const received: Array<{ taskId: string; event: string }> = []
    const listener: GenerationStreamListener = (taskId, event) => {
      received.push({ taskId, event: event.event })
    }
    const unsubscribe = sessions.subscribe(listener)
    sessions.begin('task-1', '2026-09-05T10:00:00+08:00')
    sessions.apply('task-1', { event: 'meta', id: '1', data: META_DATA })
    sessions.apply('task-1', { event: 'delta', id: '2', data: { seq: 2, text: '增量' } })
    unsubscribe()
    sessions.apply('task-1', { event: 'delta', id: '3', data: { seq: 3, text: '再增量' } })
    expect(received).toEqual([
      { taskId: 'task-1', event: 'meta' },
      { taskId: 'task-1', event: 'delta' }
    ])
  })

  it('订阅者抛错被隔离：其余订阅者仍收到事件，会话累积不受影响', () => {
    const log = vi.fn()
    const sessions = new GenerationStreamSessions(log)
    const good = vi.fn()
    sessions.subscribe(() => {
      throw new Error('已销毁窗口的桥接异常')
    })
    sessions.subscribe(good)
    sessions.begin('task-1', '2026-09-05T10:00:00+08:00')
    expect(
      sessions.apply('task-1', { event: 'delta', id: '1', data: { seq: 1, text: '增量' } })
    ).toMatchObject({ event: 'delta' })
    expect(good).toHaveBeenCalledTimes(1)
    expect(sessions.snapshot('task-1')).toMatchObject({ text: '增量' })
    expect(log).toHaveBeenCalled()
  })
})
