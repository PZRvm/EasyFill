import { useEffect, useState } from 'react'
import {
  ArrowLeft,
  CheckCircle2,
  CircleX,
  Copy,
  Download,
  PencilLine,
  RefreshCw
} from 'lucide-react'
import { useNavigate, useParams } from 'react-router-dom'
import styled from 'styled-components'
import type { FillTaskState, TaskArtifactContent } from '@shared/contracts/task'
import type { EasyFillError } from '@shared/errors'
import { getTaskRoute } from '@shared/task-route'
import { useSession } from '../../app/providers/session-context'
import { Button } from '../../components/Button/Button'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { LoadingState } from '../../components/LoadingState/LoadingState'
import { easyfillApi } from '../../services/easyfill-api'
import { hasResultArtifacts } from '../../features/task-create/use-task-draft'
import { ExportPanel } from './components/ExportPanel'
import { MarkdownPreview } from './components/MarkdownPreview'
import { ResultMetrics } from './components/ResultMetrics'
import { ResultPreview } from './components/ResultPreview'
import { TaskHistoryPanel } from './components/TaskHistoryPanel'
import { ValidationIssues } from './components/ValidationIssues'
// 统一来源行【步骤 10】：跨界面消费 task-create 私有组件（本步骤不新增公共
// components/，公共性提升待主会话裁决），与创建页/编辑态同一份三态韧性实现。
import { SourceFileRow } from '../../components/SourceFileRow/SourceFileRow'

// 结果页错误按来源隔离：任务读取、产物导出、返回审核、生成形态的正文读取与
// 重新执行入口互不覆盖，重试动作依据 scope 分发回失败的操作本身，
// 避免"返回审核失败"误触"重试导出"或"重试重新执行"。
type ResultErrorScope = 'load' | 'export' | 'reopen' | 'content' | 'rerun'

interface ScopedError {
  error: EasyFillError
  scope: ResultErrorScope
}

