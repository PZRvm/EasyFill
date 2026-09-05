import { useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import type { FillTaskState, TaskArtifact, TaskFile, TaskType } from '@shared/contracts/task'
import type { EasyFillError } from '@shared/errors'
import { getTaskRoute } from '@shared/task-route'
import { useSession } from '../../app/providers/session-context'
import { easyfillApi } from '../../services/easyfill-api'

// "结果类产物"判定【审查 L4 收口】：存在除 original_excel 原件外的产物
// （output / report / markdown）即视为任务已产出过结果。两个消费点共用同一谓词：
// - use-task-draft：resume + 有结果产物 ⇒ 重新执行编辑态；
// - task-result：draft + 有结果产物 ⇒ 重执行编辑后回看旧结果。
// 不能只看 artifacts 非空——普通草稿准备文件后也会登记 original_excel 原件产物，
// 从列表恢复的普通草稿会被误判（E2E 回归曾捕获）。
export function hasResultArtifacts(artifacts: readonly TaskArtifact[] | undefined): boolean {
  return (artifacts ?? []).some((artifact) => artifact.artifactType !== 'original_excel')
}

// 任务创建页的草稿生命周期编排 hook（自 views/task-create 上提）。
//
// 职责边界：hook 只负责"什么时候调哪个 IPC、状态如何同步与门禁"——
// ensureDraft 惰性建草稿、syncTaskSnapshot 统一回填、busyAction 互斥、
// 恢复草稿（resume）与 FILE_SELECTION_CANCELLED 静默处理；
// 视图只保留布局、文案与样式。
//
// 阶段 4 追加任务类型与任务提示词编排：类型只在建草稿前可选（落库后不可更改，
// 契约约束）；提示词在 createDraft 时随草稿提交，草稿建立后的修改在"推进流程"
// 动作（准备文件 / 开始分析或生成）前经 commitPrompt 统一落库——服务层语义是
// "实际变化即新 Analysis Version"，按动作提交可避免每次按键都派生新版本。
//
// Main 语义：文件选择由系统对话框完成，页面只接收安全元数据 DTO，
// 永远不接触 File 对象或本机路径。

/** 错误面板按来源定位重试动作；resume 为恢复草稿专用。 */
export type TaskDraftErrorScope = 'resume' | 'draft' | 'target' | 'source' | 'files' | 'analysis'

export interface ScopedTaskDraftError {
  error: EasyFillError
  scope: TaskDraftErrorScope
}

/** busyAction 的互斥键：同一时刻只允许一个任务动作（移除按文件 ID 细分）。 */
export type TaskDraftBusyAction =
  'resume' | 'draft' | 'target' | 'source' | 'prepare' | 'analysis' | `remove:${string}` | undefined

// 用户取消系统文件对话框不是失败：不触发错误面板，只提示"未做任何更改"。
const FILE_SELECTION_CANCELLED = 'FILE_SELECTION_CANCELLED'

/**
 * 元凶点名【2026-09】：服务端/主进程错误在 details.fileName（或 file_name）里
 * 携带具体文件时，把文件名前置到错误消息——"哪个文件不符合格式"一眼可见，
 * 不再只给笼统的类型性文案。无定位信息（网络/状态机等）时原样返回。
 */
function nameCulpritFile(error: EasyFillError): EasyFillError {
  const details = error.details as { fileName?: unknown; file_name?: unknown } | undefined
  const name =
    typeof details?.fileName === 'string'
      ? details.fileName
      : typeof details?.file_name === 'string'
        ? details.file_name
        : undefined
  if (!name || error.message.includes(name)) return error
  return { ...error, message: `「${name}」${error.message}` }
}

function isFileSelectionCancelled(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === FILE_SELECTION_CANCELLED
  )
}

/** 可恢复编辑的任务状态（对齐 Main 的文件集合可编辑前置条件）。 */
const EDITABLE_STATUSES: FillTaskState['status'][] = ['draft', 'failed', 'cancelled']

