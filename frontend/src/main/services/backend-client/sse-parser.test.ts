import { describe, expect, it } from 'vitest'
import { createSseParser, type SseEvent } from './sse-parser'

// sse-parser 单元测试【SSE 流式改造批次·步骤 7】：
// 覆盖多事件字节流在随机切分点下的解析正确性、跨 chunk 撕裂（行内撕裂 + CRLF 撕裂 +
// 多字节 UTF-8 撕裂）、多行 data 连接、CRLF 行终止、心跳注释行忽略、data JSON 容错
// 与 SSE 规范边角（缺省事件名 / 无 data 不派发 / 只剥一个前导空格 / NUL id 忽略）。
// 随机切分使用固定种子的 mulberry32 伪随机，保证用例可重复（禁止 Math.random）。

/** 固定种子伪随机（mulberry32）：切分点确定可复现。 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 把整段 SSE 文本按随机大小切块并逐块喂入解析器，返回全部完成事件。 */
function feedRandomChunks(raw: string, seed = 20260905): SseEvent[] {
  const random = mulberry32(seed)
  const bytes = new TextEncoder().encode(raw)
  const parser = createSseParser()
  const events: SseEvent[] = []
  let offset = 0
  while (offset < bytes.length) {
    // 切分点取 1..7 字节：既覆盖单字节级撕裂，也覆盖"半行一喂"的常见形态。
    const size = 1 + Math.floor(random() * 7)
    const end = Math.min(offset + size, bytes.length)
    events.push(...parser.push(bytes.slice(offset, end)))
    offset = end
  }
  return events
}

describe('sse-parser 基础解析', () => {
  it('单块喂入多个事件：空行分隔、id/event/data 字段逐一生效', () => {
    const raw =
      'event: meta\n' +
      'id: 1\n' +
      'data: {"request_id":"req_1","task_id":"t1"}\n' +
      '\n' +
      'event: delta\n' +
      'id: 2\n' +
      'data: {"seq":2,"text":"第一段"}\n' +
      '\n'
    const events = createSseParser().push(new TextEncoder().encode(raw))

    expect(events).toEqual([
      { event: 'meta', id: '1', data: { request_id: 'req_1', task_id: 't1' } },
      { event: 'delta', id: '2', data: { seq: 2, text: '第一段' } }
    ])
  })

  it('多行 data 以换行连接后再做 JSON 解析（连接结果必须是合法 JSON）', () => {
    const raw = 'event: status\nid: 3\ndata: {"phase":\ndata: "generate_output"}\n\n'
    const events = createSseParser().push(new TextEncoder().encode(raw))

    expect(events).toEqual([{ event: 'status', id: '3', data: { phase: 'generate_output' } }])
  })

  it('心跳注释行被忽略：纯注释块不产生事件，也不破坏相邻事件', () => {
    const raw = ': ping\n\n' + ':ping without space\n\n' + 'event: delta\ndata: {"seq":9}\n\n'
    const events = feedRandomChunks(raw)

    expect(events).toEqual([{ event: 'delta', id: null, data: { seq: 9 } }])
  })

  it('行尾 CRLF 与整流 CRLF 均按单终止符消化（不产生幽灵空行/半行）', () => {
    const raw =
      'event: meta\r\n' +
      'id: 1\r\n' +
      'data: {"task_id":"t1"}\r\n' +
      '\r\n' +
      'event: done\r\n' +
      'id: 4\r\n' +
      'data: {"result":{}}\r\n' +
      '\r\n'
    const events = feedRandomChunks(raw)

    expect(events.map((e) => [e.event, e.id])).toEqual([
      ['meta', '1'],
      ['done', '4']
    ])
    expect(events[1]?.data).toEqual({ result: {} })
  })

  it('孤立 CR 同样是合法行终止符（防御性规范覆盖，服务端不会主动发送）', () => {
    // 末块以 \r\r\n 收尾：data 行由孤立 CR 终结，随后空行（\r\n）触发派发。
    const raw = 'event: delta\rdata: {"seq":7}\r\revent: done\rdata: {"ok":true}\r\r\n'
    const events = createSseParser().push(new TextEncoder().encode(raw))

    expect(events).toEqual([
      { event: 'delta', id: null, data: { seq: 7 } },
      { event: 'done', id: null, data: { ok: true } }
    ])
  })

  it('流末尾悬置的孤立 CR：连同其未终结的事件块一并丢弃（等不到空行就不算事件）', () => {
    // 最后一个 \r 落在缓冲末尾：解析器无法判定它是孤立 CR 还是撕裂的 CRLF 前半，
    // 只能悬置等待；流结束即放弃——只有它前面那个已终结的事件块正常派发。
    const raw = 'event: delta\rdata: {"seq":7}\r\revent: done\rdata: {"ok":true}\r\r'
    const events = createSseParser().push(new TextEncoder().encode(raw))

    expect(events).toEqual([{ event: 'delta', id: null, data: { seq: 7 } }])
  })
})

