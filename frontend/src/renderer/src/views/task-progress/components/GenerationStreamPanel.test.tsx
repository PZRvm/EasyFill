// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor, type RenderResult } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  GenerationStreamEvent,
  GenerationStreamPhase,
  GenerationWatchSnapshot
} from '@shared/contracts/generation-stream'
import { StyleProvider } from '../../../app/providers/StyleProvider'

const apiMocks = vi.hoisted(() => ({
  tasks: {
    watchGeneration: vi.fn(),
    onGenerationStream: vi.fn()
  }
}))

// 组件测试只替换类型化 Renderer Service，模拟 Preload 推送契约（负载已在
// Preload 边界过 Zod 校验，组件拿到的是 snake_case 契约产物）。
vi.mock('../../../services/easyfill-api', () => ({ easyfillApi: apiMocks }))

import { GenerationStreamPanel } from './GenerationStreamPanel'

const TASK_ID = 'task-generate'
const unsubscribe = vi.fn()

/** 快照构造：snake_case 与 generationWatchSnapshotSchema 产物一致。 */
function snapshotOf(
  text: string,
  phase: GenerationStreamPhase = 'generate_output',
  taskId: string = TASK_ID
): GenerationWatchSnapshot {
  return {
    task_id: taskId,
    phase,
    text,
    started_at: '2026-09-05T20:00:00.000+08:00'
  }
}

/** 推送负载构造：{taskId, event} 形状与 Preload 回调入参一致。 */
function pushOf(
  event: GenerationStreamEvent,
  taskId: string = TASK_ID
): { taskId: string; event: GenerationStreamEvent } {
  return { taskId, event }
}

const deltaOf = (seq: number, text: string): GenerationStreamEvent => ({
  event: 'delta',
  id: seq,
  data: { seq, text }
})

const statusOf = (phase: GenerationStreamPhase, id: number): GenerationStreamEvent => ({
  event: 'status',
  id,
  data: { phase, started_at: '2026-09-05T20:00:00.000+08:00' }
})

const doneOf = (markdown: string): GenerationStreamEvent => ({
  event: 'done',
  id: 9,
  data: {
    result: {
      task_id: TASK_ID,
      status: 'completed',
      analysis_version: 1,
      markdown,
      artifact_meta: {
        artifact_type: 'markdown',
        content_hash: 'a'.repeat(64),
        character_count: markdown.length
      }
    }
  }
})

const cancelledOf = (lastSeq: number): GenerationStreamEvent => ({
  event: 'cancelled',
  id: lastSeq + 1,
  data: { last_seq: lastSeq }
})

const errorOf = (lastSeq: number): GenerationStreamEvent => ({
  event: 'error',
  id: lastSeq + 1,
  data: {
    error: { code: 'PROVIDER_TIMEOUT', message: '模型请求超时', retryable: true },
    last_seq: lastSeq
  }
})

