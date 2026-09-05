// SSE（Server-Sent Events）流式解析器【SSE 流式改造批次·步骤 7】。
//
// 模块定位：纯函数解析器（工厂持内部缓冲），输入 Uint8Array 增量字节，输出已完整的
// {event, id, data} 事件。不依赖任何 Electron/Node 专用 API（仅用运行时内置的
// TextDecoder），因此可被 Main 进程的 fetch 消费循环直接内联使用。
//
// 为什么手写而不用 EventSource：生成事件流端点要求 Authorization 头，而浏览器规范
// 的 EventSource 不支持自定义请求头（frontend-structure §9 推送模式约束）。
//
// SSE 规范要点（WHATWG HTML §9.2.6）与本实现的对应：
// - 事件以空行分隔；空行触发"派发"，无任何 data 行的事件块不派发（心跳即此形态）；
// - 字段行 `field: value`，值只剥一个前导空格；无冒号行视为空值字段；
// - `data:` 多行以 \n 连接；`event:` 缺省为 "message"；`id:` 含 NUL 按规范忽略；
// - `retry:` 与未知字段忽略——重连节奏由 client.openEventStream 自管；
// - 行终止符支持 LF、CRLF 与孤立 CR；跨 chunk 撕裂（含 CRLF 被切成 "\r" | "\n"、
//   多字节 UTF-8 字符被拦腰切断）由内部缓冲消化，不会产生错行或替换字符。
//   已知取舍：流末尾悬置的孤立 CR（等不到下一字节判定 CR/CRLF）连同其未终结的
//   事件块一并丢弃——真实服务端以 LF/CRLF 收尾，此形态不会出现。
//
// data 载荷的容错约定（本模块设计决策）：多行 data 连接后先尝试 JSON.parse，成功则
// 产出解析结果（对象/数组/数值等），失败则原样返回连接后的字符串——坏事件不会让
// 整个流崩溃，是否丢弃交由消费方（步骤 8 的 generationStreamEventSchema 校验）裁决。

/** 单个已完整的 SSE 事件（原始形状，不做业务校验）。 */
export interface SseEvent {
  /** 事件类型（`event:` 字段值；缺省 "message"，对齐 SSE 规范默认事件名）。 */
  event: string
  /** 事件 id（`id:` 字段值，原始字符串不转数值）；本事件块未携带 id 行时为 null。 */
  id: string | null
  /**
   * 事件 data：JSON.parse 成功时为解析结果（供契约 Schema 直接校验），
   * 失败时为多行连接后的原始字符串。
   */
  data: unknown
}

/** 解析器实例形状：push 一次增量字节，返回本次新完成的全部事件（可能为空数组）。 */
export interface SseParser {
  push(chunk: Uint8Array): SseEvent[]
}

/** SSE 规范要求忽略含 NUL 的 id 行（历史遗留的攻击面防御）；以代码构造避免源文件混入控制字符。 */
const NUL = String.fromCharCode(0)

/**
 * 创建 SSE 解析器。每个流连接各建一个实例——断线重连后缓冲不跨连接复用
 * （服务端按 Last-Event-ID 重放缺失事件，旧缓冲无继续消费的价值）。
 */
export function createSseParser(): SseParser {
  // 流式解码器：跨 chunk 的多字节 UTF-8 序列由 decoder 内部暂存，不会产生替换字符。
  const decoder = new TextDecoder('utf-8')
  // 已解码但尚未出现行终止符的文本缓冲（跨 chunk 撕裂的行在这里等待补齐）。
  let pending = ''
  // 当前事件块已累积的字段状态（空行时清空重来）。
  let eventType = ''
  let eventId: string | null = null
  let dataLines: string[] = []

  /** data 容错解析：见模块头注释的 JSON 优先 / 原文兜底约定。 */
  const parseData = (raw: string): unknown => {
    try {
      return JSON.parse(raw) as unknown
    } catch {
      return raw
    }
  }

  /**
   * 从缓冲中取出下一行（含行终止符消化）。
   * 返回 null 表示暂无完整行：无终止符，或末尾只剩孤立 CR（可能是跨 chunk
   * 撕裂的 CRLF 前半，必须等下一块到达才能判定，否则会产生一条幽灵空行）。
   */
  const takeLine = (): string | null => {
    let terminator = -1
    for (let i = 0; i < pending.length; i += 1) {
      const ch = pending[i]
      if (ch === '\n' || ch === '\r') {
        terminator = i
        break
      }
    }
    if (terminator === -1) return null
    if (pending[terminator] === '\r') {
      // 孤立 CR 落在缓冲末尾：等待下一块判定是 CR 还是 CRLF。
      if (terminator === pending.length - 1) return null
      if (pending[terminator + 1] === '\n') {
        const line = pending.slice(0, terminator)
        pending = pending.slice(terminator + 2)
        return line
      }
    }
    // LF、CRLF（非末尾）与孤立 CR 统一按单终止符消化。
    const line = pending.slice(0, terminator)
    pending = pending.slice(terminator + 1)
    return line
  }

  /** 消化一行：返回新完成的事件；非空行且非分隔行时返回 null。 */
  const processLine = (line: string): SseEvent | null => {
    if (line === '') {
      // 空行 = 事件分隔符。无 data 行的事件块（纯注释/心跳/纯 id 块）不派发。
      if (dataLines.length === 0) {
        eventType = ''
        eventId = null
        return null
      }
      const event: SseEvent = {
        event: eventType === '' ? 'message' : eventType,
        id: eventId,
        data: parseData(dataLines.join('\n'))
      }
      eventType = ''
      eventId = null
      dataLines = []
      return event
    }
    // 注释行（": ping" 心跳等）：整体忽略，但已经累积的半成品事件保持不动，
    // 待真正的空行再决定派发与否。
    if (line.startsWith(':')) return null
    const colonIndex = line.indexOf(':')
    const field = colonIndex === -1 ? line : line.slice(0, colonIndex)
    let value = colonIndex === -1 ? '' : line.slice(colonIndex + 1)
    // SSE 规范：字段值只剥一个前导空格，第二个空格起属于值本身。
    if (value.startsWith(' ')) value = value.slice(1)
    switch (field) {
      case 'event':
        eventType = value
        break
      case 'data':
        dataLines.push(value)
        break
      case 'id':
        if (!value.includes(NUL)) eventId = value
        break
      default:
        // retry: / 未知字段忽略——重连节奏由 openEventStream 自管。
        break
    }
    return null
  }

  return {
    push(chunk: Uint8Array): SseEvent[] {
      pending += decoder.decode(chunk, { stream: true })
      const events: SseEvent[] = []
      let line = takeLine()
      while (line !== null) {
        const event = processLine(line)
        if (event !== null) events.push(event)
        line = takeLine()
      }
      return events
    }
  }
}
