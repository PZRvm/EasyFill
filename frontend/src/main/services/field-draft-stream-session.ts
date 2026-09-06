import {
  fieldDraftStreamEventSchema,
  type FieldDraftStreamEvent
} from '@shared/contracts/generation-stream'
import {
  fieldDraftWatchSnapshotSchema,
  type FieldDraftSessionStatus,
  type FieldDraftWatchSnapshot
} from '@shared/contracts/task'

// 字段草稿流式会话（FieldDraftStreamSession）登记表【风险字段 AI 草稿批次·步骤 4】。
//
// 模块定位：镜像 generation-stream-session 的"每任务一条"内存会话登记表，承担
// 三件事——
// 1. 事件入口统一校验：real（草稿泵的 SSE 解析产物）与 mock（本地泵构造）的事件
//   都必须先过 fieldDraftStreamEventSchema.safeParse，失败事件记日志丢弃、不让
//   流崩溃（与生成流会话的容错约定一致）；
// 2. 会话累积：delta 草稿文本累加、终态事件封口（终态后到达的事件按重放重复
//   丢弃），done 以 result.draft_text 为权威终值覆盖累积（契约注释：delta 仅供
//   流式呈现，回填以 done 为准）；会话终态保留供 watch 快照查询，新触发整体
//   覆盖（重开语义：旧快照作废）；
// 3. 进程内订阅出口：主会话在 register-handlers 桥接为 tasks:field-draft-stream
//   单向推送（负载 {taskId, fieldId, event}），service 本身不触碰 Renderer。
//
// 数据原则（计划 §2.2/§2.3）：草稿是建议不是答案——实时增量只存在于内存与推送
// 流，绝不写 SQLite、绝不改任务状态；终值仍需人工 submitReview（manual_input）
// 才成为决策。本地合成终态（fail 方法）用于 request_id 错配防御与重连预算耗尽
// 的如实收束（草稿无服务端可查状态，不做对账，按可重试失败呈现）。

/** 单个任务的草稿会话状态（内存态；taskId 为本地任务 ID，非远端 UUID）。 */
export interface FieldDraftStreamSession {
  readonly taskId: string
  /** 本会话生成草稿的目标字段 ID（fieldId↔流的绑定来自 202 回执与推送包装）。 */
  fieldId: string
  /** 会话状态：streaming 进行中；done/error/cancelled 为终态（快照仍可读）。 */
  status: FieldDraftSessionStatus
  /** 已累积的草稿文本（delta 按序拼接；done 后为 result.draft_text 权威终值）。 */
  draftText: string
  /** 会话创建时间（本次草稿触发时刻，ISO +08:00 口径，与服务层 DTO 一致）。 */
  readonly startedAt: string
  /** 是否已收到终态事件；终态后快照保留至新触发覆盖或显式清理。 */
  terminal: boolean
}

/** 进程内草稿事件订阅回调：taskId/fieldId 为本地口径，event 为契约校验产物。 */
export type FieldDraftStreamListener = (
  taskId: string,
  fieldId: string,
  event: FieldDraftStreamEvent
) => void

/**
 * 未校验的原始事件形状：real 路径直接来自 sse-parser（id 为字符串或 null），
 * mock 路径为本地构造（id 为数值）。契约校验通过前不进入会话与订阅出口。
 */
export interface RawFieldDraftStreamEvent {
  event: string
  id: string | number | null
  data: unknown
}

/** SSE id 归一：十进制字符串转数值，其余形态原样交给契约 safeParse 裁决（必被拒绝）。 */
function normalizeEventId(id: string | number | null): string | number | null {
  if (typeof id === 'number') return id
  if (typeof id === 'string' && /^\d+$/.test(id)) return Number(id)
  return id
}

/** 本地合成 error 终态的错误载荷形状（不落库，仅收束会话与推送）。 */
export interface FieldDraftLocalFailure {
  code: string
  message: string
  retryable: boolean
}

/**
 * FieldDraftStreamSession 登记表：会话 Map + 订阅者集合。
 * 订阅者异常隔离：单个桥接回调抛错只记日志，不中断其余订阅者、不影响事件累积
 * （webContents.send 对已销毁窗口抛错属边界场景，不应反噬草稿流本体）。
 */
export class FieldDraftStreamSessions {
  private readonly sessions = new Map<string, FieldDraftStreamSession>()
  private readonly listeners = new Set<FieldDraftStreamListener>()
  private readonly log: (message: string) => void

  constructor(log: (message: string) => void = (message) => console.warn(message)) {
    this.log = log
  }

