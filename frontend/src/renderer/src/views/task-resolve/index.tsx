import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, CircleAlert } from 'lucide-react'
import { useNavigate, useParams } from 'react-router-dom'
import styled from 'styled-components'
import type { FillTaskState, ReviewDecisionInput, SourceReference } from '@shared/contracts/task'
import type { EasyFillError } from '@shared/errors'
import { getTaskRoute } from '@shared/task-route'
import { useSession } from '../../app/providers/session-context'
import { Button } from '../../components/Button/Button'
import { Drawer } from '../../components/Drawer/Drawer'
import { EmptyState } from '../../components/EmptyState/EmptyState'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { LoadingState } from '../../components/LoadingState/LoadingState'
import { easyfillApi } from '../../services/easyfill-api'
import { RiskFieldCard } from './components/RiskFieldCard'
import { SourceReferenceList } from '../../components/SourceReferenceList/SourceReferenceList'

const Wrapper = styled.div`
  max-width: 960px;
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};
  margin: 0 auto;

  .task-resolve__back,
  .task-resolve__header,
  .task-resolve__summary,
  .task-resolve__footer,
  .task-resolve__actions {
    display: flex;
    align-items: center;
  }

  .task-resolve__back {
    width: fit-content;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: 0;
    color: ${({ theme }) => theme.colors.text.link};
    border: 0;
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-resolve__back:hover {
    color: ${({ theme }) => theme.colors.action.primaryHover};
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  .task-resolve__back:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-resolve__header {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.xl};
    flex-wrap: wrap;
  }

  .task-resolve__title,
  .task-resolve__description,
  .task-resolve__summary-value,
  .task-resolve__summary-label,
  .task-resolve__footer-copy {
    margin: 0;
  }

  .task-resolve__title {
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .task-resolve__description {
    max-width: 72ch;
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-resolve__summary {
    gap: ${({ theme }) => theme.spacing.md};
    padding-left: ${({ theme }) => theme.spacing.lg};
    border-left: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .task-resolve__summary-mark {
    width: 40px;
    height: 40px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.warning};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.statusSurface.inferred};
  }

  .task-resolve__summary-value {
    font-size: ${({ theme }) => theme.typography.sizeLg};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .task-resolve__summary-label {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-resolve__list {
    display: grid;
    overflow: hidden;
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .task-resolve__list > *:last-child {
    border-bottom: 0;
  }

  .task-resolve__actions {
    justify-content: flex-end;
  }

  .task-resolve__footer {
    position: sticky;
    bottom: calc(-1 * ${({ theme }) => theme.spacing.xl});
    z-index: 2;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
    background: ${({ theme }) => theme.colors.surface.raised};
    flex-wrap: wrap;
  }

  .task-resolve__footer-copy {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }
`