describe('GenerationStreamPanel（生成内容实时预览）', () => {
  beforeEach(() => {
    // 缺省：无快照 + 空解绑；单个用例按需覆盖快照返回值。
    apiMocks.tasks.watchGeneration.mockResolvedValue(null)
    apiMocks.tasks.onGenerationStream.mockReturnValue(unsubscribe)
  })

  // 项目未开启 vitest globals，RTL 自动清理不生效，测试间需显式卸载避免查询串染。
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  /** 取出面板最近一次注册的推送回调：测试借此模拟 Main 的单向推送。 */
  function captureListener(): (payload: { taskId: string; event: GenerationStreamEvent }) => void {
    const calls = apiMocks.tasks.onGenerationStream.mock.calls
    expect(calls.length).toBeGreaterThanOrEqual(1)
    return calls[calls.length - 1][0]
  }

  /** 以指定任务参数构造面板元素：rerender 复用同一 JSX 形状，模拟路由参数切换。 */
  function panelOf(taskId: string, flushIntervalMs = 0): React.JSX.Element {
    return (
      <StyleProvider>
        <GenerationStreamPanel taskId={taskId} flushIntervalMs={flushIntervalMs} />
      </StyleProvider>
    )
  }

  function renderPanel(flushIntervalMs = 0): RenderResult {
    return render(panelOf(TASK_ID, flushIntervalMs))
  }

  it('挂载即读取快照打底：渲染快照文本、阶段标签与"正在生成 · 已 N 字"', async () => {
    const snapshotText = '# 个人小结\n\n第一段正文。'
    apiMocks.tasks.watchGeneration.mockResolvedValue(snapshotOf(snapshotText))

    renderPanel()

    // 快照文本经 MarkdownPreview 渲染为排版正文（复用结果页组件）。
    const pre = await waitFor(() => {
      const node = document.querySelector('.markdown-render')
      expect(node).not.toBeNull()
      return node as HTMLElement
    })
    // 渲染语义：'# ' 标记被消费为标题，正文文本不含 Markdown 语法符号。
    expect(pre).toHaveTextContent('个人小结')
    expect(pre).not.toHaveTextContent('#')
    expect(pre).toHaveTextContent('第一段正文。')
    // 字数徽标 = 快照累积文本长度；阶段标签来自快照 phase。
    expect(screen.getByText(`正在生成 · 已 ${snapshotText.length} 字`)).toBeInTheDocument()
    expect(screen.getByText('当前阶段：生成内容')).toBeInTheDocument()
    expect(apiMocks.tasks.watchGeneration).toHaveBeenCalledWith(TASK_ID)
  })

  it('快照为 null 时呈现等待态并保持订阅（轮询兜底仍在）', async () => {
    renderPanel()

    expect(await screen.findByText(/当前没有进行中的生成流/)).toBeInTheDocument()
    // 无会话不阻断订阅：页面在场期间触发的生成流仍可实时进入面板。
    expect(apiMocks.tasks.onGenerationStream).toHaveBeenCalledTimes(1)
  })

  it('delta 增量追加后正文增长，status 事件推进阶段标签', async () => {
    renderPanel()
    await screen.findByText(/当前没有进行中的生成流/)
    const emit = captureListener()

    act(() => {
      emit(pushOf(statusOf('verify_files', 0)))
      emit(pushOf(statusOf('generate_output', 1)))
      emit(pushOf(deltaOf(1, '# 实时标题\n')))
      emit(pushOf(deltaOf(2, '\n正文段落。')))
    })

    const streamed = '# 实时标题\n\n正文段落。'
    await waitFor(() => {
      expect(document.querySelector('.markdown-render')).toHaveTextContent('正文段落。')
    })
    const pre = document.querySelector('.markdown-render')
    expect(pre).toHaveTextContent('实时标题')
    expect(screen.getByText(`正在生成 · 已 ${streamed.length} 字`)).toBeInTheDocument()
    expect(screen.getByText('当前阶段：生成内容')).toBeInTheDocument()
  })

  it('忽略其他任务的推送事件，不串染本面板', async () => {
    renderPanel()
    await screen.findByText(/当前没有进行中的生成流/)
    const emit = captureListener()

    act(() => {
      emit({ taskId: 'task-other', event: deltaOf(1, '别的任务的增量') })
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    expect(document.querySelector('.markdown-render')).toBeNull()
    expect(screen.getByText(/当前没有进行中的生成流/)).toBeInTheDocument()
  })

  it('done 终态以全量 markdown 对齐终稿并冻结：迟到 delta 丢弃', async () => {
    renderPanel()
    await screen.findByText(/当前没有进行中的生成流/)
    const emit = captureListener()

    act(() => {
      emit(pushOf(deltaOf(1, '流式段落')))
      emit(pushOf(doneOf('# 完整终稿全文')))
    })
    await waitFor(() => {
      expect(document.querySelector('.markdown-render')).toHaveTextContent('完整终稿全文')
    })

    const finalText = '# 完整终稿全文'
    expect(screen.getByText(`已生成 · 共 ${finalText.length} 字`)).toBeInTheDocument()
    // 终态后阶段标签隐藏，"正在生成"徽标消失。
    expect(screen.queryByText(/当前阶段/)).not.toBeInTheDocument()
    expect(screen.queryByText(/正在生成/)).not.toBeInTheDocument()

    // 冻结后到达的 delta 属重放重复，必须丢弃：正文与字数保持终稿。
    act(() => {
      emit(pushOf(deltaOf(10, '迟到增量')))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(document.querySelector('.markdown-render')).toHaveTextContent('完整终稿全文')
    expect(document.querySelector('.markdown-render')).not.toHaveTextContent('迟到增量')
    expect(screen.getByText(`已生成 · 共 ${finalText.length} 字`)).toBeInTheDocument()
  })

  it('error 与 cancelled 终态冻结面板，正文保留已累积内容', async () => {
    // error：保留已累积文本，徽标切换"生成中断"，阶段标签隐藏。
    renderPanel()
    await screen.findByText(/当前没有进行中的生成流/)
    const errorEmit = captureListener()
    act(() => {
      errorEmit(pushOf(deltaOf(1, '中断前的段落')))
      errorEmit(pushOf(errorOf(1)))
    })
    await waitFor(() => {
      expect(screen.getByText(`生成中断 · 共 ${'中断前的段落'.length} 字`)).toBeInTheDocument()
    })
    expect(document.querySelector('.markdown-render')).toHaveTextContent('中断前的段落')
    expect(screen.queryByText(/当前阶段/)).not.toBeInTheDocument()
    cleanup()

    // cancelled：同理冻结，导航与重试交给进度页既有终态转发。
    apiMocks.tasks.watchGeneration.mockResolvedValue(null)
    renderPanel()
    await screen.findByText(/当前没有进行中的生成流/)
    const cancelledEmit = captureListener()
    act(() => {
      cancelledEmit(pushOf(deltaOf(1, '取消前的段落')))
      cancelledEmit(pushOf(cancelledOf(1)))
    })
    await waitFor(() => {
      expect(screen.getByText(`生成已取消 · 共 ${'取消前的段落'.length} 字`)).toBeInTheDocument()
    })
    expect(document.querySelector('.markdown-render')).toHaveTextContent('取消前的段落')
  })

  it('taskId 参数切换复用实例：旧任务正文与终态不串台，新任务快照打底且 delta 可追加', async () => {
    const otherTaskId = 'task-second'
    // 任务 A 无快照（经推送累积并到达终态）；任务 B 有快照，验证切换后仍能正常打底。
    apiMocks.tasks.watchGeneration.mockImplementation(async (id: string) =>
      id === otherTaskId ? snapshotOf('任务B的快照正文。', 'generate_output', otherTaskId) : null
    )

    // 任务 A：累积流式正文并收到 done 终态（此后面板冻结、徽标转"已生成"）。
    const view = renderPanel()
    await screen.findByText(/当前没有进行中的生成流/)
    const emitA = captureListener()
    act(() => {
      emitA(pushOf(deltaOf(1, '任务A的流式正文')))
      emitA(pushOf(doneOf('# 任务A的终稿全文')))
    })
    await waitFor(() => {
      expect(screen.getByText(`已生成 · 共 ${'# 任务A的终稿全文'.length} 字`)).toBeInTheDocument()
    })

    // 同一实例 rerender 换 taskId：模拟 React Router 路由参数切换（组件不卸载）。
    view.rerender(panelOf(otherTaskId))
    expect(apiMocks.tasks.watchGeneration).toHaveBeenLastCalledWith(otherTaskId)

    // ② 新任务快照正常打底：streamEventSeenRef 已随切换重置，守卫不会误跳过。
    await waitFor(() => {
      expect(document.querySelector('.markdown-render')).toHaveTextContent('任务B的快照正文。')
    })
    // ① 旧任务的终稿正文与终态徽标不残留（ref 清零 + 空态 flush）。
    expect(document.querySelector('.markdown-render')).not.toHaveTextContent('任务A的终稿全文')
    expect(screen.queryByText(/已生成/)).not.toBeInTheDocument()

    // ③ 旧任务已终态：terminalRef 已重置，新任务的 delta 不会被终态守卫误杀，
    //    追加在 B 的快照正文之后，面板回到"正在生成"。
    const emitB = captureListener()
    act(() => {
      emitB(pushOf(deltaOf(1, '任务B的追加段落。'), otherTaskId))
    })
    await waitFor(() => {
      expect(document.querySelector('.markdown-render')).toHaveTextContent('任务B的追加段落。')
    })
    const merged = '任务B的快照正文。任务B的追加段落。'
    expect(screen.getByText(`正在生成 · 已 ${merged.length} 字`)).toBeInTheDocument()
    expect(screen.getByText('当前阶段：生成内容')).toBeInTheDocument()
    // 残留复核：A 的流式正文同样不得到场（快照打底不是叠加在旧正文之后）。
    expect(document.querySelector('.markdown-render')).not.toHaveTextContent('任务A的流式正文')
  })

  it('高频 delta 经节流窗口合并为一次渲染（默认 200ms）', async () => {
    vi.useFakeTimers()
    try {
      renderPanel(200)
      // 排空快照 promise 的微任务（fake timers 不影响微任务队列）。
      await act(async () => {})
      const emit = captureListener()

      act(() => {
        emit(pushOf(deltaOf(1, '第一块')))
        emit(pushOf(deltaOf(2, '第二块')))
        emit(pushOf(deltaOf(3, '第三块')))
      })
      // 节流窗口未到期：增量只在 ref 累积，尚未进入 React 状态。
      expect(document.querySelector('.markdown-render')).toBeNull()

      act(() => {
        vi.advanceTimersByTime(200)
      })
      const pre = document.querySelector('.markdown-render')
      expect(pre).not.toBeNull()
      expect(pre).toHaveTextContent('第一块第二块第三块')
    } finally {
      vi.useRealTimers()
    }
  })

  it('卸载时解绑推送订阅并清理节流定时器（无监听泄漏）', async () => {
    vi.useFakeTimers()
    try {
      const { unmount } = renderPanel(200)
      await act(async () => {})
      const emit = captureListener()

      // 节流窗口内卸载：pending 定时器必须被清理，且订阅解绑被调用。
      act(() => {
        emit(pushOf(deltaOf(1, '待冲洗增量')))
      })
      unmount()

      expect(unsubscribe).toHaveBeenCalledTimes(1)
      // 若定时器未被清理，此处冲洗会对已卸载组件 setState（React 19 下不告警但属泄漏路径）。
      act(() => {
        vi.advanceTimersByTime(60_000)
      })
      // 卸载后事件继续到达不再产生任何渲染，也不得抛错。
      act(() => {
        emit(pushOf(deltaOf(2, '卸载后增量')))
        emit(pushOf(doneOf('# 卸载后终稿')))
      })
      expect(document.querySelector('.markdown-render')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
