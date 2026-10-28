import { normalizeEasyFillError } from '@shared/errors'

// 后台事件泵公共骨架（AI 草稿批次审查修复 L2/L5，2026-09-06）。
//
// 抽取前形态：easyfill-service 内三份同构消费泵（生成/填表分析/字段草稿）与
// 三张每任务 AbortController 表 + 三个 fire-and-forget 包装——传输语义（契约
// 校验丢弃、终态先 abort 后收尾、致命失败口径）变更需三处同步（审查条目 L2），
// 且单类后台执行域持续膨胀（L5）。本模块沉淀两件公共件：
//
// 1. ``StreamPumpDomain``：单类执行域的"中止控制器表 + fire-and-forget 包装"。
//    - run(taskId, pump, context?)：登记控制器、后台运行泵体；泵体异常归一后交
//      域级 onPumpError 收尾（收尾自身异常二次兜底记日志，不产生未处理拒绝）；
//      finally 按控制器同一性摘除登记（防误删后续新泵）。
//    - abort/abortAll：取消订阅（正常收束路径 = 泵体收到 abort 后以正常返回
//      收尾，不走 onPumpError）。
// 2. ``consumeSseStream``：SSE 消费循环骨架。事件先经调用方 apply（契约校验/
//    会话入表，坏事件返回 null 丢弃不崩流）；onApplied 内用工具方法 defer
//    登记终态收尾动作、abort 主动结束订阅（未到终态的断开由传输层自动重连
//    续传）；订阅 resolve 后执行 deferred 收尾；致命传输失败（重连预算耗尽等）
//    交 onFatal（恢复对账/失败落库/会话收束按域各异）。
//
// 边界：本模块不触碰 Renderer、不落库、不理解任何事件契约——契约与终态语义
// 全部由调用方闭包提供（保持各泵的既有可观察行为与日志文案）。

/** 传输层原始 SSE 事件形状（sse-parser 产物；id 为字符串或 null）。 */
export interface RawSseEvent {
  event: string
  id: string | number | null
  data: unknown
}

/** openEventStream 的最小调用形状（BackendClient 的结构子集，便于测试注入）。 */
export type OpenEventStream = (
  streamPath: string,
  options: { signal: AbortSignal; onEvent: (sse: RawSseEvent) => void }
) => Promise<void>

/**
 * SSE 消费循环骨架：apply → onApplied（defer/abort）→ resolve 后收尾；致命失败走 onFatal。
 * 返回值仅供测试观察，生产调用方 fire-and-forget。
 */
export async function consumeSseStream<ParsedEvent>(
  open: OpenEventStream,
  streamPath: string,
  controller: AbortController,
  handlers: {
    /** 事件入口校验/入会：返回 null 表示丢弃（坏事件不崩流）。 */
    apply: (raw: RawSseEvent) => ParsedEvent | null
    /** 已入会事件的路由：终态时调用 tools.abort() 结束订阅、tools.defer(action)
     *  登记收尾（收尾在订阅收束后执行，保持 onEvent 回调同步轻量）。 */
    onApplied: (
      event: ParsedEvent,
      tools: { defer: (action: () => Promise<void> | void) => void; abort: () => void }
    ) => void
    /** 可选连接代次守卫：旧连接的事件与收尾不再影响当前状态。 */
    isCurrent?: () => boolean
    /** 致命传输失败（重连预算耗尽等）：按域收束（恢复对账/失败落库/会话 fail）。 */
    onFatal: (error: unknown) => void
  }
): Promise<void> {
  // 终态收尾动作在订阅收束后执行；ref 容器承载防 TS 控制流收窄成 null。
  const finish: { action: (() => Promise<void> | void) | null } = { action: null }
  try {
    await open(streamPath, {
      signal: controller.signal,
      onEvent: (sse) => {
        if (controller.signal.aborted || handlers.isCurrent?.() === false) return
        const applied = handlers.apply(sse)
        if (applied === null) return
        handlers.onApplied(applied, {
          defer: (action) => {
            finish.action = action
          },
          abort: () => controller.abort()
        })
      }
    })
  } catch (error) {
    if (!controller.signal.aborted && handlers.isCurrent?.() !== false) handlers.onFatal(error)
    return
  }
  if (finish.action && handlers.isCurrent?.() !== false) await finish.action()
}

/**
 * 单类后台事件泵执行域：每任务一条中止控制器 + fire-and-forget 包装 + 域级
 * 异常收尾。三个域（生成流/分析流/草稿流）各持一个实例，替代原先三张
 * Aborters 表与三个同构包装方法。
 */
export class StreamPumpDomain {
  private readonly aborters = new Map<string, AbortController>()

  constructor(
    /** 泵体日志前缀（生成流/分析流/草稿流）——保持既有日志文案可检索。 */
    private readonly pumpLabel: string,
    /** 收尾失败的兜底日志前缀（对齐既有"生成失败落库未完成/分析异常对账未完成"）。 */
    private readonly finishErrorLabel: string,
    /** 泵体异常的域级收尾（失败落库/恢复对账/会话 fail）；context 为 run 传入的
     *  每运行上下文（如分析泵的 formSchema）。 */
    private readonly onPumpError: (
      taskId: string,
      error: unknown,
      context: unknown
    ) => void | Promise<void>,
    private readonly log: (message: string, ...details: unknown[]) => void = (
      message,
      ...details
    ) => console.error(message, ...details),
    /** 连接范围变化时，旧执行体的异常不应收尾当前状态。 */
    private readonly currentScope: () => unknown = () => undefined
  ) {}

  /** 启动一次后台泵：登记控制器 → 后台运行 → 异常收尾 → 同一性摘除。 */
  run(
    taskId: string,
    pump: (controller: AbortController) => Promise<void>,
    context: unknown = undefined
  ): void {
    const scope = this.currentScope()
    const controller = new AbortController()
    this.aborters.set(taskId, controller)
    void (async () => {
      try {
        await pump(controller)
      } catch (error) {
        if (scope !== this.currentScope()) return
        this.log(`[EasyFillService] ${this.pumpLabel}后台执行异常：${taskId}`, error)
        try {
          await this.onPumpError(taskId, normalizeEasyFillError(error), context)
        } catch (finishError) {
          // 收尾自身异常（如 close() 已关库的 teardown 竞态）：只记日志，不产生未处理拒绝。
          this.log(`[EasyFillService] ${this.finishErrorLabel}：${taskId}`, finishError)
        }
      } finally {
        if (this.aborters.get(taskId) === controller) {
          this.aborters.delete(taskId)
        }
      }
    })()
  }

  /** 中止该任务的在跑泵并摘除登记（无在跑为空操作）。 */
  abort(taskId: string): void {
    this.aborters.get(taskId)?.abort()
    this.aborters.delete(taskId)
  }

  /** 全量中止（close() 清理路径）。 */
  abortAll(): void {
    for (const controller of this.aborters.values()) controller.abort()
    this.aborters.clear()
  }
}