// 风险页保留数据、路由和持久化编排，字段内部展示由页面私有组件负责。
export function TaskResolveView(): React.JSX.Element {
  const { taskId } = useParams()
  const navigate = useNavigate()
  const { handleApiError } = useSession()
  const [task, setTask] = useState<FillTaskState | null>(null)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [sources, setSources] = useState<SourceReference[]>([])
  const [sourceTitle, setSourceTitle] = useState('来源详情')
  const [sourceDrawerOpen, setSourceDrawerOpen] = useState(false)
  const [savingFieldId, setSavingFieldId] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [error, setError] = useState<EasyFillError | null>(null)
  const [loading, setLoading] = useState(true)
  const [reloadKey, setReloadKey] = useState(0)
  // AI 草稿流式会话（页面级）：同一时刻至多一个字段在生成——generatingField 携带
  // 所属任务 ID，派生的 generatingFieldId 既是锁定标记也是路由键；其它字段在生成
  // 期间不渲染「AI生成」按钮（防并发仲裁 409）。
  const [generatingField, setGeneratingField] = useState<{
    taskId: string
    fieldId: string
  } | null>(null)
  // 生成中逐字累积的草稿文本（推送增量原文拼接），仅呈现用；终值以 done 事件为准。
  const [streamingDraft, setStreamingDraft] = useState('')
  // 在跑会话登记（ref）：推送回调按 {taskId, fieldId} 路由时读取，避免订阅闭包过期；
  // preDraft 为生成前文本，error/cancelled 时回滚使用。
  const draftSessionRef = useRef<{ fieldId: string; preDraft: string } | null>(null)
  // drafts 镜像：触发/快照恢复时捕获"生成前文本"（这些时机读 state 可能拿到过期闭包）。
  const draftsRef = useRef<Record<string, string>>({})

  useEffect(() => {
    draftsRef.current = drafts
  }, [drafts])

  // 派生当前任务的在跑字段：路由参数切换复用组件实例时，旧任务的会话自然失效
  //（taskId 不匹配即视为无会话），无需在 effect 里做状态复位。
  const generatingFieldId =
    generatingField && generatingField.taskId === taskId ? generatingField.fieldId : null

  useEffect(() => {
    let active = true
    if (!taskId) return

    void easyfillApi.tasks
      .get(taskId)
      .then((nextTask) => {
        if (!active) return
        setTask(nextTask)
        setDrafts(
          Object.fromEntries(
            nextTask.decisions.map((decision) => [
              decision.fieldId,
              decision.finalValue ?? decision.proposedValue ?? ''
            ])
          )
        )
      })
      .catch((caughtError: unknown) => {
        if (active) setError(handleApiError(caughtError))
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [handleApiError, reloadKey, taskId])

  // 终止草稿会话的展示状态：清登记并解锁（回填/回滚文本由调用方先行处理）。
  const closeDraftSession = useCallback(() => {
    draftSessionRef.current = null
    setGeneratingField(null)
    setStreamingDraft('')
  }, [])

  // 失败/中断回滚：写该字段错误行并恢复生成前文本——进度不撒谎，没有完成的流
  // 不在草稿框留下任何生成文本；解锁后用户可编辑或重新生成。
  const rollbackDraftSession = useCallback(
    (fieldId: string, preDraft: string, message: string) => {
      setDrafts((current) => ({ ...current, [fieldId]: preDraft }))
      setFieldErrors((current) => ({ ...current, [fieldId]: message }))
      closeDraftSession()
    },
    [closeDraftSession]
  )

  useEffect(() => {
    if (!taskId) return
    let active = true

    // 路由参数切换会复用组件实例：登记 ref 属于旧任务，直接复位（仅改 ref 不触发
    // 渲染；展示态由上面的派生 generatingFieldId 按 taskId 自然失效）。
    draftSessionRef.current = null

    // 恢复在跑会话（刷新/返回场景）：Main 侧会话仍在推进，快照携带字段与累积文本；
    // 读取失败静默降级（旧版本 Main 无该能力时不影响既有手工流程）。
    void easyfillApi.tasks
      .watchFieldDraft(taskId)
      .then((snapshot) => {
        // 竞态守卫：快照 resolve 前组件已切换/卸载或用户已手动触发生成时跳过恢复。
        if (!active || !snapshot || draftSessionRef.current) return
        const preDraft = draftsRef.current[snapshot.fieldId] ?? ''
        if (snapshot.status === 'streaming') {
          draftSessionRef.current = { fieldId: snapshot.fieldId, preDraft }
          setGeneratingField({ taskId, fieldId: snapshot.fieldId })
          setStreamingDraft(snapshot.draftText)
          return
        }
        if (snapshot.status === 'done') {
          // 离场期间已完成：终值只回填草稿框（立即可编辑），不经保存不成为决策。
          setDrafts((current) => ({ ...current, [snapshot.fieldId]: snapshot.draftText }))
          return
        }
        // 离场期间已失败/中断：如实提示，草稿保持生成前内容，可重新生成。
        setFieldErrors((current) => ({
          ...current,
          [snapshot.fieldId]: '上次 AI 生成未完成，可重新生成'
        }))
      })
      .catch(() => undefined)

    const unsubscribe = easyfillApi.tasks.onFieldDraftStream(
      ({ taskId: eventTaskId, fieldId, event }) => {
        // 推送为全窗口广播：先按任务与在跑字段路由，非本会话事件一律忽略。
        if (eventTaskId !== taskId) return
        const session = draftSessionRef.current
        if (!session || session.fieldId !== fieldId) return

        switch (event.event) {
          case 'delta':
            // 流式文本即 Provider 推送增量原文：仅累积呈现，不预置不加工。
            setStreamingDraft((current) => current + event.data.text)
            break
          case 'done':
            // done 携带权威终值（draft_text），以它回填草稿并解锁；草稿是建议
            // 不是答案——成为决策必须经用户「保存内容」（manual_input），此处
            // 绝不自动保存、不触发 onSave。
            setDrafts((current) => ({ ...current, [fieldId]: event.data.result.draft_text }))
            closeDraftSession()
            break
          case 'error':
            rollbackDraftSession(fieldId, session.preDraft, event.data.error.message)
            break
          case 'cancelled':
            rollbackDraftSession(fieldId, session.preDraft, 'AI 生成已中断，已恢复生成前内容')
            break
          case 'meta':
          case 'status':
            // meta/status 只携带请求元信息与执行阶段，不改变草稿累积状态。
            break
        }
      }
    )

    // unmount 或路由参数切换必须解绑推送监听并作废在途快照，防泄漏与串写。
    return () => {
      active = false
      unsubscribe()
    }
  }, [closeDraftSession, rollbackDraftSession, taskId])

  // 风险卡口径：非 Confirmed 字段一律进列表；Confirmed 但 requiresReview=true 的也必须
  // 进列表——服务端对 generative 字段（个人简介/竞赛获奖等生成性内容）会返回
  // Confirmed+requires_review=true（analysis_validation.py：生成性内容需人工把关）。
  // 若按 status 过滤掉这类字段，用户永远看不到卡片、requiresReview 无法清零，
  // 任务会无限停留 awaiting_user_input 并在审核页触发 TASK_ROUTE_MISMATCH 死循环。
  const riskFields = useMemo(
    () =>
      task?.decisions.filter(
        (decision) => decision.status !== 'Confirmed' || decision.requiresReview
      ) ?? [],
    [task]
  )
  const unresolvedCount = riskFields.filter((decision) => decision.requiresReview).length

  function openSources(title: string, nextSources: SourceReference[]): void {
    setSourceTitle(title)
    setSources(nextSources)
    setSourceDrawerOpen(true)
  }

  function updateDraft(fieldId: string, value: string): void {
    setDrafts((current) => ({ ...current, [fieldId]: value }))
  }

  // 「AI生成」触发：点击即锁定本字段（页面级仲裁——同一时刻至多一个生成会话，
  // 生成期间其它字段的按钮不再渲染，与 Main/后端并发仲裁双保险）。202 受理成功后
  // 流事件经 tasks:field-draft-stream 推送逐字回填；受理失败则解锁并回滚。
  async function handleGenerateDraft(fieldId: string): Promise<void> {
    if (!taskId || draftSessionRef.current) return
    const preDraft = draftsRef.current[fieldId] ?? ''
    draftSessionRef.current = { fieldId, preDraft }
    setGeneratingField({ taskId, fieldId })
    setStreamingDraft('')
    setFieldErrors((current) => ({ ...current, [fieldId]: '' }))
    try {
      await easyfillApi.tasks.generateFieldDraft(taskId, fieldId)
    } catch (caughtError: unknown) {
      // 触发失败没有流可消费：如实按失败呈现，恢复生成前文本并解锁可重试。
      rollbackDraftSession(fieldId, preDraft, handleApiError(caughtError).message)
    }
  }

  async function saveDecision(input: ReviewDecisionInput): Promise<void> {
    if (!taskId) return
    const field = task?.decisions.find((decision) => decision.fieldId === input.fieldId)
    if (input.action === 'manual_input' && !input.value?.trim()) {
      setFieldErrors((current) => ({ ...current, [input.fieldId]: '请输入内容后再保存' }))
      return
    }
    if (input.action === 'keep_empty' && field?.required) {
      setFieldErrors((current) => ({ ...current, [input.fieldId]: '必填字段不能保持为空' }))
      return
    }

    setSavingFieldId(input.fieldId)
    setError(null)
    setFieldErrors((current) => ({ ...current, [input.fieldId]: '' }))
    try {
      const nextTask = await easyfillApi.tasks.submitReview(taskId, { decisions: [input] })
      setTask(nextTask)
      const savedField = nextTask.decisions.find((decision) => decision.fieldId === input.fieldId)
      if (savedField) {
        setDrafts((current) => ({
          ...current,
          [savedField.fieldId]: savedField.finalValue ?? savedField.proposedValue ?? ''
        }))
      }
      if (nextTask.status === 'awaiting_confirmation') {
        navigate(`/tasks/${encodeURIComponent(nextTask.taskId)}/review`)
      }
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setSavingFieldId(null)
    }
  }

  function reloadTask(): void {
    setLoading(true)
    setError(null)
    setReloadKey((current) => current + 1)
  }

  if (!taskId) {
    return (
      <Wrapper>
        <ErrorPanel
          error={{ code: 'TASK_ID_MISSING', message: '任务地址缺少任务 ID', retryable: false }}
        />
      </Wrapper>
    )
  }

  if (loading) return <LoadingState label="正在读取风险字段" />

  if (!task) {
    return (
      <Wrapper>
        {error ? (
          <ErrorPanel error={error} onRetry={error.retryable ? reloadTask : undefined} />
        ) : null}
        <div className="task-resolve__actions">
          <Button variant="outlined" onClick={() => navigate('/tasks')}>
            返回任务列表
          </Button>
        </div>
      </Wrapper>
    )
  }

  if (task.status !== 'awaiting_user_input') {
    const recoveryRoute = getTaskRoute(task.taskId, task.status)
    return (
      <Wrapper>
        <ErrorPanel
          error={{
            code: 'TASK_ROUTE_MISMATCH',
            message:
              task.status === 'awaiting_confirmation'
                ? '风险字段已经处理完成，请进入填写审核。'
                : '当前任务不处于风险处理阶段，请恢复到正确步骤。',
            retryable: false
          }}
        />
        <div className="task-resolve__actions">
          <Button variant="primary" onClick={() => navigate(recoveryRoute, { replace: true })}>
            {task.status === 'awaiting_confirmation' ? '进入填写审核' : '恢复任务'}
          </Button>
        </div>
      </Wrapper>
    )
  }

  return (
    <Wrapper>
      <button
        className="task-resolve__back"
        type="button"
        onClick={() => navigate(`/tasks/${encodeURIComponent(task.taskId)}/progress`)}
      >
        <ArrowLeft size={16} strokeWidth={2} aria-hidden="true" />
        返回分析进度
      </button>

      <header className="task-resolve__header">
        <div>
          <h1 className="task-resolve__title">处理风险字段</h1>
          <p className="task-resolve__description">
            {task.name} · 所有人工选择都会保存为可恢复草稿
          </p>
        </div>
        <div className="task-resolve__summary" aria-label="待处理统计">
          <span className="task-resolve__summary-mark" aria-hidden="true">
            <CircleAlert size={20} strokeWidth={2} />
          </span>
          <div>
            <p className="task-resolve__summary-value">{unresolvedCount}</p>
            <p className="task-resolve__summary-label">项尚未处理</p>
          </div>
        </div>
      </header>

      {error ? (
        <ErrorPanel error={error} onRetry={error.retryable ? reloadTask : undefined} />
      ) : null}

      {riskFields.length === 0 ? (
        <EmptyState
          title="没有风险字段"
          description="所有字段都已获得可靠答案，可以直接进入审核。"
        />
      ) : (
        <section className="task-resolve__list" aria-label="风险字段">
          {riskFields.map((field) => (
            <RiskFieldCard
              key={field.fieldId}
              field={field}
              draft={drafts[field.fieldId] ?? ''}
              error={fieldErrors[field.fieldId]}
              saving={savingFieldId === field.fieldId}
              generating={generatingFieldId === field.fieldId}
              streamedDraft={generatingFieldId === field.fieldId ? streamingDraft : undefined}
              // 仅"信息缺失"字段开放 AI 草稿；生成期间其它字段传 undefined 隐藏按钮
              //（同一时刻至多一个字段在生成），手工填写与保存不受影响。
              onGenerateDraft={
                field.status === 'Missing' &&
                (!generatingFieldId || generatingFieldId === field.fieldId)
                  ? () => void handleGenerateDraft(field.fieldId)
                  : undefined
              }
              onDraftChange={updateDraft}
              onSave={(input) => void saveDecision(input)}
              onOpenSources={openSources}
            />
          ))}
        </section>
      )}

      <footer className="task-resolve__footer">
        <p className="task-resolve__footer-copy">
          {unresolvedCount === 0
            ? '风险项均已明确处理，可以进入集中审核。'
            : `仍有 ${unresolvedCount} 项未处理；审核页会阻断必填缺失和未选择的冲突。`}
        </p>
        <Button
          variant="primary"
          disabled={unresolvedCount > 0}
          leadingIcon={<ArrowRight size={16} strokeWidth={2} aria-hidden="true" />}
          onClick={() => navigate(`/tasks/${encodeURIComponent(task.taskId)}/review`)}
        >
          进入填写审核
        </Button>
      </footer>

      <Drawer
        open={sourceDrawerOpen}
        title={sourceTitle}
        onClose={() => setSourceDrawerOpen(false)}
      >
        <SourceReferenceList sources={sources} />
      </Drawer>
    </Wrapper>
  )
}
