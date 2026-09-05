import { useCallback, useEffect, useRef, useState } from 'react'
import { Ban, Check, CircleAlert, LoaderCircle } from 'lucide-react'
import styled from 'styled-components'
import type { GenerationStreamPhase } from '@shared/contracts/generation-stream'
import { easyfillApi } from '../../../services/easyfill-api'
import { MarkdownPreview } from '../../task-result/components/MarkdownPreview'

/** 面板终态：与生成流六事件的三个终态一一对应（meta/status/delta 为非终态）。 */
type GenerationTerminal = 'done' | 'error' | 'cancelled'

interface GenerationStreamPanelProps {
  /** 本地任务 ID（进度页路由参数）：用于读取快照与过滤推送事件。 */
  taskId: string
  /**
   * 高频 delta 合并进 setState 的节流间隔（毫秒），默认 200ms；测试可注入更小
   * 值观察节流行为。终态事件（done/error/cancelled）不走节流，立即冻结面板。
   */
  flushIntervalMs?: number
}

// 增量推送默认节流间隔：Mock 流 30ms 一块，合并渲染避免逐块 setState 抖动。
const GENERATION_STREAM_FLUSH_MS = 200

// 工作流节点的中文阶段标签（与 AnalysisProgressPanel 的步骤文案口径独立：
// 推送流的 phase 是后端工作流真实节点，非本地步骤条）。analyze_output 是
// 填表分析流节点【阶段 6 扩展】：生成面板永不收到该 phase，标签仅为类型
// 完备性登记（填表进度由 AnalysisProgressPanel 表达）。
const phaseLabels: Record<GenerationStreamPhase, string> = {
  verify_files: '校验文件',
  adapt_inputs: '适配材料',
  generate_output: '生成内容',
  analyze_output: '执行分析',
  validate: '校验产物'
}

interface TerminalStatusMeta {
  copy: string
  tone: string
  icon: typeof Check
}