// 生成形态复制反馈：正文写入剪贴板后的按钮与文案状态。
type CopyStatus = 'idle' | 'copying' | 'copied' | 'failed'

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};

  .task-result__back,
  .task-result__header,
  .task-result__success,
  .task-result__state,
  .task-result__actions {
    display: flex;
    align-items: center;
  }

  .task-result__back {
    width: fit-content;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: 0;
    color: ${({ theme }) => theme.colors.text.link};
    border: 0;
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    transition: color ${({ theme }) => theme.motion.fast};
  }

  .task-result__back:hover {
    color: ${({ theme }) => theme.colors.action.primaryHover};
  }

  .task-result__back:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-result__header {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.xl};
  }

  .task-result__title,
  .task-result__description,
  .task-result__success-title,
  .task-result__success-copy,
  .task-result__state-title,
  .task-result__state-copy,
  .task-result__export-message,
  .task-result__notice,
  .task-result__history-title,
  .task-result__history-copy {
    margin: 0;
  }

  .task-result__title {
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .task-result__description {
    max-width: 70ch;
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-result__success {
    min-width: 240px;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.md} ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.fileStatus.parsed};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .task-result__success-mark {
    width: 42px;
    height: 42px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .task-result__success-title {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .task-result__success-copy {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  /* 失败终态与重执行编辑态的状态块【步骤 9】：布局与成功块一致，仅语义色不同
     （failed=danger、editing=processing），用修饰类表达状态而非 styled props。 */
  .task-result__state {
    min-width: 240px;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.md} ${({ theme }) => theme.spacing.lg};
    border-radius: ${({ theme }) => theme.radii.lg};
  }

  .task-result__state--failed {
    border: 1px solid ${({ theme }) => theme.colors.text.danger};
    background: ${({ theme }) => theme.colors.surface.danger};
  }

  .task-result__state--editing {
    border: 1px solid ${({ theme }) => theme.colors.fileStatus.processing};
    background: ${({ theme }) => theme.colors.fileStatus.processingSurface};
  }

  .task-result__state-mark {
    width: 42px;
    height: 42px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .task-result__state--failed .task-result__state-mark {
    color: ${({ theme }) => theme.colors.text.danger};
  }

  .task-result__state--editing .task-result__state-mark {
    color: ${({ theme }) => theme.colors.fileStatus.processing};
  }

  .task-result__state-title {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .task-result__state--failed .task-result__state-title {
    color: ${({ theme }) => theme.colors.text.danger};
  }

  .task-result__state--editing .task-result__state-title {
    color: ${({ theme }) => theme.colors.fileStatus.processing};
  }

  .task-result__state-copy {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-result__content {
    display: grid;
    grid-template-columns: minmax(0, 1.55fr) minmax(270px, 0.7fr);
    gap: ${({ theme }) => theme.spacing.lg};
    align-items: start;
  }

  .task-result__side {
    display: grid;
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .task-result__export-message {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-result__copy-feedback {
    margin: 0;
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-result__copy-feedback--ok {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
  }

  .task-result__copy-feedback--error {
    color: ${({ theme }) => theme.colors.text.danger};
  }

  /* 终态提示条【步骤 9】：失败原因兜底文案与编辑中说明，与 ErrorPanel 平级展示。 */
  .task-result__notice {
    padding: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  /* 非完成态的填表形态主区占位块：report 已随 startRerun 清空，旧版本只能经
     导出面板与操作历史查看，主区以只读说明承接（生成形态仍渲染 MarkdownPreview）。 */
  .task-result__history {
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .task-result__history-title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .task-result__history-copy {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-result__actions {
    justify-content: flex-end;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  /* 来源材料文件区【步骤 10】：只读清单容器，行的三态样式由 SourceFileRow 自带。 */
  .task-result__sources {
    display: grid;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .task-result__sources-title {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeMd};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-result__source-list {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  @media (max-width: 1080px) {
    .task-result__content {
      grid-template-columns: 1fr;
    }
  }
`

// 结果页只编排任务读取、产物正文拉取、导出、复制、重新执行和页面级导航；填表报告
// 区块与生成 Markdown 预览由私有组件负责展示，按 taskType 条件渲染互不混入对方形态。
// 重新执行编辑态【阶段 4 步骤 9】不在本页内嵌：入口把任务交给 startRerun 回 draft，
// 再复用创建页既有编辑能力（来源增删 + PromptField + 重新推进流程）。
export function TaskResultView(): React.JSX.Element {
  const { taskId } = useParams()
  const navigate = useNavigate()
  const { handleApiError } = useSession()
  const [task, setTask] = useState<FillTaskState | null>(null)
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [exporting, setExporting] = useState(false)
  const [reopening, setReopening] = useState(false)
  const [exportMessage, setExportMessage] = useState('')
  const [scopedError, setScopedError] = useState<ScopedError | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  // 重新执行入口【阶段 4 步骤 9】：startRerun 请求进行中的按钮加载态。
  const [rerunning, setRerunning] = useState(false)
  // 生成形态【阶段 4】：选中 markdown 产物的正文（readArtifactContent）与复制反馈。
  const [artifactContent, setArtifactContent] = useState<TaskArtifactContent | null>(null)
  const [contentLoading, setContentLoading] = useState(false)
  const [contentReloadKey, setContentReloadKey] = useState(0)
  const [copyStatus, setCopyStatus] = useState<CopyStatus>('idle')

  useEffect(() => {
    let active = true
    if (!taskId) return

    void easyfillApi.tasks
      .get(taskId)
      .then((nextTask) => {
        if (active) setTask(nextTask)
      })
      .catch((caughtError: unknown) => {
        if (active) setScopedError({ scope: 'load', error: handleApiError(caughtError) })
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [handleApiError, reloadKey, taskId])

  // 选中产物必须始终属于当前任务；集合变化时回退到最新版本，避免悬空选择。
  // 提前到早退分支之前计算，供生成形态的正文读取 effect 消费（Hooks 不能条件调用）。
  const isGenerationTask = task?.taskType === 'generate'
  const artifacts = task?.artifacts ?? []
  const selectedArtifact = artifacts.some((artifact) => artifact.artifactId === selectedArtifactId)
    ? (artifacts.find((artifact) => artifact.artifactId === selectedArtifactId) ?? null)
    : (artifacts.at(-1) ?? null)
  const activeArtifactId = selectedArtifact?.artifactId ?? null

  // 生成形态按选中产物拉取正文：readArtifactContent 无任务状态门槛，旧版本产物只读
  // 可查；切换版本或重试时按 artifactId 重新读取，失败按 content 作用域隔离错误。
  useEffect(() => {
    if (!taskId || !isGenerationTask || !activeArtifactId) return

    let active = true
    // 沿用进度页的异步函数 + void 调用模式：状态更新发生在异步回调中，
    // 避免在 effect 体内同步 setState 引发级联渲染；ID 以参数传入以保持非空收窄。
    async function loadArtifactContent(targetTaskId: string, artifactId: string): Promise<void> {
      setContentLoading(true)
      try {
        const content = await easyfillApi.tasks.readArtifactContent(targetTaskId, artifactId)
        if (!active) return
        setArtifactContent(content)
        // 正文读取成功后仅清除同源错误，不打断导出等其他作用域的失败提示。
        setScopedError((current) => (current?.scope === 'content' ? null : current))
      } catch (caughtError) {
        if (!active) return
        setArtifactContent(null)
        setScopedError({ scope: 'content', error: handleApiError(caughtError) })
      } finally {
        if (active) setContentLoading(false)
      }
    }

    void loadArtifactContent(taskId, activeArtifactId)
    return () => {
      active = false
    }
  }, [activeArtifactId, contentReloadKey, handleApiError, isGenerationTask, taskId])

  function reloadArtifactContent(): void {
    setContentReloadKey((current) => current + 1)
  }

  // 版本切换统一入口：导出面板单选与版本历史条目共用，换版本后旧复制反馈不再适用。
  function handleSelectArtifact(artifactId: string): void {
    setSelectedArtifactId(artifactId)
    setCopyStatus('idle')
  }

  // 复制正文走 system.copyText 白名单通道（Main 侧 Electron clipboard）：
  // 生产构建下 Renderer 的 navigator.clipboard 受安全上下文限制会被拒绝，
  // 白名单通道是唯一可靠路径；正文上限对齐产物读取的 1MB 契约口径。
  async function handleCopyContent(): Promise<void> {
    if (!artifactContent) return
    setCopyStatus('copying')
    try {
      await easyfillApi.system.copyText(artifactContent.text)
      setCopyStatus('copied')
    } catch {
      setCopyStatus('failed')
    }
  }

  async function handleExport(artifactId: string): Promise<void> {
    if (!taskId) return
    setExporting(true)
    setScopedError(null)
    setExportMessage('')
    let exportSucceeded = false
    try {
      const exportRef = await easyfillApi.tasks.export(taskId, artifactId)
      // 阶段 2 起导出经系统保存对话框真实写盘；exportRef 是脱敏产物引用，不展示本地路径。
      setExportMessage(`导出完成：${exportRef}（文件已保存到您选择的位置）`)
      exportSucceeded = true
    } catch (caughtError) {
      setScopedError({ scope: 'export', error: handleApiError(caughtError) })
    } finally {
      setExporting(false)
    }
    if (!exportSucceeded) return
    // 导出成功后的快照刷新移出导出 try：读取失败只保留旧快照并静默处理，
    // 不回滚成功提示、不触发导出重试面板，避免用户误判失败后重复导出。
    try {
      setTask(await easyfillApi.tasks.get(taskId))
    } catch {
      // 快照刷新只是附带的读取，失败时沿用旧数据，等待下次任务读取自然恢复。
    }
  }

  async function handleReopenReview(): Promise<void> {
    if (!taskId) return
    setReopening(true)
    setScopedError(null)
    try {
      const reopenedTask = await easyfillApi.tasks.reopenReview(taskId)
      navigate(`/tasks/${encodeURIComponent(reopenedTask.taskId)}/review`)
    } catch (caughtError) {
      // 返回审核失败单独记录来源，重试面板据此回到本操作而不是误触导出。
      setScopedError({ scope: 'reopen', error: handleApiError(caughtError) })
    } finally {
      setReopening(false)
    }
  }

  // 重新执行入口【阶段 4 步骤 9，PRD §5.15】：仅 completed/failed 任务可进入（按钮
  // 只在这两种终态渲染，状态门槛由服务层 startRerun 二次把守）。成功后任务回到
  // draft 编辑态，按共享状态路由进入创建页 resume 形态——来源文件增删、提示词
  // 修改与重新推进全部复用创建页既有能力；旧版本与产物由服务层原样保留。
  async function handleStartRerun(): Promise<void> {
    if (!taskId) return
    setRerunning(true)
    setScopedError(null)
    try {
      const rerunTask = await easyfillApi.tasks.startRerun(taskId)
      navigate(getTaskRoute(rerunTask.taskId, rerunTask.status))
    } catch (caughtError) {
      // 失败单独记录来源，重试面板重发 startRerun 而不是误触导出或返回审核。
      setScopedError({ scope: 'rerun', error: handleApiError(caughtError) })
    } finally {
      setRerunning(false)
    }
  }

  function reloadTask(): void {
    setLoading(true)
    setScopedError(null)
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

  if (loading) return <LoadingState label="正在读取任务结果" />

  // 结果视图守卫【步骤 9，PRD §5.15】：completed 完整形态；failed 失败终态（与
  // completed 同为"重新执行"入口状态）；draft 且有历史结果类产物 = startRerun 编辑态
  //（放弃编辑后回来查看旧结果；谓词与 use-task-draft 共用同一实现）。其余状态
  //（执行中/纯草稿/审核中等）维持恢复引导。
  // 生成任务不产出填表报告（report 仅填表形态存在）：completed 且有产物即视为可展示，
  // report 条件只约束填表形态的 completed（失败/编辑态的 report 已随 startRerun 清空）。
  if (
    !task ||
    (task.status !== 'completed' &&
      task.status !== 'failed' &&
      !(task.status === 'draft' && hasResultArtifacts(artifacts))) ||
    (task.status === 'completed' && !isGenerationTask && !task.report)
  ) {
    const recoveryRoute = task ? getTaskRoute(task.taskId, task.status) : '/tasks'
    return (
      <Wrapper>
        {scopedError?.scope === 'load' ? (
          <ErrorPanel
            error={scopedError.error}
            onRetry={scopedError.error.retryable ? reloadTask : undefined}
          />
        ) : (
          <ErrorPanel
            error={{
              code: 'TASK_ROUTE_MISMATCH',
              message: task ? '任务尚未完成，请恢复到当前处理步骤。' : '没有找到可展示的任务结果。',
              retryable: false
            }}
          />
        )}
        <div className="task-result__actions">
          <Button variant="primary" onClick={() => navigate(recoveryRoute)}>
            {task ? '恢复任务' : '返回任务列表'}
          </Button>
        </div>
      </Wrapper>
    )
  }

  // 守卫保证任务存在且状态属于三种可展示形态之一；failed/rerun-draft 共用
  //"旧结果只读可查"骨架，仅头部、提示与动作区按形态分叉。
  const viewMode: 'completed' | 'failed' | 'rerun-draft' =
    task.status === 'completed' ? 'completed' : task.status === 'failed' ? 'failed' : 'rerun-draft'
  // 填表形态经上方守卫保证 completed 的 report 存在；生成形态 report 恒为 undefined。
  const report = task.report
  const latestVersion = artifacts.at(-1)?.version
  const sourceCount = task.sourceFiles?.length ?? 0

  return (
    <Wrapper>
      <button className="task-result__back" type="button" onClick={() => navigate('/tasks')}>
        <ArrowLeft size={16} strokeWidth={2} aria-hidden="true" />
        返回任务列表
      </button>

      <header className="task-result__header">
        <div>
          <h1 className="task-result__title">
            {viewMode === 'failed'
              ? '任务未完成'
              : viewMode === 'rerun-draft'
                ? '重新执行编辑中'
                : isGenerationTask
                  ? '生成结果'
                  : '填写结果'}
          </h1>
          <p className="task-result__description">
            {viewMode === 'failed'
              ? `${task.name} · 上次执行未完成${latestVersion ? ` · 历史版本至 v${latestVersion}` : ''}；文件与任务草稿已保留，旧版本产物可继续查看。`
              : viewMode === 'rerun-draft'
                ? `${task.name} · 正在编辑新的执行输入${latestVersion ? ` · 历史版本至 v${latestVersion}` : ''}；旧版本与产物不受影响。`
                : isGenerationTask
                  ? `${task.name} · ${sourceCount} 份来源材料${latestVersion ? ` · 当前结果版本 v${latestVersion}` : ''}；正文由 Mock Provider 确定性生成。`
                  : `${task.name} · 原始模板 ${task.originalFileName}${latestVersion ? ` · 当前结果版本 v${latestVersion}` : ''}；报告保留最终值、状态和来源摘要。`}
          </p>
        </div>
        {viewMode === 'completed' ? (
          <div className="task-result__success" role="status">
            <span className="task-result__success-mark" aria-hidden="true">
              <CheckCircle2 size={22} strokeWidth={2} />
            </span>
            <div>
              <p className="task-result__success-title">结果已生成</p>
              <p className="task-result__success-copy">
                {isGenerationTask
                  ? (selectedArtifact?.fileName ?? 'Markdown 产物已登记')
                  : task.outputFileName}
              </p>
            </div>
          </div>
        ) : (
          // 失败终态与重执行编辑态共用状态块骨架，语义色与文案按形态分叉。
          <div
            className={`task-result__state task-result__state--${viewMode === 'failed' ? 'failed' : 'editing'}`}
            role="status"
          >
            <span className="task-result__state-mark" aria-hidden="true">
              {viewMode === 'failed' ? (
                <CircleX size={22} strokeWidth={2} />
              ) : (
                <PencilLine size={22} strokeWidth={2} />
              )}
            </span>
            <div>
              <p className="task-result__state-title">
                {viewMode === 'failed' ? '分析未完成' : '编辑中'}
              </p>
              <p className="task-result__state-copy">
                {viewMode === 'failed'
                  ? '文件与任务草稿已保留，可重新执行'
                  : '保存并重新执行后生成新版本'}
              </p>
            </div>
          </div>
        )}
      </header>

      {scopedError && scopedError.scope !== 'load' && scopedError.scope !== 'content' ? (
        <ErrorPanel
          error={scopedError.error}
          // 重试按错误来源分发：导出失败重试导出、返回审核失败重试返回审核、
          // 重新执行失败重发 startRerun，互不误触。
          onRetry={
            scopedError.scope === 'export'
              ? () => void handleExport(selectedArtifact?.artifactId ?? '')
              : scopedError.scope === 'reopen'
                ? () => void handleReopenReview()
                : scopedError.scope === 'rerun'
                  ? () => void handleStartRerun()
                  : undefined
          }
        />
      ) : null}

      {/* 失败终态如实展示任务级失败原因（服务层保留的 error）；缺失时按 §13 兜底文案。 */}
      {viewMode === 'failed' ? (
        task.error ? (
          <ErrorPanel error={task.error} />
        ) : (
          <p className="task-result__notice" role="status">
            分析未完成，你的文件和任务草稿已保留。请重新执行或调整材料。
          </p>
        )
      ) : null}
      {viewMode === 'rerun-draft' ? (
        <p className="task-result__notice" role="status">
          任务已进入重新执行编辑；可回到编辑页调整来源文件或任务提示词，旧版本结果保留可查。
        </p>
      ) : null}

      {viewMode === 'completed' && !isGenerationTask && report ? (
        <ResultMetrics report={report} />
      ) : null}

      {/* 来源材料文件区【步骤 10，PRD §5.15】：只读消费统一来源行，承接资料库
          回链徽标、已删条目提示条与副本缺失错误态；无来源文件（历史快照缺失）时
          整块不渲染，不阻塞结果查看。 */}
      {sourceCount > 0 && task.sourceFiles ? (
        <section className="task-result__sources" aria-labelledby="task-result-sources-title">
          <h2 id="task-result-sources-title" className="task-result__sources-title">
            来源材料
          </h2>
          <div className="task-result__source-list">
            {task.sourceFiles.map((file) => (
              <SourceFileRow key={file.id} file={file} />
            ))}
          </div>
        </section>
      ) : null}

      <div className="task-result__content">
        {viewMode === 'completed' && !isGenerationTask ? (
          <ResultPreview task={task} />
        ) : isGenerationTask ? (
          // 生成形态在失败/编辑态仍渲染 MarkdownPreview：readArtifactContent 无任务
          // 状态门槛，旧版本正文只读可查（PRD：旧版本与产物原样保留）。
          <MarkdownPreview
            artifact={selectedArtifact}
            content={artifactContent}
            loading={contentLoading}
            error={scopedError?.scope === 'content' ? scopedError.error : null}
            onRetry={reloadArtifactContent}
          />
        ) : (
          // 填表形态的失败/编辑态：report 已随 startRerun 清空，主区以只读说明承接，
          // 旧版本产物经右侧导出面板与下方操作历史查看。
          <section className="task-result__history" aria-labelledby="task-result-history-title">
            <h2 id="task-result-history-title" className="task-result__history-title">
              历史版本结果
            </h2>
            <p className="task-result__history-copy">
              当前没有完成的分析结果；历史版本产物仍保留，可在右侧选择版本导出查看。
            </p>
          </section>
        )}
        <aside className="task-result__side">
          {viewMode === 'completed' && !isGenerationTask && report ? (
            <ValidationIssues issues={report.issues} />
          ) : null}
          <ExportPanel
            artifacts={artifacts}
            originalFileName={
              isGenerationTask
                ? undefined
                : (task.originalFileName ?? task.targetFile?.fileName ?? '未命名工作簿')
            }
            selectedArtifactId={activeArtifactId}
            onSelect={handleSelectArtifact}
            kind={isGenerationTask ? 'markdown' : 'excel'}
          />
        </aside>
      </div>

      <TaskHistoryPanel
        task={task}
        // 生成形态在操作记录之上展示版本历史：跨版本全部 markdown 产物，点击切换预览。
        versionedArtifacts={isGenerationTask ? artifacts : undefined}
        selectedArtifactId={activeArtifactId}
        onSelectArtifact={isGenerationTask ? handleSelectArtifact : undefined}
      />

      {exportMessage ? (
        <p className="task-result__export-message" role="status">
          {exportMessage}
        </p>
      ) : null}

      <div className="task-result__actions">
        {viewMode === 'completed' && isGenerationTask ? (
          <>
            {copyStatus === 'copied' ? (
              <p
                className="task-result__copy-feedback task-result__copy-feedback--ok"
                role="status"
              >
                正文已复制到剪贴板。
              </p>
            ) : null}
            {copyStatus === 'failed' ? (
              <p
                className="task-result__copy-feedback task-result__copy-feedback--error"
                role="alert"
              >
                复制失败：剪贴板不可用或被拒绝，请重试。
              </p>
            ) : null}
            <Button
              variant="outlined"
              disabled={!artifactContent || contentLoading}
              isLoading={copyStatus === 'copying'}
              loadingLabel="正在复制"
              leadingIcon={<Copy size={16} strokeWidth={2} aria-hidden="true" />}
              onClick={() => void handleCopyContent()}
            >
              {copyStatus === 'copied'
                ? '已复制'
                : copyStatus === 'failed'
                  ? '复制失败，请重试'
                  : '复制正文'}
            </Button>
          </>
        ) : null}
        {viewMode === 'completed' && !isGenerationTask ? (
          <Button
            variant="outlined"
            isLoading={reopening}
            loadingLabel="正在返回审核"
            onClick={() => void handleReopenReview()}
          >
            返回审核并生成新版本
          </Button>
        ) : null}
        {viewMode === 'rerun-draft' ? (
          // 编辑态主操作：回到创建页 resume 形态继续编辑（getTaskRoute 对 draft
          // 的固定映射），来源增删与提示词修改复用创建页既有能力。
          <Button
            variant="primary"
            leadingIcon={<PencilLine size={16} strokeWidth={2} aria-hidden="true" />}
            onClick={() => navigate(getTaskRoute(task.taskId, 'draft'))}
          >
            继续编辑
          </Button>
        ) : null}
        {viewMode === 'failed' ? (
          // 失败终态主操作是重新执行（PRD §5.15：失败语义与首次分析一致）。
          <Button
            variant="primary"
            isLoading={rerunning}
            loadingLabel="正在进入编辑"
            leadingIcon={<RefreshCw size={16} strokeWidth={2} aria-hidden="true" />}
            onClick={() => void handleStartRerun()}
          >
            重新执行
          </Button>
        ) : null}
        {viewMode === 'completed' ? (
          // 完成态的重新执行为次级动作（§13 文案"重新执行"），主操作仍是导出。
          <Button
            variant="outlined"
            isLoading={rerunning}
            loadingLabel="正在进入编辑"
            leadingIcon={<RefreshCw size={16} strokeWidth={2} aria-hidden="true" />}
            onClick={() => void handleStartRerun()}
          >
            重新执行
          </Button>
        ) : null}
        <Button
          variant={viewMode === 'completed' ? 'primary' : 'outlined'}
          disabled={!selectedArtifact}
          isLoading={exporting}
          loadingLabel="正在导出"
          leadingIcon={<Download size={16} strokeWidth={2} aria-hidden="true" />}
          onClick={() => void handleExport(selectedArtifact?.artifactId ?? '')}
        >
          {isGenerationTask ? '导出 Markdown' : '导出结果'}
          {selectedArtifact ? ` v${selectedArtifact.version}` : ''}
        </Button>
      </div>
    </Wrapper>
  )
}
