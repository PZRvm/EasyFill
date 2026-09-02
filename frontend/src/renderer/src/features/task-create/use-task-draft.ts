import { useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import type { ContextBudget, FillTaskState, TaskFile } from '@shared/contracts/task'
import type { EasyFillError } from '@shared/errors'
import { getTaskRoute } from '@shared/task-route'
import { useSession } from '../../app/providers/session-context'
import { easyfillApi } from '../../services/easyfill-api'

// 任务创建页的草稿生命周期编排 hook（自 views/task-create 上提）。
//
// 职责边界：hook 只负责"什么时候调哪个 IPC、状态如何同步与门禁"——
// ensureDraft 惰性建草稿、syncTaskSnapshot 统一回填、busyAction 互斥、
// 恢复草稿（resume）与 FILE_SELECTION_CANCELLED 静默处理；
// 视图只保留布局、文案与样式。
//
// Main 语义：文件选择由系统对话框完成，页面只接收安全元数据 DTO，
// 永远不接触 File 对象或本机路径。

/** 错误面板按来源定位重试动作；resume 为恢复草稿专用。 */
export type TaskDraftErrorScope =
  'resume' | 'draft' | 'target' | 'source' | 'files' | 'capacity' | 'analysis'

export interface ScopedTaskDraftError {
  error: EasyFillError
  scope: TaskDraftErrorScope
}

/** busyAction 的互斥键：同一时刻只允许一个任务动作（移除按文件 ID 细分）。 */
export type TaskDraftBusyAction =
  | 'resume'
  | 'draft'
  | 'target'
  | 'source'
  | 'prepare'
  | 'capacity'
  | 'analysis'
  | `remove:${string}`
  | undefined

// 用户取消系统文件对话框不是失败：不触发错误面板，只提示"未做任何更改"。
const FILE_SELECTION_CANCELLED = 'FILE_SELECTION_CANCELLED'

function isFileSelectionCancelled(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === FILE_SELECTION_CANCELLED
  )
}

/** 可恢复编辑的任务状态（对齐 Main 的文件集合可编辑前置条件）。 */
const EDITABLE_STATUSES: FillTaskState['status'][] = [
  'draft',
  'failed',
  'cancelled',
  'checking_context'
]

export interface UseTaskDraftResult {
  name: string
  /** 输入任务名称；一旦有非空内容就清除名称错误提示。 */
  updateName: (value: string) => void
  nameError: string | undefined
  task: FillTaskState | null
  targetFile: TaskFile | undefined
  sourceFiles: TaskFile[]
  budget: ContextBudget | undefined
  privacyConfirmed: boolean
  setPrivacyConfirmed: (value: boolean) => void
  busyAction: TaskDraftBusyAction
  notice: string | undefined
  scopedError: ScopedTaskDraftError | undefined
  handleSelectTarget: () => Promise<void>
  handleAddSources: () => Promise<void>
  /** 从资料库选择器确认加入【3.2 追加】：入参只有 entryId 列表，复制由 Main 完成。 */
  handleAddSourcesFromLibrary: (entryIds: string[]) => Promise<void>
  handleRemoveFile: (file: TaskFile) => Promise<void>
  handlePrepareAndCheck: () => Promise<void>
  /** 触发完整分析（内部异步；按钮已由门禁禁用，这里返回 void 便于直接作 onClick）。 */
  handleAnalyze: () => void
  retryAction: (() => void) | undefined
}

