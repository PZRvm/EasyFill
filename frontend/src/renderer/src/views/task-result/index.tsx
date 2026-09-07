import { useEffect, useState } from 'react'
import {
  ArrowLeft,
  CheckCircle2,
  CircleX,
  Copy,
  Download,
  History,
  PencilLine,
  RefreshCw,
  Undo2
} from 'lucide-react'
import { useNavigate, useParams } from 'react-router-dom'
import styled from 'styled-components'
import type { FillTaskState, TaskArtifactContent, TaskVersionSummary } from '@shared/contracts/task'
import type { BackendConnection } from '@shared/contracts/settings'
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
import { ReportContextPanel } from './components/ReportContextPanel'
import { ResultMetrics } from './components/ResultMetrics'
import { ResultPreview } from './components/ResultPreview'
import { TaskHistoryPanel } from './components/TaskHistoryPanel'
import { ValidationIssues } from './components/ValidationIssues'
import { VersionComparePanel } from './components/VersionComparePanel'
import { VersionDetailView } from './components/VersionDetailView'
import { VersionHistoryPanel } from './components/VersionHistoryPanel'
// 统一来源行【步骤 10】：跨界面消费 task-create 私有组件（本步骤不新增公共
// components/，公共性提升待主会话裁决），与创建页/编辑态同一份三态韧性实现。
import { SourceFileRow } from '../../components/SourceFileRow/SourceFileRow'

