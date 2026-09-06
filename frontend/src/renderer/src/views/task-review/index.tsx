import { useEffect, useMemo, useState } from 'react'
import { ArrowLeft, ArrowRight, FileCheck2, ShieldAlert, TriangleAlert } from 'lucide-react'
import { useNavigate, useParams } from 'react-router-dom'
import styled from 'styled-components'
import type { FieldDecision, FillTaskState, SourceReference } from '@shared/contracts/task'
import type { BackendConnection } from '@shared/contracts/settings'
import type { EasyFillError } from '@shared/errors'
import { getTaskRoute } from '@shared/task-route'
import { useSession } from '../../app/providers/session-context'
import { Button } from '../../components/Button/Button'
import { Drawer } from '../../components/Drawer/Drawer'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { LoadingState } from '../../components/LoadingState/LoadingState'
import { easyfillApi } from '../../services/easyfill-api'
import { ReviewBlockers } from './components/ReviewBlockers'
import { ReviewFieldTable, type ReviewFilter } from './components/ReviewFieldTable'
import { ReviewMetrics } from './components/ReviewMetrics'
import { SourceReferenceList } from '../../components/SourceReferenceList/SourceReferenceList'
import { getDecisionSources, hasValidConfirmedSource } from './source-references'

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};

  .task-review__back,
  .task-review__header,
  .task-review__footer,
  .task-review__notice {
    display: flex;
    align-items: center;
  }

  .task-review__back {
    width: fit-content;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: 0;
    color: ${({ theme }) => theme.colors.text.link};
    border: 0;
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-review__back:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-review__header {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.xl};
    flex-wrap: wrap;
  }

  .task-review__title,
  .task-review__description,
  .task-review__notice-title,
  .task-review__notice-copy,
  .task-review__footer-copy,
  .task-review__optional-copy {
    margin: 0;
  }

  .task-review__title {
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .task-review__description {
    max-width: 72ch;
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-review__notice {
    align-items: flex-start;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-review__notice-mark {
    width: 38px;
    height: 38px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.link};
  }

  /* 不可识别区域提示条（FRM-006）：警告色变体，语义是“跳过不写”而非错误 */
  .task-review__notice--warning {
    background: ${({ theme }) => theme.colors.surface.warning};
  }

  .task-review__notice--warning .task-review__notice-mark {
    color: ${({ theme }) => theme.colors.text.warning};
  }

  .task-review__notice-title {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-review__notice-copy {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-review__footer {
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

  .task-review__footer-copy,
  .task-review__optional-copy {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-review__footer-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .task-review__optional-confirm {
    display: inline-flex;
    align-items: flex-start;
    gap: ${({ theme }) => theme.spacing.sm};
    max-width: 54ch;
    cursor: pointer;
  }

  .task-review__optional-confirm input {
    margin-top: ${({ theme }) => theme.spacing.xs};
    accent-color: ${({ theme }) => theme.colors.action.primary};
  }

  .task-review__optional-confirm:focus-within {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  /* 覆盖确认门禁提示（FRM-005）：与既有提交阻断项同形态的危险色提示 */
  .task-review__overwrite-gate {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.lg};
    color: ${({ theme }) => theme.colors.text.danger};
    border: 1px solid ${({ theme }) => theme.colors.border.danger};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.danger};
  }

  .task-review__overwrite-gate-item {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    margin: 0;
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  /* 将覆盖已有值清单（旧值 → 新值对照） */
  .task-review__overwrite {
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .task-review__overwrite-title,
  .task-review__overwrite-label,
  .task-review__overwrite-old,
  .task-review__overwrite-new {
    margin: 0;
  }

  .task-review__overwrite-title {
    margin-bottom: ${({ theme }) => theme.spacing.sm};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-review__overwrite-table {
    width: 100%;
    table-layout: fixed;
    border-collapse: collapse;
  }

  .task-review__overwrite-table th,
  .task-review__overwrite-table td {
    padding: ${({ theme }) => theme.spacing.md};
    text-align: left;
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
    vertical-align: middle;
    overflow-wrap: anywhere;
  }

  .task-review__overwrite-table th {
    color: ${({ theme }) => theme.colors.text.secondary};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-review__overwrite-label {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-review__overwrite-old {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    text-decoration: line-through;
  }

  .task-review__overwrite-new {
    color: ${({ theme }) => theme.colors.text.warning};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-review__overwrite-arrow {
    width: 34px;
    color: ${({ theme }) => theme.colors.text.secondary};
  }
`

function getReviewBlocker(field: FieldDecision): string | null {
  if (!hasValidConfirmedSource(field)) {
    return `已确认字段“${field.label}”缺少来源引用，不能写入`
  }
  if (
    field.status === 'Conflict' &&
    !field.userModified &&
    field.selectedAlternativeIndex === undefined
  ) {
    return `“${field.label}”尚未选择冲突候选或填写结果`
  }
  if (
    field.status === 'Conflict' &&
    field.selectedAlternativeIndex !== undefined &&
    getDecisionSources(field).length === 0
  ) {
    return `“${field.label}”选择的冲突候选缺少来源引用`
  }
  if (field.required && !field.finalValue?.trim()) return `必填字段“${field.label}”仍为空`
  if (field.requiresReview) return `“${field.label}”仍未完成风险处理`
  return null
}

// 审核页保留校验、提交和路由编排，统计、阻断项与字段表格由私有组件呈现。
export function TaskReviewView(): React.JSX.Element {
  const { taskId } = useParams()
  const navigate = useNavigate()
  const { handleApiError } = useSession()
  const [task, setTask] = useState<FillTaskState | null>(null)
  const [filter, setFilter] = useState<ReviewFilter>('all')
  const [sources, setSources] = useState<SourceReference[]>([])
  const [sourceTitle, setSourceTitle] = useState('字段来源')
  const [sourceDrawerOpen, setSourceDrawerOpen] = useState(false)
  const [optionalEmptyConfirmed, setOptionalEmptyConfirmed] = useState(false)
  // 已有值覆盖确认勾选【FRM-005】：组件本地 state 不持久化，每次进入页面重置为未勾选，
  // 覆盖已有值必须在每次确认时重新显式表达（数据原则「显式确认」）。
  const [overwriteConfirmed, setOverwriteConfirmed] = useState(false)
  // 输出预告条文案模式感知【阶段 7】：经 preload settings API 读取 backendConnection，
  // real 模式提示将生成新文件，mock 模式保留 Mock 说明。
  const [backendConnection, setBackendConnection] = useState<BackendConnection>('mock')
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<EasyFillError | null>(null)
  // 阶段 6 诚实过渡【real 模式】：确认后服务端返回 WRITE_PENDING_PHASE7（Excel 写入
  // 阶段 7 接入），以信息提示呈现而非红色错误面板；任务保留在最终审核状态。
  const [writePending, setWritePending] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    let active = true
    if (!taskId) return

    void easyfillApi.tasks
      .get(taskId)
      .then((nextTask) => {
        if (active) setTask(nextTask)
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

  // 预告条模式感知：与任务加载并发读取应用设置，仅取 backendConnection 一项；
  // 该条目是信息预告而非阻断项，设置读取失败时静默保持 mock 文案，不打断审核工作台。
  useEffect(() => {
    let active = true
    void easyfillApi.settings
      .get()
      .then((settings) => {
        if (active) setBackendConnection(settings.backendConnection)
      })
      .catch(() => {
        // 读取失败保持默认 mock 文案（安全默认：不宣称真实写入能力）
      })
    return () => {
      active = false
    }
  }, [])

  const blockers = useMemo(() => {
    return (
      task?.decisions.flatMap((field) => {
        const reason = getReviewBlocker(field)
        return reason ? [{ field, reason }] : []
      }) ?? []
    )
  }, [task])
  const optionalEmpty = useMemo(
    () => task?.decisions.filter((field) => !field.required && !field.finalValue?.trim()) ?? [],
    [task]
  )
  // 将覆盖已有值清单【FRM-005】：模板已有非空值（existingValue 非空字符串）且最终值非空
  // 且与旧值不同的字段。确认写入前必须显式勾选页级覆盖确认，否则阻断生成。
  const overwriteFields = useMemo(() => {
    if (!task) return []
    return task.decisions.flatMap((field) => {
      const schemaField = task.formSchema?.fields.find((item) => item.id === field.fieldId)
      const existingValue = schemaField?.existingValue
      if (!existingValue || !field.finalValue?.trim() || existingValue === field.finalValue) {
        return []
      }
      return [{ field, existingValue, newValue: field.finalValue }]
    })
  }, [task])
  // 覆盖确认门禁：存在覆盖字段且未勾选时确认按钮保持禁用
  const overwriteBlocked = overwriteFields.length > 0 && !overwriteConfirmed

  async function confirmTask(): Promise<void> {
    if (
      !taskId ||
      blockers.length > 0 ||
      overwriteBlocked ||
      (optionalEmpty.length > 0 && !optionalEmptyConfirmed)
    ) {
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const completedTask = await easyfillApi.tasks.confirm(taskId)
      navigate(`/tasks/${encodeURIComponent(completedTask.taskId)}/result`)
    } catch (caughtError) {
      const normalized = handleApiError(caughtError)
      if (normalized.code === 'WRITE_PENDING_PHASE7') {
        // 诚实过渡：信息态提示（不进红色错误面板），页面保留在审核态可继续操作
        setWritePending(true)
      } else {
        setError(normalized)
      }
    } finally {
      setSubmitting(false)
    }
  }

  function reloadTask(): void {
    setLoading(true)
    setError(null)
    setReloadKey((current) => current + 1)
  }

  function openSources(title: string, nextSources: SourceReference[]): void {
    setSourceTitle(title)
    setSources(nextSources)
    setSourceDrawerOpen(true)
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

  if (loading) return <LoadingState label="正在汇总填写结果" />

  if (!task) {
    return (
      <Wrapper>
        {error ? (
          <ErrorPanel error={error} onRetry={error.retryable ? reloadTask : undefined} />
        ) : null}
        <Button variant="outlined" onClick={() => navigate('/tasks')}>
          返回任务列表
        </Button>
      </Wrapper>
    )
  }

  if (task.status !== 'awaiting_confirmation') {
    const recoveryRoute = getTaskRoute(task.taskId, task.status)
    return (
      <Wrapper>
        <ErrorPanel
          error={{
            code: 'TASK_ROUTE_MISMATCH',
            message:
              task.status === 'completed'
                ? '该任务已经生成结果，请从结果页返回审核以创建新版本。'
                : '当前任务尚未进入最终审核阶段，请恢复到正确步骤。',
            retryable: false
          }}
        />
        <Button variant="primary" onClick={() => navigate(recoveryRoute, { replace: true })}>
          恢复任务
        </Button>
      </Wrapper>
    )
  }

  const sourcedCount = task.decisions.filter((field) => getDecisionSources(field).length > 0).length
  const sourceRate = task.decisions.length
    ? Math.round((sourcedCount / task.decisions.length) * 100)
    : 100
  // 不可识别区域【FRM-006】：分析阶段标记为无法安全识别的区域，写入前提示不会触碰
  const unrecognizedRegions = task.formSchema?.unrecognizedRegions ?? []
  // 输出文件名沿用既有命名口径：<原名>_已填写.xlsx（vN 版本后缀由写入链路在阶段 7 步骤 6 决定）
  const baseFileName = task.originalFileName ?? task.targetFile?.fileName ?? '任务结果.xlsx'
  const outputFileName = baseFileName.replace(/\.xlsx$/i, '_已填写.xlsx')

  return (
    <Wrapper>
      <button
        className="task-review__back"
        type="button"
        onClick={() => navigate(`/tasks/${encodeURIComponent(task.taskId)}/resolve`)}
      >
        <ArrowLeft size={16} strokeWidth={2} aria-hidden="true" />
        返回修改风险字段
      </button>

      <header className="task-review__header">
        <div>
          <h1 className="task-review__title">填写审核</h1>
          <p className="task-review__description">
            {task.name} · 确认最终值与来源后生成新的 Excel 文件
          </p>
        </div>
        <ReviewMetrics
          writableCount={task.decisions.length - blockers.length}
          sourceRate={sourceRate}
        />
      </header>

      {error ? (
        <ErrorPanel error={error} onRetry={error.retryable ? reloadTask : undefined} />
      ) : null}

      {blockers.length > 0 ? <ReviewBlockers blockers={blockers} /> : null}

      {overwriteBlocked ? (
        // 覆盖确认门禁句（与既有 blocker 提示同形态）：指明需核对清单并勾选确认
        <aside className="task-review__overwrite-gate" aria-label="覆盖确认门禁">
          <p className="task-review__overwrite-gate-item">
            <ShieldAlert size={16} strokeWidth={2} aria-hidden="true" />
            检测到 {overwriteFields.length} 个字段将覆盖模板已有值，请核对“将覆盖已有值的字段”清单，
            并勾选“我确认覆盖”后再生成结果。
          </p>
        </aside>
      ) : null}

      <ReviewFieldTable
        task={task}
        filter={filter}
        onFilterChange={setFilter}
        onOpenSources={openSources}
      />

      {overwriteFields.length > 0 ? (
        // 旧值 → 新值对照清单：用户勾选确认前可逐字段核对将被覆盖的模板已有值
        <section className="task-review__overwrite" aria-label="将覆盖已有值的字段">
          <h2 className="task-review__overwrite-title">
            将覆盖已有值的字段（{overwriteFields.length} 个）
          </h2>
          <table className="task-review__overwrite-table">
            <thead>
              <tr>
                <th>字段</th>
                <th>旧值（模板已有）</th>
                <th aria-hidden="true" scope="col" />
                <th>新值（确认后写入）</th>
              </tr>
            </thead>
            <tbody>
              {overwriteFields.map(({ field, existingValue, newValue }) => (
                <tr key={field.fieldId}>
                  <td>
                    <p className="task-review__overwrite-label">{field.label}</p>
                  </td>
                  <td>
                    <p className="task-review__overwrite-old">{existingValue}</p>
                  </td>
                  <td className="task-review__overwrite-arrow" aria-hidden="true">
                    <ArrowRight size={14} strokeWidth={2} />
                  </td>
                  <td>
                    <p className="task-review__overwrite-new">{newValue}</p>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}

      {unrecognizedRegions.length > 0 ? (
        // 不可识别区域提示条【FRM-006 / PRD §5.5】：写入前告知这些位置不会被触碰
        <aside className="task-review__notice task-review__notice--warning" role="status">
          <span className="task-review__notice-mark" aria-hidden="true">
            <TriangleAlert size={19} strokeWidth={2} />
          </span>
          <div>
            <p className="task-review__notice-title">
              检测到 {unrecognizedRegions.length} 处无法安全识别的区域，写入时不会触碰这些位置
            </p>
            <p className="task-review__notice-copy">
              {unrecognizedRegions.map((region) => `${region.sheet}!${region.range}`).join('、')}
              区域内容保持原样；如需填写这些位置，请先在模板中把它们整理为可识别的字段。
            </p>
          </div>
        </aside>
      ) : null}

      <aside className="task-review__notice">
        <span className="task-review__notice-mark" aria-hidden="true">
          <FileCheck2 size={19} strokeWidth={2} />
        </span>
        <div>
          <p className="task-review__notice-title">输出为新文件，不覆盖原始模板</p>
          {/* 文案模式感知：real 模式说明将生成新文件；mock 模式保留 Mock 演示说明 */}
          <p className="task-review__notice-copy">
            {backendConnection === 'real'
              ? `确认后将生成 “${outputFileName}”（新文件，原始模板保持不变）。`
              : `预计生成 “${outputFileName}”，Mock 阶段不会写入真实磁盘。`}
          </p>
        </div>
      </aside>

      {writePending ? (
        // 诚实过渡提示【real 模式确认后】：复用通知条样式，role=status 表达非错误语义
        <aside className="task-review__notice" role="status">
          <span className="task-review__notice-mark" aria-hidden="true">
            <FileCheck2 size={19} strokeWidth={2} />
          </span>
          <div>
            <p className="task-review__notice-title">Excel 写入将在阶段 7 接入</p>
            <p className="task-review__notice-copy">
              本次确认的审核结果已在本地冻结，任务保留在最终审核状态（可返回修改风险字段）； Excel
              文件写入将在阶段 7 接入，届时可直接基于已冻结的审核值生成结果文件。
            </p>
          </div>
        </aside>
      ) : null}

      <footer className="task-review__footer">
        <p className="task-review__footer-copy">
          {blockers.length > 0
            ? `还有 ${blockers.length} 个关键风险，需返回风险页处理。`
            : overwriteBlocked
              ? `还有 ${overwriteFields.length} 个字段将覆盖模板已有值，需勾选覆盖确认后才能生成新文件。`
              : '关键风险均已处理，确认选填空值后即可生成新文件。'}
        </p>
        <div className="task-review__footer-actions">
          {optionalEmpty.length > 0 ? (
            <label className="task-review__optional-confirm">
              <input
                type="checkbox"
                checked={optionalEmptyConfirmed}
                onChange={(event) => setOptionalEmptyConfirmed(event.target.checked)}
              />
              <span className="task-review__optional-copy">
                我确认 {optionalEmpty.map((field) => field.label).join('、')} 等{' '}
                {optionalEmpty.length} 个选填字段保持为空
              </span>
            </label>
          ) : null}
          {overwriteFields.length > 0 ? (
            // 覆盖确认勾选（样式与文案参照“选填空值确认”）：未勾选时确认按钮保持禁用
            <label className="task-review__optional-confirm">
              <input
                type="checkbox"
                checked={overwriteConfirmed}
                onChange={(event) => setOverwriteConfirmed(event.target.checked)}
              />
              <span className="task-review__optional-copy">
                我确认覆盖 {overwriteFields.map(({ field }) => field.label).join('、')} 等{' '}
                {overwriteFields.length} 个字段的已有值
              </span>
            </label>
          ) : null}
          <Button
            variant="primary"
            disabled={
              blockers.length > 0 ||
              overwriteBlocked ||
              (optionalEmpty.length > 0 && !optionalEmptyConfirmed)
            }
            isLoading={submitting}
            loadingLabel="正在生成"
            leadingIcon={<FileCheck2 size={16} strokeWidth={2} aria-hidden="true" />}
            onClick={() => void confirmTask()}
          >
            确认并生成结果
          </Button>
        </div>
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