export interface UseTaskDraftResult {
  name: string
  /** 输入任务名称；一旦有非空内容就清除名称错误提示。 */
  updateName: (value: string) => void
  nameError: string | undefined
  /**
   * 重新执行编辑态【阶段 4 步骤 9】：resume 恢复的任务携带历史产物（从结果页
   * startRerun 进入）。创建页据此切换编辑态文案与"放弃编辑"返回动作；普通
   * 草稿恢复（从未产出结果）不满足该条件，返回动作仍是任务列表。
   */
  isRerunEditing: boolean
  /** 生效任务类型：草稿建立后以落库类型为准，建立前消费本地选择状态。 */
  taskType: TaskType
  /** 切换任务类型（阶段 4）：仅草稿建立前允许，切换不重置任何已填输入。 */
  updateTaskType: (next: TaskType) => void
  prompt: string
  /** 输入任务提示词；一旦编辑过即视为 touched，供生成任务必填校验派生错误。 */
  updatePrompt: (value: string) => void
  /** 生成任务必填校验的派生错误；填表任务选填，恒为 undefined。 */
  promptError: string | undefined
  task: FillTaskState | null
  targetFile: TaskFile | undefined
  sourceFiles: TaskFile[]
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
  /** 触发开始分析（填表走 analyze）/开始生成（生成走 confirm）；按钮已由门禁禁用。 */
  handleStart: () => void
  retryAction: (() => void) | undefined
}

