import {
  generationStreamEventSchema,
  generationWatchSnapshotSchema,
  type GenerationStreamEvent,
  type GenerationStreamPhase,
  type GenerationWatchSnapshot
} from '@shared/contracts/generation-stream'

// 生成流式会话（StreamSession）登记表【SSE 流式改造批次·步骤 8】。
//
// 模块定位：Main 进程内存态的"每任务一条"会话登记表，承担三件事——
// 1. 事件入口统一校验：real（SSE 解析器产物）与 mock（本地构造）的事件都必须先过
//   generationStreamEventSchema.safeParse，失败事件记日志丢弃、不让流崩溃（与
//   sse-parser"坏 JSON 返回原文"的容错约定衔接）；
// 2. 会话累积：delta 文本累加、phase 随 status 事件推进、终态事件封口（终态后到达的
//   事件按重放重复丢弃），供 tasks:watch-generation 随时读取快照；
// 3. 进程内订阅出口：主会话在 register-handlers 把 subscribe 的回调桥接到
//   webContents.send（tasks:generation-stream），service 本身不触碰 Renderer。
//
// 数据原则（计划 §2.2/§2.3）：实时增量只存在于内存与推送流，绝不写 SQLite；
// 推送负载 = 契约校验产物（snake_case 原样，不二次改名）。终态后会话保留
// （快照可读，支持页面 reload 恢复显示），直至页面离场时主会话调用 clear 清理。

/** 单个任务的流式会话状态（内存态；taskId 为本地任务 ID，非远端 UUID）。 */
export interface GenerationStreamSession {
  readonly taskId: string
  /** 最近一次 status 事件的工作流节点（会话开始时为首个节点 verify_files）。 */
  phase: GenerationStreamPhase
  /** 已累积的模型增量原文（delta 事件按序拼接）。 */
  text: string
  /** 会话创建时间（本次生成触发时刻，ISO +08:00 口径，与服务层 DTO 一致）。 */
  readonly startedAt: string
  /** 是否已收到终态事件（done/error/cancelled）；终态后快照保留至显式清理。 */
  terminal: boolean
}

/** 进程内事件订阅回调：taskId 为本地任务 ID，event 为契约校验后的推送负载。 */
export type GenerationStreamListener = (taskId: string, event: GenerationStreamEvent) => void

/**
 * 未校验的原始事件形状：real 路径直接来自 sse-parser（id 为字符串或 null），
 * mock 路径为本地构造（id 为数值）。契约校验通过前不进入会话与订阅出口。
 */
export interface RawGenerationStreamEvent {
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

/**
 * StreamSession 登记表：会话 Map + 订阅者集合。
 * 订阅者异常隔离：单个桥接回调抛错只记日志，不中断其余订阅者、不影响事件累积
 * （webContents.send 对已销毁窗口抛错属边界场景，不应反噬生成流本体）。
 */
export class GenerationStreamSessions {
  private readonly sessions = new Map<string, GenerationStreamSession>()
  private readonly listeners = new Set<GenerationStreamListener>()
  private readonly log: (message: string) => void

  constructor(log: (message: string) => void = (message) => console.warn(message)) {
    this.log = log
  }

  /** 注册进程内订阅者，返回解绑函数（主会话桥接 webContents.send 时使用）。 */
  subscribe(listener: GenerationStreamListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * 开始（或重开）一个任务的流式会话：生成触发成功后调用。重复 begin 是重开语义
   * （失败重试/重新执行的第二次生成需要全新累积，旧快照整体作废）。
   */
  begin(taskId: string, startedAt: string): void {
    this.sessions.set(taskId, {
      taskId,
      phase: 'verify_files',
      text: '',
      startedAt,
      terminal: false
    })
  }

  /**
   * 事件入口：契约校验 → 会话累积 → 订阅出口，三步一体。
   * 返回校验通过并入会的事件（调用方据此识别终态）；以下情况返回 null 且不入会：
   * - 会话不存在（未 begin 或已清理）：事件丢弃；
   * - 契约校验失败（坏 JSON 原文 / 未知事件类型 / id 非数值等）：记日志丢弃；
   * - 终态后到达的事件：按断线重连的重放重复丢弃，不二次累积文本。
   */
  apply(taskId: string, raw: RawGenerationStreamEvent): GenerationStreamEvent | null {
    const session = this.sessions.get(taskId)
    if (!session) {
      this.log(`[GenerationStream] 任务 ${taskId} 无流式会话，事件 ${raw.event} 已丢弃`)
      return null
    }
    const parsed = generationStreamEventSchema.safeParse({
      event: raw.event,
      id: normalizeEventId(raw.id),
      data: raw.data
    })
    if (!parsed.success) {
      // 坏事件不崩流：解析器对坏 JSON 已返回原文字符串，此处按契约裁决后丢弃。
      this.log(`[GenerationStream] 任务 ${taskId} 收到未通过契约校验的 ${raw.event} 事件，已丢弃`)
      return null
    }
    const event = parsed.data
    if (session.terminal) {
      this.log(`[GenerationStream] 任务 ${taskId} 已终态，重复事件 ${raw.event} 已丢弃`)
      return null
    }
    switch (event.event) {
      case 'status':
        session.phase = event.data.phase
        break
      case 'delta':
        session.text += event.data.text
        break
      case 'done':
      case 'error':
      case 'cancelled':
        session.terminal = true
        break
      case 'meta':
        // meta 携带请求与 Provider 元信息，不改变会话累积状态
        break
    }
    for (const listener of this.listeners) {
      try {
        listener(taskId, event)
      } catch (error) {
        // 单个订阅者（如已销毁窗口的桥接）异常只记日志，不反噬生成流与其余订阅者。
        this.log(`[GenerationStream] 任务 ${taskId} 的订阅回调抛错，已隔离：${String(error)}`)
      }
    }
    return event
  }

  /** tasks:watch-generation 的快照读取：无会话返回 null（含契约校验后的形状）。 */
  snapshot(taskId: string): GenerationWatchSnapshot | null {
    const session = this.sessions.get(taskId)
    if (!session) return null
    return generationWatchSnapshotSchema.parse({
      task_id: session.taskId,
      phase: session.phase,
      text: session.text,
      started_at: session.startedAt
    })
  }

  /** 显式清理（页面离场）：移除会话，后续事件因无会话被丢弃。 */
  clear(taskId: string): void {
    this.sessions.delete(taskId)
  }
}