describe('sse-parser 跨 chunk 撕裂', () => {
  it('随机切分点（固定种子）喂入混合 LF/CRLF/心跳/多行 data 的多事件流，解析结果不变', () => {
    const raw =
      'event: meta\n' +
      'id: 1\n' +
      'data: {"request_id":"req_9","task_id":"任务-甲","analysis_version":2}\n' +
      '\n' +
      ': ping\n\n' +
      'event: delta\n' +
      'id: 2\n' +
      'data: {"seq":2,"text":"生成中文增量"}\n' +
      '\n' +
      'event: status\r\n' +
      'id: 3\r\n' +
      'data: {"phase":\r\n' +
      'data: "validate"}\r\n' +
      '\r\n' +
      'event: done\n' +
      'id: 4\n' +
      'data: {"result":{"markdown":"# 全文"}}\n' +
      '\n'
    // 多个种子都应得到相同结果：切分方式不影响解析语义。
    for (const seed of [20260905, 7, 424242]) {
      const events = feedRandomChunks(raw, seed)
      expect(events).toEqual([
        {
          event: 'meta',
          id: '1',
          data: { request_id: 'req_9', task_id: '任务-甲', analysis_version: 2 }
        },
        { event: 'delta', id: '2', data: { seq: 2, text: '生成中文增量' } },
        { event: 'status', id: '3', data: { phase: 'validate' } },
        { event: 'done', id: '4', data: { result: { markdown: '# 全文' } } }
      ])
    }
  })

  it('逐字节喂入（含中文多字节字符与 CRLF 撕裂）：事件与文本完整无替换字符', () => {
    // 中文每字符 3 字节，逐字节喂入必然拦腰切断多字节序列，检验 decoder 流式缓冲。
    const raw =
      'event: delta\nid: 6\ndata: {"text":"中文内容🎉"}\r\n\r\nevent: done\nid: 7\ndata: {}\n\n'
    const bytes = new TextEncoder().encode(raw)
    const parser = createSseParser()
    const events: SseEvent[] = []
    for (let i = 0; i < bytes.length; i += 1) {
      events.push(...parser.push(bytes.slice(i, i + 1)))
    }

    expect(events).toEqual([
      { event: 'delta', id: '6', data: { text: '中文内容🎉' } },
      { event: 'done', id: '7', data: {} }
    ])
  })

  it('CRLF 恰好被切成两块（"\\r" 结尾 + "\\n" 开头）：不产生幽灵空行', () => {
    const parser = createSseParser()
    const encoder = new TextEncoder()
    // 第一块以 \r 结束（孤立 CR 悬置等待判定），第二块以 \n 开头补齐为 CRLF。
    const first = parser.push(encoder.encode('event: delta\ndata: {"seq":1}\r'))
    expect(first).toEqual([])
    const second = parser.push(encoder.encode('\n\ndata: {"seq":2}\n\n'))

    expect(second).toEqual([
      { event: 'delta', id: null, data: { seq: 1 } },
      { event: 'message', id: null, data: { seq: 2 } }
    ])
  })

  it('流结束时悬挂的半成品行（无空行终结）不派发——不完整的不是事件', () => {
    const raw = 'event: error\nid: 8\ndata: {"partial"'
    const events = createSseParser().push(new TextEncoder().encode(raw))

    expect(events).toEqual([])
  })
})

describe('sse-parser 字段与容错语义', () => {
  it('data JSON 解析失败：原样返回连接字符串，且后续事件继续正常派发', () => {
    const raw =
      'event: delta\n' +
      'id: 1\n' +
      'data: not-json{{\n' +
      '\n' +
      'event: delta\n' +
      'id: 2\n' +
      'data: {"seq":2}\n' +
      '\n'
    const events = feedRandomChunks(raw)

    expect(events).toEqual([
      { event: 'delta', id: '1', data: 'not-json{{' },
      { event: 'delta', id: '2', data: { seq: 2 } }
    ])
  })

  it('缺省事件名为 message、缺省 id 为 null、纯 JSON 标量 data 原样解析', () => {
    const raw = 'data: 42\n\n' + 'data: true\n\n'
    const events = feedRandomChunks(raw)

    expect(events).toEqual([
      { event: 'message', id: null, data: 42 },
      { event: 'message', id: null, data: true }
    ])
  })

  it('字段值只剥一个前导空格：第二个空格属于值本身（非 JSON 时以原始字符串兜底）', () => {
    const raw = 'data:   three spaces\n\n'
    const events = createSseParser().push(new TextEncoder().encode(raw))

    expect(events).toEqual([{ event: 'message', id: null, data: '  three spaces' }])
  })

  it('无 data 行的事件块（纯 id / retry / 未知字段）不派发，但状态被正确清空', () => {
    const raw =
      'id: 5\n\n' +
      'retry: 1000\n\n' +
      'foo: bar\n\n' +
      'event: delta\n' +
      'id: 6\n' +
      'data: {"seq":6}\n' +
      '\n'
    const events = feedRandomChunks(raw)

    // 前三个块全部不派发；末事件不受遗留字段污染（event/id/data 均为本块自己的值）。
    expect(events).toEqual([{ event: 'delta', id: '6', data: { seq: 6 } }])
  })

  it('id 含 NUL 按规范整行忽略（防御历史攻击面）', () => {
    const raw = `id: 1${String.fromCharCode(0)}2\ndata: {"seq":1}\n\n`
    const events = createSseParser().push(new TextEncoder().encode(raw))

    expect(events).toEqual([{ event: 'message', id: null, data: { seq: 1 } }])
  })

  it('每连接独立实例：两个解析器实例的缓冲互不串扰', () => {
    const parserA = createSseParser()
    const parserB = createSseParser()
    const encoder = new TextEncoder()
    // A 收到半行，B 收到另一段完整流：A 不得沾染 B 的内容，反之亦然。
    expect(parserA.push(encoder.encode('event: delta\nid: 1\ndata: '))).toEqual([])
    expect(parserB.push(encoder.encode('event: done\ndata: {}\n\n'))).toEqual([
      { event: 'done', id: null, data: {} }
    ])
    expect(parserA.push(encoder.encode('{"seq":1}\n\n'))).toEqual([
      { event: 'delta', id: '1', data: { seq: 1 } }
    ])
  })
})