export function useTaskDraft(): UseTaskDraftResult {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const resumeTaskId = searchParams.get('taskId')
  const { handleApiError } = useSession()
  const [name, setName] = useState('')
  const [nameError, setNameError] = useState<string>()
  // 任务类型与提示词【阶段 4】：类型默认填表，建草稿前可切换且切换不重置其他输入；
  // promptTouched 记录"编辑过提示词"，生成任务的必填错误只在 touched 且为空时派生，
  // 避免页面一打开就报错。
  const [taskType, setTaskType] = useState<TaskType>('form_fill')
  const [prompt, setPrompt] = useState('')
  const [promptTouched, setPromptTouched] = useState(false)
  const [task, setTask] = useState<FillTaskState | null>(null)
  const [targetFile, setTargetFile] = useState<TaskFile>()
  const [sourceFiles, setSourceFiles] = useState<TaskFile[]>([])
  const [privacyConfirmed, setPrivacyConfirmed] = useState(false)
  const [busyAction, setBusyAction] = useState<TaskDraftBusyAction>(
    resumeTaskId ? 'resume' : undefined
  )
  const [notice, setNotice] = useState<string>()
  const [scopedError, setScopedError] = useState<ScopedTaskDraftError>()
  // 最近一次失败的资料库选择入参：source 作用域的错误面板重试需要区分
  // "重开系统文件对话框"与"重发资料库复制请求"，否则重试动作会指错入口。
  const failedLibraryEntryIds = useRef<string[] | null>(null)
  // 在途建草稿 Promise【用户实测反馈 UNIQUE 主键冲突】：确认添加连点两次会让
  // 两个 handleAddSourcesFromLibrary 在 task 状态回填前同时跑 ensureDraft，
  // 各自建一个草稿（真实服务层曾因序号窗口撞主键）。共享同一在途 Promise，
  // 一次动作只建一个草稿。
  const draftInFlight = useRef<Promise<FillTaskState | undefined> | null>(null)

  // 生效类型与提示词必填错误：草稿建立后以落库 taskType 为准（类型不可更改），
  // 建立前消费本地切换状态；错误只在生成任务 + 编辑过 + 为空时出现。
  const effectiveTaskType = task?.taskType ?? taskType
  const promptError =
    effectiveTaskType === 'generate' && promptTouched && !prompt.trim()
      ? '生成任务必须填写任务提示词'
      : undefined

  // 重新执行编辑态判定【阶段 4 步骤 9】：本页以 resume 形态（?taskId=）打开，且
  // 恢复的任务快照携带历史"结果类"产物——startRerun 只回 draft 编辑态不删除任何
  // 旧版本，因此"resume + 有结果产物"即可判定为从结果页进入的重执行编辑；普通
  // 草稿恢复（从未产出结果）不进入该形态。task 异步恢复完成前恒为 false。
  const isRerunEditing = Boolean(resumeTaskId) && hasResultArtifacts(task?.artifacts)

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
        // 类型与提示词随任务快照恢复：生成任务的提示词已落库且必填保留。
        setTaskType(restoredTask.taskType)
        setPrompt(restoredTask.prompt ?? '')
        // 恢复提示按文件就绪状态分流：存在未就绪文件时直接点名下一步动作，
        // 避免恢复后面对整列"等待读取"却无从下手（用户实测反馈的交互断点）。
        const unreadyCount = [restoredTask.targetFile, ...(restoredTask.sourceFiles ?? [])].filter(
          (file) => file && file.status !== 'ready'
        ).length
        setNotice(
          unreadyCount > 0
            ? '已恢复本地任务草稿；确认发送范围后点击「开始」继续。'
            : '已恢复本地任务草稿，可从上次文件状态继续。'
        )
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
  }

  /**
   * 惰性建草稿（并发去重包装）：同一时刻只允许一个在途建草稿请求，并发调用共享
   * 同一 Promise；完成后清空引用，后续动作重新走完整流程。
   */
  function ensureDraft(): Promise<FillTaskState | undefined> {
    if (task) return Promise.resolve(task)
    if (draftInFlight.current) return draftInFlight.current
    const inFlight = doEnsureDraft().finally(() => {
      draftInFlight.current = null
    })
    draftInFlight.current = inFlight
    return inFlight
  }

  /** 惰性建草稿本体：名称留空以默认名「未命名任务」暂存（建立后仍可编辑）。 */
  async function doEnsureDraft(): Promise<FillTaskState | undefined> {
    if (task) return task
    const trimmedName = name.trim() || '未命名任务'
    const trimmedPrompt = prompt.trim()
    const nameDefaulted = !name.trim()

    setBusyAction('draft')
    setScopedError(undefined)
    try {
      // 提示词非空才随草稿提交（两种类型一致：填表选填，生成允许建后再补）。
      const createdTask = await easyfillApi.tasks.createDraft(
        trimmedPrompt
          ? { taskType, name: trimmedName, prompt: trimmedPrompt }
          : { taskType, name: trimmedName }
      )
      syncTaskSnapshot(createdTask)
      setName(createdTask.name)
      setNameError(undefined)
      setNotice(
        nameDefaulted
          ? '草稿已以「未命名任务」建立；名称与提示词可稍后补填，准备文件前最终确定。'
          : '草稿已安全建立；文件选择由系统窗口完成，页面不会接收本机路径。'
      )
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
            : { ...current, status: 'draft', targetFile: selectedFile }
          : current
      )
      if (!reused) {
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
            : { ...current, status: 'draft', sourceFiles: selectedFiles }
          : current
      )
      if (additions.length > 0) {
        setPrivacyConfirmed(false)
        // 新加入文件停留在"等待读取"，就绪与生成由"开始分析/开始生成"一体完成
        //（容量门禁已移除，2026-09）。
        setNotice(`已加入 ${additions.length} 份来源材料；确认发送范围后即可开始。`)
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
            : { ...current, status: 'draft', sourceFiles: nextSourceFiles }
          : current
      )
      if (additions.length > 0) {
        setPrivacyConfirmed(false)
        setNotice(`已加入 ${additions.length} 份来源材料；确认发送范围后即可开始。`)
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
      setPrivacyConfirmed(false)
      setTask({
        ...task,
        status: 'draft',
        targetFile: nextTarget,
        sourceFiles: nextSources,
        decisions: [],
        error: undefined
      })
      setNotice(`已移除“${file.fileName}”；如已确认发送范围，请重新勾选后开始。`)
    } catch (error: unknown) {
      setScopedError({ scope: 'files', error: handleApiError(error) })
    } finally {
      setBusyAction(undefined)
    }
  }

  /**
   * 名称落库【用户实测反馈】：草稿建立后名称仍可编辑（先选文件时以「未命名任务」
   * 暂存，需要可修正），与提示词一样在推进流程的动作前统一提交。名称不参与输入
   * 指纹——改名不派生新 Analysis Version、不使容量结论失效，因此提交后无需复位
   * 隐私确认。返回值：ok=false 表示名称被清空（必填，就地提示）或提交失败，调用
   * 方必须中止。
   */
  async function commitName(): Promise<boolean> {
    if (!task) return true
    const trimmedName = name.trim()
    if (!trimmedName) {
      setNameError('请填写任务名称')
      return false
    }
    if (task.name === trimmedName) return true
    setBusyAction('draft')
    setScopedError(undefined)
    try {
      const nextTask = await easyfillApi.tasks.updateName(task.taskId, trimmedName)
      syncTaskSnapshot(nextTask)
      setName(trimmedName)
      return true
    } catch (error: unknown) {
      setScopedError({ scope: 'draft', error: handleApiError(error) })
      return false
    } finally {
      setBusyAction(undefined)
    }
  }

  /**
   * 提示词落库【阶段 4】：草稿建立后提示词仍可在本页编辑，但只在开始动作前提交
   * updatePrompt——服务层语义是"实际变化即新 Analysis Version（回 draft）"，按动作
   * 提交避免每次按键都派生新版本。
   * 返回值：ok=false 表示本地清空了生成任务的必填提示词或提交失败，调用方必须中止；
   * task 为已提交后的最新快照（无变化时缺省，调用方沿用当前 task）。
   */
  async function commitPrompt(): Promise<{ ok: boolean; task?: FillTaskState }> {
    if (!task) return { ok: true }
    const nextPrompt = prompt.trim() || undefined
    if ((task.prompt ?? undefined) === nextPrompt) return { ok: true }
    if (task.taskType === 'generate' && nextPrompt === undefined) {
      // 清空生成任务提示词会被服务层拒绝（TASK_PROMPT_REQUIRED）：交由页面门禁与
      // 必填错误文案引导重填，不发起注定失败的请求。
      setPromptTouched(true)
      return { ok: false }
    }
    setBusyAction('draft')
    setScopedError(undefined)
    try {
      const nextTask = await easyfillApi.tasks.updatePrompt(task.taskId, nextPrompt)
      syncTaskSnapshot(nextTask)
      // 提示词变化派生新版本（输入集合语义变化），隐私确认一并复位，
      // 与文件集合变化的行为保持一致。
      setPrivacyConfirmed(false)
      return { ok: true, task: nextTask }
    } catch (error: unknown) {
      setScopedError({ scope: 'draft', error: handleApiError(error) })
      return { ok: false }
    } finally {
      setBusyAction(undefined)
    }
  }

  /**
   * 文件准备（容量门禁已移除，2026-09）：读文件/上传并标记就绪。作为开始动作的
   * 第一步被 handleStart 串行调用；失败（含服务端 FILE_* 的文件级定位）就地呈现，
   * 返回 ok=false 时调用方中止。
   */
  async function prepareFilesForStart(): Promise<boolean> {
    if (!task) return false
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
        // 点名到具体文件【2026-09】：轻提示列出每个失败文件及其原因（行级红字
        // 之外给一眼可读的清单），用户不必逐行扫视就能知道移除哪份。
        const nameAndReason = failedFiles.map(
          (file) => `「${file?.fileName}」${file?.error?.message ?? '未通过检查'}`
        )
        setNotice(
          nameAndReason.length > 0
            ? `以下文件未通过检查：${nameAndReason.join('；')}。请移除或替换后重试。`
            : '至少一份文件未准备完成；请移除失败材料后重试。'
        )
        return false
      }
      return true
    } catch (error: unknown) {
      setScopedError({ scope: 'files', error: nameCulpritFile(handleApiError(error)) })
      return false
    } finally {
      setBusyAction(undefined)
    }
  }

  // 开始分析 / 开始生成【容量门禁已移除，2026-09】：一次动作串行完成
  // 名称/提示词落库 → 文件准备（读文件/上传）→ 分析或生成。填表任务走 analyze
  // （既有链路）；生成任务走 confirm（服务层生成分支：生成 → markdown 产物登记
  // → completed，无人工审核）。
  async function handleStart(): Promise<void> {
    if (!task) return
    if (task.taskType === 'generate' && !prompt.trim()) {
      setPromptTouched(true)
      return
    }
    // 名称先行落库（清空就地拦截）；提示词随后落库（变化即新版本、回 draft）。
    if (!(await commitName())) return
    const commit = await commitPrompt()
    if (!commit.ok) return
    // 文件准备：提示词变化产生的新版本需要重新走准备（上传/读文件），
    // 已就绪且未变化的输入集合同样幂等无害。
    if (!(await prepareFilesForStart())) return
    setBusyAction('analysis')
    setScopedError(undefined)
    try {
      const nextTask =
        task.taskType === 'generate'
          ? await easyfillApi.tasks.confirm(task.taskId)
          : await easyfillApi.tasks.analyze(task.taskId)
      navigate(getTaskRoute(nextTask.taskId, nextTask.status))
    } catch (error: unknown) {
      setScopedError({ scope: 'analysis', error: nameCulpritFile(handleApiError(error)) })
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
          ? () => void handleStart()
          : scopedError?.scope === 'analysis'
            ? () => void handleStart()
            : undefined

  return {
    name,
    updateName: (value: string) => {
      setName(value)
      // 有非空输入即清除名称错误，避免残留上次的校验提示。
      if (value.trim()) setNameError(undefined)
    },
    nameError,
    isRerunEditing,
    taskType: effectiveTaskType,
    // 类型只在草稿建立前可切换（落库后不可更改，契约约束）；切换不重置名称、
    // 提示词或已选文件——类型只影响目标表区块显隐与校验口径。
    updateTaskType: (next: TaskType) => {
      if (!task) setTaskType(next)
    },
    prompt,
    updatePrompt: (value: string) => {
      setPrompt(value)
      // 有过编辑即视为 touched：清空后立即派生必填错误（仅生成任务显示）。
      setPromptTouched(true)
    },
    promptError,
    task,
    targetFile,
    sourceFiles,
    privacyConfirmed,
    setPrivacyConfirmed,
    busyAction,
    notice,
    scopedError,
    handleSelectTarget,
    handleAddSources,
    handleAddSourcesFromLibrary,
    handleRemoveFile,
    handleStart: () => {
      void handleStart()
    },
    retryAction
  }
}