export function useTaskDraft(): UseTaskDraftResult {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const resumeTaskId = searchParams.get('taskId')
  const { handleApiError } = useSession()
  const [name, setName] = useState('')
  const [nameError, setNameError] = useState<string>()
  const [task, setTask] = useState<FillTaskState | null>(null)
  const [targetFile, setTargetFile] = useState<TaskFile>()
  const [sourceFiles, setSourceFiles] = useState<TaskFile[]>([])
  const [budget, setBudget] = useState<ContextBudget>()
  const [privacyConfirmed, setPrivacyConfirmed] = useState(false)
  const [busyAction, setBusyAction] = useState<TaskDraftBusyAction>(
    resumeTaskId ? 'resume' : undefined
  )
  const [notice, setNotice] = useState<string>()
  const [scopedError, setScopedError] = useState<ScopedTaskDraftError>()
  // 最近一次失败的资料库选择入参：source 作用域的错误面板重试需要区分
  // "重开系统文件对话框"与"重发资料库复制请求"，否则重试动作会指错入口。
  const failedLibraryEntryIds = useRef<string[] | null>(null)

  // 恢复既有草稿：仅文件集合仍可编辑的任务留在本页，其余按状态转发。
  useEffect(() => {
    if (!resumeTaskId) return
    let active = true

    void easyfillApi.tasks
      .get(resumeTaskId)
      .then((restoredTask) => {
        if (!active) return
        if (!EDITABLE_STATUSES.includes(restoredTask.status)) {
          navigate(getTaskRoute(restoredTask.taskId, restoredTask.status), { replace: true })
          return
        }
        syncTaskSnapshot(restoredTask)
        setName(restoredTask.name)
        setNotice('已恢复本地任务草稿，可从上次文件状态继续。')
      })
      .catch((error: unknown) => {
        if (active) setScopedError({ scope: 'resume', error: handleApiError(error) })
      })
      .finally(() => {
        if (active) setBusyAction(undefined)
      })

    return () => {
      active = false
    }
  }, [handleApiError, navigate, resumeTaskId])

  function syncTaskSnapshot(nextTask: FillTaskState): void {
    setTask(nextTask)
    setTargetFile(nextTask.targetFile)
    setSourceFiles(nextTask.sourceFiles ?? [])
    setBudget(nextTask.contextBudget)
  }

  /** 惰性建草稿：首次文件动作前确保任务存在；名称缺失就地提示。 */
  async function ensureDraft(): Promise<FillTaskState | undefined> {
    if (task) return task
    const trimmedName = name.trim()
    if (!trimmedName) {
      setNameError('请先输入任务名称，再选择文件')
      return undefined
    }

    setBusyAction('draft')
    setScopedError(undefined)
    try {
      const createdTask = await easyfillApi.tasks.createDraft({ name: trimmedName })
      syncTaskSnapshot(createdTask)
      setName(createdTask.name)
      setNameError(undefined)
      setNotice('草稿已安全建立；文件选择由系统窗口完成，页面不会接收本机路径。')
      return createdTask
    } catch (error: unknown) {
      setScopedError({ scope: 'draft', error: handleApiError(error) })
      return undefined
    } finally {
      setBusyAction(undefined)
    }
  }

  async function handleSelectTarget(): Promise<void> {
    const currentTask = await ensureDraft()
    if (!currentTask) return
    setBusyAction('target')
    setScopedError(undefined)
    try {
      const selectedFile = await easyfillApi.tasks.setTargetFile(currentTask.taskId)
      const reused = targetFile?.contentHash === selectedFile.contentHash
      setTargetFile(selectedFile)
      setTask((current) =>
        current
          ? reused
            ? current
            : { ...current, status: 'draft', targetFile: selectedFile, contextBudget: undefined }
          : current
      )
      if (!reused) {
        setBudget(undefined)
        setPrivacyConfirmed(false)
      }
      setNotice(
        reused
          ? '检测到相同目标内容，已复用当前任务中的文件，不会重复计算容量。'
          : '目标工作簿已登记；Main 仅返回安全元数据，不向页面暴露路径。'
      )
    } catch (error: unknown) {
      if (isFileSelectionCancelled(error)) {
        // 取消不是失败：不触发错误面板，仅提示未做任何更改。
        setNotice('已取消选择目标工作簿，任务文件未改变。')
      } else {
        setScopedError({ scope: 'target', error: handleApiError(error) })
      }
    } finally {
      setBusyAction(undefined)
    }
  }

  async function handleAddSources(): Promise<void> {
    const currentTask = await ensureDraft()
    if (!currentTask) return
    setBusyAction('source')
    setScopedError(undefined)
    try {
      const selectedFiles = await easyfillApi.tasks.addSourceFiles(currentTask.taskId)
      const previousHashes = new Set(sourceFiles.map((file) => file.contentHash))
      const additions = selectedFiles.filter((file) => !previousHashes.has(file.contentHash))
      setSourceFiles(selectedFiles)
      setTask((current) =>
        current
          ? additions.length === 0
            ? current
            : { ...current, status: 'draft', sourceFiles: selectedFiles, contextBudget: undefined }
          : current
      )
      if (additions.length > 0) {
        setBudget(undefined)
        setPrivacyConfirmed(false)
        setNotice(`已加入 ${additions.length} 份来源材料；全部材料将作为不可拆分集合检查容量。`)
      } else {
        setNotice('所选内容已存在，已按内容 Hash 复用，未重复加入或累计容量。')
      }
    } catch (error: unknown) {
      if (isFileSelectionCancelled(error)) {
        setNotice('已取消添加来源材料，任务文件未改变。')
      } else {
        // 系统对话框路径失败后，source 作用域的重试应重开文件选择而非资料库复制。
        failedLibraryEntryIds.current = null
        setScopedError({ scope: 'source', error: handleApiError(error) })
      }
    } finally {
      setBusyAction(undefined)
    }
  }

  // 从资料库选择器加入来源材料【3.2 追加】：语义与 handleAddSources 完全对齐——
  // 惰性建草稿、busyAction 'source' 互斥、按内容 Hash 去重比较与同一套提示文案；
  // 区别只在入参（entryId 列表，Renderer 零路径零 File 对象）与无"用户取消"分支
  //（选择器内取消不会走到这里，只有确认后才发起复制请求）。
  async function handleAddSourcesFromLibrary(entryIds: string[]): Promise<void> {
    // 空列表不发起请求（选择器在未勾选时已禁用确认按钮，此处是第二道防线）。
    if (entryIds.length === 0) return
    const currentTask = await ensureDraft()
    if (!currentTask) return
    setBusyAction('source')
    setScopedError(undefined)
    try {
      const nextSourceFiles = await easyfillApi.tasks.addSourceFilesFromLibrary(
        currentTask.taskId,
        entryIds
      )
      failedLibraryEntryIds.current = null
      const previousHashes = new Set(sourceFiles.map((file) => file.contentHash))
      const additions = nextSourceFiles.filter((file) => !previousHashes.has(file.contentHash))
      setSourceFiles(nextSourceFiles)
      setTask((current) =>
        current
          ? additions.length === 0
            ? current
            : {
                ...current,
                status: 'draft',
                sourceFiles: nextSourceFiles,
                contextBudget: undefined
              }
          : current
      )
      if (additions.length > 0) {
        setBudget(undefined)
        setPrivacyConfirmed(false)
        setNotice(`已加入 ${additions.length} 份来源材料；全部材料将作为不可拆分集合检查容量。`)
      } else {
        setNotice('所选内容已存在，已按内容 Hash 复用，未重复加入或累计容量。')
      }
    } catch (error: unknown) {
      // 记录失败入参：source 作用域的错误重试按原列表重发资料库复制请求。
      failedLibraryEntryIds.current = entryIds
      setScopedError({ scope: 'source', error: handleApiError(error) })
    } finally {
      setBusyAction(undefined)
    }
  }

  async function handleRemoveFile(file: TaskFile): Promise<void> {
    if (!task) return
    setBusyAction(`remove:${file.id}`)
    setScopedError(undefined)
    try {
      await easyfillApi.tasks.removeTaskFile(task.taskId, file.id)
      const nextTarget = file.role === 'target_workbook' ? undefined : targetFile
      const nextSources = sourceFiles.filter((source) => source.id !== file.id)
      setTargetFile(nextTarget)
      setSourceFiles(nextSources)
      setBudget(undefined)
      setPrivacyConfirmed(false)
      setTask({
        ...task,
        status: 'draft',
        targetFile: nextTarget,
        sourceFiles: nextSources,
        contextBudget: undefined,
        decisions: [],
        error: undefined
      })
      setNotice(`已移除“${file.fileName}”；容量结果已失效，需要重新准备并检查。`)
    } catch (error: unknown) {
      setScopedError({ scope: 'files', error: handleApiError(error) })
    } finally {
      setBusyAction(undefined)
    }
  }

  async function checkCapacity(taskId: string): Promise<void> {
    setBusyAction('capacity')
    setScopedError(undefined)
    try {
      const nextBudget = await easyfillApi.tasks.checkCapacity(taskId)
      setBudget(nextBudget)
      setTask((current) => (current ? { ...current, contextBudget: nextBudget } : current))
      setNotice(
        nextBudget.status === 'fits'
          ? '容量检查通过；确认完整发送范围后即可开始分析。'
          : '容量未通过。请移除或替换材料后重新检查，系统不会摘要、截断或部分提交。'
      )
    } catch (error: unknown) {
      setScopedError({ scope: 'capacity', error: handleApiError(error) })
    } finally {
      setBusyAction(undefined)
    }
  }

  async function handlePrepareAndCheck(): Promise<void> {
    if (!task || !targetFile || sourceFiles.length === 0) return
    setBusyAction('prepare')
    setScopedError(undefined)
    try {
      const preparedTask = await easyfillApi.tasks.prepareFiles(task.taskId)
      syncTaskSnapshot(preparedTask)
      const failedFiles = [preparedTask.targetFile, ...(preparedTask.sourceFiles ?? [])].filter(
        (file) => file?.status === 'failed'
      )
      if (failedFiles.length > 0 || preparedTask.status === 'failed') {
        if (preparedTask.error) {
          setScopedError({ scope: 'files', error: preparedTask.error })
        }
        setNotice('至少一份文件未准备完成；整批分析已阻止，请就地重试或移除失败材料。')
        setBusyAction(undefined)
        return
      }
      await checkCapacity(preparedTask.taskId)
    } catch (error: unknown) {
      setScopedError({ scope: 'files', error: handleApiError(error) })
      setBusyAction(undefined)
    }
  }

  async function handleAnalyze(): Promise<void> {
    if (!task) return
    setBusyAction('analysis')
    setScopedError(undefined)
    try {
      const analyzedTask = await easyfillApi.tasks.analyze(task.taskId)
      navigate(getTaskRoute(analyzedTask.taskId, analyzedTask.status))
    } catch (error: unknown) {
      setScopedError({ scope: 'analysis', error: handleApiError(error) })
    } finally {
      setBusyAction(undefined)
    }
  }

  // 错误面板的重试动作按错误来源回到对应操作（取消类错误不会进入错误面板）；
  // source 作用域按最近失败来源区分：资料库复制失败按原 entryId 列表重发，
  // 系统文件选择失败则重开对话框。资料库来源失败的重试在闭包构造时快照
  // entryId 列表（ref 为 null 时不构造该分支），消除对"ref 与 scopedError 恒同步"
  // 的隐式依赖：后续新增 source 作用域错误路径也不会把 null 传进 handler。
  const failedLibraryIds = failedLibraryEntryIds.current
  const retryAction =
    scopedError?.scope === 'target'
      ? () => void handleSelectTarget()
      : scopedError?.scope === 'source'
        ? failedLibraryIds
          ? () => void handleAddSourcesFromLibrary(failedLibraryIds)
          : () => void handleAddSources()
        : scopedError?.scope === 'files'
          ? () => void handlePrepareAndCheck()
          : scopedError?.scope === 'capacity' && task
            ? () => void checkCapacity(task.taskId)
            : scopedError?.scope === 'analysis'
              ? () => void handleAnalyze()
              : undefined

  return {
    name,
    updateName: (value: string) => {
      setName(value)
      // 有非空输入即清除名称错误，避免残留上次的校验提示。
      if (value.trim()) setNameError(undefined)
    },
    nameError,
    task,
    targetFile,
    sourceFiles,
    budget,
    privacyConfirmed,
    setPrivacyConfirmed,
    busyAction,
    notice,
    scopedError,
    handleSelectTarget,
    handleAddSources,
    handleAddSourcesFromLibrary,
    handleRemoveFile,
    handlePrepareAndCheck,
    handleAnalyze: () => {
      void handleAnalyze()
    },
    retryAction
  }
}