// 结果页错误按来源隔离：任务读取、产物导出、返回审核、重新执行与生成形态的正文
// 读取互不覆盖，重试动作依据 scope 分发回失败的操作本身，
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
  .task-result__history-copy,
  .task-result__version-banner-text {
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
    // 填表形态（默认）顶对齐：侧栏双板块按内容自适应高度，不被相邻预览区拉伸留白。
    align-items: start;
  }

  // 等高仅限生成形态【用户实测反馈 2026-09-06】：其侧栏只有导出面板单板块，
  // 拉伸后可与 Markdown 预览严格等高；填表形态侧栏含校验问题 + 导出双板块，
  // 等高会把内容较少的校验问题板块拉伸留白，故不挂此修饰类、维持内容自适应。
  .task-result__content--generation {
    align-items: stretch;
  }

  .task-result__side {
    display: grid;
    gap: ${({ theme }) => theme.spacing.lg};
  }

  // 侧栏板块撑满侧栏高度同样收窄到生成形态：单板块（导出面板）与预览严格等高；
  // 填表形态双板块不套用 100% 高度，保持按内容自适应。
  .task-result__content--generation .task-result__side > * {
    height: 100%;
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

  /* 历史版本查看提示条【阶段 8 步骤 6】：主区切换为"正在查看历史版本 vN"只读态，
     提示条给出退出动作（返回当前版本），写操作入口在该态下整体隐藏。 */
  .task-result__version-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.md} ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.focus};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-result__version-banner-main {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    min-width: 0;
  }

  .task-result__version-banner-text {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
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
// 重新执行编辑态【阶段 4 步骤 9】不在本页内嵌：completed 任务经底部"重新执行"入口
//（阶段 7 步骤 7 收窄恢复，此前 2026-09-06 曾按用户反馈整体移除）交给 startRerun 回
// draft 编辑态；"继续编辑"回创建页复用既有编辑能力（来源增删 + PromptField + 重新
// 推进流程）。
export function TaskResultView(): React.JSX.Element {
  const { taskId } = useParams()
  const navigate = useNavigate()
  const { handleApiError } = useSession()
  const [task, setTask] = useState<FillTaskState | null>(null)
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [exporting, setExporting] = useState(false)
  const [reopening, setReopening] = useState(false)
  // 重新执行入口【阶段 7 步骤 7 恢复】：startRerun 请求进行中的按钮加载态。
  const [rerunning, setRerunning] = useState(false)
  const [exportMessage, setExportMessage] = useState('')
  const [scopedError, setScopedError] = useState<ScopedError | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  // 生成形态【阶段 4】：选中 markdown 产物的正文（readArtifactContent）与复制反馈。
  const [artifactContent, setArtifactContent] = useState<TaskArtifactContent | null>(null)
  const [contentLoading, setContentLoading] = useState(false)
  const [contentReloadKey, setContentReloadKey] = useState(0)
  const [copyStatus, setCopyStatus] = useState<CopyStatus>('idle')
  // 导出说明文案模式感知【阶段 7 步骤 7】：经 preload settings API 读取
  // backendConnection，real 模式展示真实填写导出的如实文案，mock 模式保留
  // Mock 说明（与审核页预告条同一先例与安全默认口径）。
  const [backendConnection, setBackendConnection] = useState<BackendConnection>('mock')
  // 校验问题面板 → 结果预览的字段定位请求【阶段 8 步骤 5】：nonce 保证重复点击
  // 同一字段也会再次触发定位（滚动与高亮恢复）。
  const [locateRequest, setLocateRequest] = useState<{ fieldId: string; nonce: number } | null>(
    null
  )
  // ===== 阶段 8 步骤 6：历史版本查询 / 查看 / 对比（全程只读）=====
  // 版本摘要（tasks.listVersions）：仅 completed 任务请求；查询不可用（失败或
  // Main 侧尚未接线）时保持 null，版本区块整体隐藏——不伪造版本数据、不阻断
  // 主结果展示（安全默认）。
  const [versionSummaries, setVersionSummaries] = useState<TaskVersionSummary[] | null>(null)
  // 正在查看的历史版本号与正在对比的历史版本号（null = 当前版本态，两者互斥）。
  const [viewingVersion, setViewingVersion] = useState<number | null>(null)
  const [comparingVersion, setComparingVersion] = useState<number | null>(null)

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

  // 导出说明模式感知：与任务加载并发读取应用设置，仅取 backendConnection 一项；
  // 该条目是信息说明而非阻断项，设置读取失败时静默保持 mock 文案（安全默认：
  // 不宣称真实填写能力），不打断结果页展示。
  useEffect(() => {
    let active = true
    void easyfillApi.settings
      .get()
      .then((settings) => {
        if (active) setBackendConnection(settings.backendConnection)
      })
      .catch(() => {
        // 读取失败保持默认 mock 文案
      })
    return () => {
      active = false
    }
  }, [])

  // 版本摘要查询【阶段 8 步骤 6】：completed 任务加载后请求 listVersions（只读）。
  // 非完成态（failed/rerun-draft）主区不以当前结果呈现，不请求；请求失败或返回
  // 非数组（Main 侧占位实现接入前的防御）保持 null，版本区块隐藏。所有 setState
  // 都在异步回调中（不在 effect 体内同步 setState，项目规则）。
  const isTaskCompleted = task?.status === 'completed'
  useEffect(() => {
    let active = true
    if (!taskId || !isTaskCompleted) return
    // 异步函数 + await：测试替身未实现 listVersions（返回 undefined）时 await 语义
    // 仍成立（解包为 undefined → 按非数组降级），不会在 effect 内同步抛错。
    async function loadVersionSummaries(targetTaskId: string): Promise<void> {
      try {
        const summaries = await easyfillApi.tasks.listVersions(targetTaskId)
        if (!active) return
        setVersionSummaries(Array.isArray(summaries) ? summaries : null)
      } catch {
        // 版本查询不可用：如实降级隐藏版本区块，不打断主结果展示。
        if (!active) return
        setVersionSummaries(null)
      }
    }

    void loadVersionSummaries(taskId)
    return () => {
      active = false
    }
  }, [isTaskCompleted, reloadKey, taskId])

  // 选中产物必须始终属于当前任务；集合变化时回退到最新版本，避免悬空选择。
  // 提前到早退分支之前计算，供生成形态的正文读取 effect 消费（Hooks 不能条件调用）。
  const isGenerationTask = task?.taskType === 'generate'
  const artifacts = task?.artifacts ?? []
  // 导出清单只含"结果类产物"【阶段 7 步骤 7】：original_excel 是原始模板副本
  // （非结果版本，与 hasResultArtifacts 的"结果类"判定同源）；填表形态列出
  // output_excel 与 report 行，生成形态列出 markdown 行——否则 real 链路登记的
  // 原件行会混入"结果版本"单选并被默认选中。
  const exportArtifacts = isGenerationTask
    ? artifacts.filter((artifact) => artifact.artifactType === 'markdown')
    : artifacts.filter(
        (artifact) => artifact.artifactType === 'output_excel' || artifact.artifactType === 'report'
      )
  // 各形态的主产物类型：默认选中该类型最新一行（report 是配套产物，登记在后但
  // 不应抢占默认导出——导出主按钮必须指向已填写文件/正文，而非报告 JSON）。
  const primaryArtifactType = isGenerationTask ? 'markdown' : 'output_excel'
  const selectedArtifact = exportArtifacts.some(
    (artifact) => artifact.artifactId === selectedArtifactId
  )
    ? (exportArtifacts.find((artifact) => artifact.artifactId === selectedArtifactId) ?? null)
    : (exportArtifacts.filter((a) => a.artifactType === primaryArtifactType).at(-1) ??
      exportArtifacts.at(-1) ??
      null)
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

  // 版本切换统一入口：由导出面板单选触发，换版本后旧复制反馈不再适用。
  function handleSelectArtifact(artifactId: string): void {
    setSelectedArtifactId(artifactId)
    setCopyStatus('idle')
  }

  // 历史版本查看/对比入口【阶段 8 步骤 6】：两个模式互斥（打开一个关闭另一个），
  // 状态只影响本地渲染，不发起任何写型请求。
  function handleViewVersion(version: number): void {
    setComparingVersion(null)
    setViewingVersion(version)
  }

  function handleCompareVersion(version: number): void {
    setViewingVersion(null)
    setComparingVersion(version)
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

  // 重新执行入口【阶段 7 步骤 7 恢复，阶段 6 偏离⑪收口】：仅 completed 任务提供
  //（failed 终态的既有路径是进度页"重试失败阶段"，不受本入口影响）。点击经
  // startRerun 回 draft 编辑态，按共享状态路由进入创建页 resume 形态——改文件集/
  // 提示词派生新 Analysis Version 后经幂等 createTask 指纹变化触发服务端
  // restart_version 完整重跑；旧版本产物由服务层不可变语义原样保留可查。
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

  // 结果视图守卫【步骤 9，PRD §5.15】：completed 完整形态；failed 失败终态（文件与
  // 草稿已保留，旧版本产物只读可查）；draft 且有历史结果类产物 = startRerun 编辑态
  //（放弃编辑后回来查看旧结果；completed 任务经底部"重新执行"入口进入该状态，
  // 谓词与 use-task-draft 共用同一实现）。其余状态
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
  // 结果版本号取导出清单中主产物类型的最新版本（original_excel/report 不参与编号语义，
  // 报告与输出共享同一 outputVersion 序列，取主产物行即用户视角的"当前结果版本"）。
  const latestVersion = exportArtifacts
    .filter((artifact) => artifact.artifactType === primaryArtifactType)
    .at(-1)?.version
  const sourceCount = task.sourceFiles?.length ?? 0
  // Mock 说明文案的判据是任务自身的 Provider（正文是否由 Mock Provider 生成），
  // 而非全局连接模式——real 后端同样可能装配 Mock Provider（如测试后端）。
  const isMockProvider = (task.providerBinding?.providerId ?? 'mock') === 'mock'
  // 内容区修饰类：仅生成形态挂 --generation，开启 Wrapper 内的等高规则
  //（导出面板与 Markdown 预览等高）；填表形态双板块保持内容自适应。
  const contentClassName = isGenerationTask
    ? 'task-result__content task-result__content--generation'
    : 'task-result__content'
  // ===== 阶段 8 步骤 6 的派生状态 =====
  // 当前活动分析版本号：快照缺失时防御性回落摘要列表的最新版本（仓储按版本号降序）。
  const activeVersionNumber = task.analysisVersion ?? versionSummaries?.[0]?.analysisVersion
  // 版本区块仅在完成态且版本摘要非空时渲染（查询失败/无版本行时隐藏）。
  const showVersionPanel =
    viewMode === 'completed' &&
    (versionSummaries?.length ?? 0) > 0 &&
    activeVersionNumber !== undefined
  // 历史查看态与对比态互斥；历史查看态下页面以只读详情承接，隐藏全部写操作入口。
  const isViewingHistory = viewingVersion !== null
  const isComparing = comparingVersion !== null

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
                  ? `${task.name} · ${sourceCount} 份来源材料${latestVersion ? ` · 当前结果版本 v${latestVersion}` : ''}${isMockProvider ? '；正文由 Mock Provider 确定性生成' : ''}。`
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
                {viewMode === 'failed' ? '文件与任务草稿已保留' : '保存并重新执行后生成新版本'}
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
            分析未完成，你的文件和任务草稿已保留，可回到任务列表查看任务进度。
          </p>
        )
      ) : null}
      {viewMode === 'rerun-draft' ? (
        <p className="task-result__notice" role="status">
          任务已进入重新执行编辑；可回到编辑页调整来源文件或任务提示词，旧版本结果保留可查。
        </p>
      ) : null}

      {/* 历史版本查看提示条【阶段 8 步骤 6】：主区进入"正在查看历史版本 vN"只读态，
          底部写操作入口随之隐藏，退出动作唯一（返回当前版本）。 */}
      {isViewingHistory ? (
        <div className="task-result__version-banner" role="status">
          <div className="task-result__version-banner-main">
            <History size={18} strokeWidth={1.9} aria-hidden="true" />
            <p className="task-result__version-banner-text">
              正在查看历史版本 v{viewingVersion}（只读复现，不提供任何写操作）。
            </p>
          </div>
          <Button
            variant="outlined"
            leadingIcon={<Undo2 size={16} strokeWidth={2} aria-hidden="true" />}
            onClick={() => setViewingVersion(null)}
          >
            返回当前版本
          </Button>
        </div>
      ) : null}

      {viewMode === 'completed' && !isGenerationTask && report && !isViewingHistory ? (
        <ResultMetrics report={report} />
      ) : null}

      {/* 版本对比态【阶段 8 步骤 6】：主区整体让位给两版本对比面板（填表字段级
          diff / 生成 markdown 并排），关闭对比后回到当前结果视图。 */}
      {isComparing && activeVersionNumber !== undefined && comparingVersion !== null ? (
        <VersionComparePanel
          taskId={task.taskId}
          taskType={task.taskType}
          currentVersion={activeVersionNumber}
          targetVersion={comparingVersion}
          onClose={() => setComparingVersion(null)}
        />
      ) : isViewingHistory && viewingVersion !== null ? (
        /* 历史版本只读详情态：字段明细/报告统计/校验问题/产物清单按选定版本渲染。 */
        <VersionDetailView taskId={task.taskId} version={viewingVersion} taskType={task.taskType} />
      ) : (
        <div className={contentClassName}>
          {viewMode === 'completed' && !isGenerationTask ? (
            <ResultPreview task={task} locateRequest={locateRequest} />
          ) : isGenerationTask ? (
            // 生成形态在失败/编辑态仍渲染 MarkdownPreview：readArtifactContent 无任务
            // 状态门槛，旧版本正文只读可查（PRD：旧版本与产物原样保留）。
            // 复制/导出动作区置于板块内部下方（用户实测反馈 2026-09-06）。
            <MarkdownPreview
              artifact={selectedArtifact}
              content={artifactContent}
              loading={contentLoading}
              error={scopedError?.scope === 'content' ? scopedError.error : null}
              onRetry={reloadArtifactContent}
              actions={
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
                  {viewMode === 'completed' ? (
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
                  ) : null}
                  {exportMessage ? (
                    <p className="task-result__export-message" role="status">
                      {exportMessage}
                    </p>
                  ) : null}
                  <Button
                    variant="primary"
                    disabled={!selectedArtifact}
                    isLoading={exporting}
                    loadingLabel="正在导出"
                    leadingIcon={<Download size={16} strokeWidth={2} aria-hidden="true" />}
                    onClick={() => void handleExport(selectedArtifact?.artifactId ?? '')}
                  >
                    导出 Markdown{selectedArtifact ? ` v${selectedArtifact.version}` : ''}
                  </Button>
                </>
              }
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
              <ValidationIssues
                issues={report.issues}
                fields={report.fields}
                onLocateField={(fieldId) => setLocateRequest({ fieldId, nonce: Date.now() })}
              />
            ) : null}
            {/* 报告上下文（Provider 四元组/来源清单/分析版本）【阶段 8 步骤 5】：
              纯渲染报告契约携带的上下文三元组；生成形态无填表报告（spec §4.9 仅
              填表报告），其来源材料已由下方来源文件区呈现，不重复渲染本面板。 */}
            {viewMode === 'completed' && !isGenerationTask && report ? (
              <ReportContextPanel report={report} />
            ) : null}
            <ExportPanel
              artifacts={exportArtifacts}
              originalFileName={
                isGenerationTask
                  ? undefined
                  : (task.originalFileName ?? task.targetFile?.fileName ?? '未命名工作簿')
              }
              selectedArtifactId={activeArtifactId}
              onSelect={handleSelectArtifact}
              kind={isGenerationTask ? 'markdown' : 'excel'}
              mockProvider={isMockProvider}
              backendConnection={backendConnection}
            />
          </aside>
        </div>
      )}

      {/* 来源材料文件区【步骤 10，PRD §5.15】：只读消费统一来源行，承接资料库
          回链徽标、已删条目提示条与副本缺失错误态；置于结果预览/导出板块下方，
          让结果正文优先呈现；无来源文件（历史快照缺失）时整块不渲染。 */}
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

      {/* 版本查询面板【阶段 8 步骤 6】：listVersions 摘要驱动的版本选择器与对比
          入口，填表/生成共用（生成形态的旧"版本历史"卡片区块按用户反馈维持移除，
          版本切换仍由导出面板单选承接，本面板只承载查看与对比）。 */}
      {showVersionPanel ? (
        <VersionHistoryPanel
          versions={versionSummaries ?? []}
          activeVersion={activeVersionNumber}
          viewingVersion={viewingVersion}
          onViewVersion={handleViewVersion}
          onCompareVersion={handleCompareVersion}
        />
      ) : null}

      {/* 操作记录板块保留填表形态渲染，并激活其"版本历史"产物条目（跨版本结果类
          产物按版本分组呈现，点击切换导出/预览选中，只读）；生成形态按用户反馈
          （2026-09-06）不渲染本板块。 */}
      {!isGenerationTask ? (
        <TaskHistoryPanel
          task={task}
          versionedArtifacts={exportArtifacts}
          selectedArtifactId={activeArtifactId}
          onSelectArtifact={handleSelectArtifact}
        />
      ) : null}

      {/* 填表形态的导出反馈保留在页面底部（生成形态的反馈在预览板块动作区内）。 */}
      {exportMessage && !isGenerationTask ? (
        <p className="task-result__export-message" role="status">
          {exportMessage}
        </p>
      ) : null}

      {/* 历史版本查看态隐藏全部底部动作【阶段 8 步骤 6】：只读复现不提供任何写
          操作入口（返回审核/重新执行/导出均回当前版本态后再使用）。 */}
      {isViewingHistory ? null : (
        <div className="task-result__actions">
          {/* 生成形态的复制/导出动作已移入 Markdown 预览板块内部下方（用户实测
              反馈 2026-09-06）；底部动作区仅保留填表动作与生成编辑态入口。 */}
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
          {viewMode === 'completed' && !isGenerationTask ? (
            // 填表完成态的重新执行为次级动作（§13 文案"重新执行"），主操作仍是导出。
            // 入口曾按用户反馈整体移除（2026-09-06），阶段 7 步骤 7 按计划收窄恢复且
            // 仅限填表任务：填表链路需要 completed 后的完整重跑入口（阶段 6 偏离⑪收口
            // ——此前 real 任务止步审核态，成功版本后无重跑路径；REX-002）；生成任务的
            // 入口维持用户要求的移除状态（generation-flow E2E 锁定），failed 终态不恢复，
            // 继续走进度页"重试失败阶段"。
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
          {!isGenerationTask ? (
            <Button
              variant={viewMode === 'completed' ? 'primary' : 'outlined'}
              disabled={!selectedArtifact}
              isLoading={exporting}
              loadingLabel="正在导出"
              leadingIcon={<Download size={16} strokeWidth={2} aria-hidden="true" />}
              onClick={() => void handleExport(selectedArtifact?.artifactId ?? '')}
            >
              导出结果{selectedArtifact ? ` v${selectedArtifact.version}` : ''}
            </Button>
          ) : null}
        </div>
      )}
    </Wrapper>
  )
}