  /** 注册进程内订阅者，返回解绑函数（主会话桥接 webContents.send 时使用）。 */
  subscribe(listener: FieldDraftStreamListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * 开始（或重开）一个任务的草稿会话：触发受理成功后调用。终态会话被新触发
   * 整体覆盖（重开语义——失败重试/换字段重生的第二次草稿需要全新累积，旧快照
   * 整体作废）；在跑（非终态）会话的重复 begin 不会发生：触发层有本地并发守卫。
   */
  begin(taskId: string, fieldId: string, startedAt: string): void {
    this.sessions.set(taskId, {
      taskId,
      fieldId,
      status: 'streaming',
      draftText: '',
      startedAt,
      terminal: false
    })
  }

  /** 是否存在在跑（非终态）会话：触发层的本地并发守卫消费（与后端仲裁双保险）。 */
  isActive(taskId: string): boolean {
    const session = this.sessions.get(taskId)
    return session !== undefined && !session.terminal
  }

  /**
   * 事件入口：契约校验 → 会话累积 → 订阅出口，三步一体。
   * 返回校验通过并入会的事件（调用方据此识别终态与首条 meta）；以下情况返回
   * null 且不入会：
   * - 会话不存在（未 begin 或已清理）：事件丢弃；
   * - 契约校验失败（坏 JSON 原文 / 未知事件类型 / id 非数值等）：记日志丢弃；
   * - 终态后到达的事件：按断线重连的重放重复丢弃，不二次累积文本。
   */
  apply(taskId: string, raw: RawFieldDraftStreamEvent): FieldDraftStreamEvent | null {
    const session = this.sessions.get(taskId)
    if (!session) {
      this.log(`[FieldDraftStream] 任务 ${taskId} 无草稿会话，事件 ${raw.event} 已丢弃`)
      return null
    }
    const parsed = fieldDraftStreamEventSchema.safeParse({
      event: raw.event,
      id: normalizeEventId(raw.id),
      data: raw.data
    })
    if (!parsed.success) {
      // 坏事件不崩流：按契约裁决后丢弃（与生成流会话同口径）。
      this.log(`[FieldDraftStream] 任务 ${taskId} 收到未通过契约校验的 ${raw.event} 事件，已丢弃`)
      return null
    }
    const event = parsed.data
    if (session.terminal) {
      this.log(`[FieldDraftStream] 任务 ${taskId} 草稿会话已终态，重复事件 ${raw.event} 已丢弃`)
      return null
    }
    switch (event.event) {
      case 'delta':
        session.draftText += event.data.text
        break
      case 'done':
        // done 携带终态权威文本：覆盖 delta 累积（流式呈现与权威值可能存在
        // 尾差，回填以 result.draft_text 为准——契约注释口径）。
        session.status = 'done'
        session.draftText = event.data.result.draft_text
        session.terminal = true
        break
      case 'error':
        session.status = 'error'
        session.terminal = true
        break
      case 'cancelled':
        session.status = 'cancelled'
        session.terminal = true
        break
      case 'meta':
      case 'status':
        // meta 携带请求元信息、status 携带工作流节点，均不改变会话累积状态
        // （快照不呈现 phase，节点事件仅供 Renderer 过程展示）。
        break
    }
    for (const listener of this.listeners) {
      try {
        listener(taskId, session.fieldId, event)
      } catch (error) {
        // 单个订阅者（如已销毁窗口的桥接）异常只记日志，不反噬草稿流与其余订阅者。
        this.log(`[FieldDraftStream] 任务 ${taskId} 的草稿订阅回调抛错，已隔离：${String(error)}`)
      }
    }
    return event
  }

  /**
   * 本地合成 error 终态：request_id 错配防御（重连跨总线替换错流）与重连预算
   * 耗尽（传输层致命失败）时调用。合成的 error 事件经契约校验后照常广播，
   * Renderer 收到的是与其他 error 同形态的负载（不伪造续传、如实失败可重试）。
   */
  fail(taskId: string, failure: FieldDraftLocalFailure): void {
    const session = this.sessions.get(taskId)
    if (!session || session.terminal) return
    const synthesized = fieldDraftStreamEventSchema.parse({
      event: 'error',
      id: 0,
      data: { error: failure, last_seq: 0 }
    })
    session.status = 'error'
    session.terminal = true
    for (const listener of this.listeners) {
      try {
        listener(taskId, session.fieldId, synthesized)
      } catch (error) {
        this.log(`[FieldDraftStream] 任务 ${taskId} 的草稿订阅回调抛错，已隔离：${String(error)}`)
      }
    }
  }

  /** tasks:watch-field-draft 的快照读取：无会话返回 null（含契约校验后的形状）。 */
  snapshot(taskId: string): FieldDraftWatchSnapshot | null {
    const session = this.sessions.get(taskId)
    if (!session) return null
    return fieldDraftWatchSnapshotSchema.parse({
      taskId: session.taskId,
      fieldId: session.fieldId,
      status: session.status,
      draftText: session.draftText,
      startedAt: session.startedAt
    })
  }

  /** 显式清理（页面离场）：移除会话，后续事件因无会话被丢弃。 */
  clear(taskId: string): void {
    this.sessions.delete(taskId)
  }
}