// 终态徽标映射：文案前缀、色档与图标（lucide 显式尺寸线宽，状态文案中文）。
const terminalStatus: Record<GenerationTerminal, TerminalStatusMeta> = {
  done: { copy: '已生成', tone: 'success', icon: Check },
  error: { copy: '生成中断', tone: 'danger', icon: CircleAlert },
  cancelled: { copy: '生成已取消', tone: 'neutral', icon: Ban }
}

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.md};
  padding: ${({ theme }) => theme.spacing.lg};
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.md};
  background: ${({ theme }) => theme.colors.surface.raised};

  .generation-stream__header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .generation-stream__title,
  .generation-stream__note,
  .generation-stream__phase,
  .generation-stream__state {
    margin: 0;
  }

  .generation-stream__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .generation-stream__note {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .generation-stream__status {
    display: inline-flex;
    align-items: center;
    flex: 0 0 auto;
    gap: ${({ theme }) => theme.spacing.xs};
    min-height: 28px;
    padding: 0 ${({ theme }) => theme.spacing.sm};
    border-radius: ${({ theme }) => theme.radii.sm};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    font-variant-numeric: tabular-nums;
  }

  .generation-stream__status--processing {
    color: ${({ theme }) => theme.colors.fileStatus.processing};
    background: ${({ theme }) => theme.colors.fileStatus.processingSurface};
  }

  .generation-stream__status--success {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .generation-stream__status--danger {
    color: ${({ theme }) => theme.colors.text.danger};
    background: ${({ theme }) => theme.colors.statusSurface.conflict};
  }

  .generation-stream__status--neutral {
    color: ${({ theme }) => theme.colors.text.secondary};
    background: ${({ theme }) => theme.colors.statusSurface.missing};
  }

  .generation-stream__status--processing svg {
    animation: generation-stream-spin 1.2s linear infinite;
  }

  .generation-stream__phase {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .generation-stream__state {
    padding: ${({ theme }) => theme.spacing.xl};
    color: ${({ theme }) => theme.colors.text.secondary};
    border: 1px dashed ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    text-align: center;
  }

  @keyframes generation-stream-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .generation-stream__status--processing svg {
      animation: none;
    }
  }
`

/**
 * 生成内容实时预览面板【SSE 流式改造批次·步骤 9】。
 *
 * 数据来源：挂载时经 watchGeneration 拉取 Main 会话快照打底（页面 reload 恢复
 * 显示），随后消费 tasks:generation-stream 单向推送——delta 追加文本、status 推
 * 进阶段标签；高频 delta 先进 ref 累积，按节流间隔合并进 setState。done/error/
 * cancelled 终态后面板冻结（后续事件按重放重复丢弃），导航与错误展示交给进度页
 * 既有轮询转发，面板不负责跳转。订阅与节流定时器都在卸载时清理，防监听泄漏。
 * 路由参数切换 taskId 时组件实例被复用，effect 会先重置全部累积状态再重新订阅，
 * 防止旧任务的正文与终态残留污染新任务面板。
 */
export function GenerationStreamPanel({
  taskId,
  flushIntervalMs = GENERATION_STREAM_FLUSH_MS
}: GenerationStreamPanelProps): React.JSX.Element {
  // 渲染状态：累积文本、当前阶段、终态标记与"是否已见到生成流"。
  const [text, setText] = useState('')
  const [phase, setPhase] = useState<GenerationStreamPhase | null>(null)
  const [terminal, setTerminal] = useState<GenerationTerminal | null>(null)
  const [streamSeen, setStreamSeen] = useState(false)

  // 节流累积镜像：推送回调高频写入 ref，定时器到期一次性同步进 React 状态。
  const textRef = useRef('')
  const phaseRef = useRef<GenerationStreamPhase | null>(null)
  const terminalRef = useRef<GenerationTerminal | null>(null)
  const streamSeenRef = useRef(false)
  // 快照竞态守卫：推送事件先于快照 resolve 到达时跳过快照覆盖，避免旧快照
  // 抹掉订阅窗口内已追加的 delta；缺失的早期文本由 done 事件全量 markdown 对齐。
  const streamEventSeenRef = useRef(false)
  const flushTimerRef = useRef<number | null>(null)

  const flush = useCallback(() => {
    flushTimerRef.current = null
    setText(textRef.current)
    setPhase(phaseRef.current)
    setTerminal(terminalRef.current)
    setStreamSeen(streamSeenRef.current)
  }, [])

  const scheduleFlush = useCallback(() => {
    // 窗口期内已有待刷新定时器则只累积 ref，不重复起定时器（尾沿合并节流）。
    if (flushTimerRef.current !== null) return
    flushTimerRef.current = window.setTimeout(flush, flushIntervalMs)
  }, [flush, flushIntervalMs])

  useEffect(() => {
    let active = true

    // 跨任务重置：/tasks/:taskId/progress 的参数切换会复用同一组件实例（不卸载），
    // 旧任务的累积正文、阶段、终态与两个守卫标记必须全部清零，否则旧终态会让
    // 终态双保险丢弃新任务的全部推送（面板对新任务冻结），streamEventSeenRef=true
    // 会跳过新任务的快照打底。清零后在订阅前同步 flush 一次空态，让新任务先回到
    // 等待视图；streamEventSeenRef=false 保证新任务快照不被误跳过，而"推送先于
    // 快照 resolve"的竞态守卫语义不变（新任务推送到达时仍会正常置起该守卫）。
    textRef.current = ''
    phaseRef.current = null
    terminalRef.current = null
    streamSeenRef.current = false
    streamEventSeenRef.current = false
    flush()

    // 快照打底：返回 null（任务未在生成或旧版本 Main）时保持等待态，既有轮询兜底；
    // 读取失败静默降级，不让面板错误打断进度页。
    void easyfillApi.tasks
      .watchGeneration(taskId)
      .then((snapshot) => {
        if (!active || !snapshot || streamEventSeenRef.current) return
        textRef.current = snapshot.text
        phaseRef.current = snapshot.phase
        streamSeenRef.current = true
        flush()
      })
      .catch(() => undefined)

    const unsubscribe = easyfillApi.tasks.onGenerationStream(({ taskId: eventTaskId, event }) => {
      // 推送是全窗口广播，先按任务 ID 过滤再消费。
      if (eventTaskId !== taskId) return
      streamEventSeenRef.current = true
      // 终态后面板冻结：Main 侧会话已封口，这里双保险丢弃迟到事件。
      if (terminalRef.current) return
      streamSeenRef.current = true

      switch (event.event) {
        case 'status':
          phaseRef.current = event.data.phase
          scheduleFlush()
          break
        case 'delta':
          textRef.current += event.data.text
          scheduleFlush()
          break
        case 'done':
          // done 携带与旧同步响应同构的全量 markdown，直接以其对齐终稿后冻结。
          textRef.current = event.data.result.markdown
          terminalRef.current = 'done'
          flush()
          break
        case 'error':
        case 'cancelled':
          // 错误/取消的文案与恢复动作由进度页既有终态转发呈现，面板只冻结正文。
          terminalRef.current = event.event
          flush()
          break
        case 'meta':
          // meta 只携带请求与 Provider 元信息，不改变面板累积状态。
          break
      }
    })

    return () => {
      active = false
      unsubscribe()
      if (flushTimerRef.current !== null) {
        window.clearTimeout(flushTimerRef.current)
        flushTimerRef.current = null
      }
    }
  }, [flush, scheduleFlush, taskId])

  // 终态徽标（图标/色档/文案前缀）与生成中的旋转图标分流；字数为当前累积文本长度。
  const TerminalIcon = terminal ? terminalStatus[terminal].icon : LoaderCircle
  const statusCopy = terminal
    ? `${terminalStatus[terminal].copy} · 共 ${text.length} 字`
    : `正在生成 · 已 ${text.length} 字`

  return (
    <Wrapper as="section" aria-label="生成内容实时预览">
      <header className="generation-stream__header">
        <div>
          <h2 className="generation-stream__title">生成内容实时预览</h2>
          <p className="generation-stream__note">
            正文随模型输出逐段出现，为增量原文的实时累积；完成后以结果页登记产物为准。
          </p>
        </div>
        <span
          className={`generation-stream__status generation-stream__status--${
            terminal ? terminalStatus[terminal].tone : 'processing'
          }`}
          role="status"
        >
          <TerminalIcon size={14} strokeWidth={2.1} aria-hidden="true" />
          {statusCopy}
        </span>
      </header>

      {/* 阶段标签只在工作流真实推进时展示（终态后不再显示"当前阶段"）。 */}
      {phase && !terminal ? (
        <p className="generation-stream__phase">当前阶段：{phaseLabels[phase]}</p>
      ) : null}

      {text.length > 0 ? (
        <MarkdownPreview
          artifact={null}
          content={{ text, truncated: false }}
          loading={false}
          error={null}
        />
      ) : terminal ? (
        <p className="generation-stream__state" role="status">
          生成未产生任何正文。
        </p>
      ) : streamSeen ? (
        <p className="generation-stream__state" role="status">
          正在等待生成内容…
        </p>
      ) : (
        <p className="generation-stream__state" role="status">
          当前没有进行中的生成流，任务状态以页面轮询为准。
        </p>
      )}
    </Wrapper>
  )
}
