import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { initialSchemaMigration } from '../migrations/001-initial-schema'
import { taskTypePromptMigration } from '../migrations/002-task-type-prompt'
import { appMetaMigration } from '../migrations/003-app-meta'
import { versionReasonMigration } from '../migrations/004-version-reason'
import { runMigrations } from '../migrations/migrator'
import { getActiveAnalysisVersion, listAnalysisVersions } from './analysis-version-repository'
import { getFieldDecisions } from './field-decision-repository'
import { getFormSchema } from './form-schema-repository'
import { getTaskFiles } from './task-file-repository'
import { listTaskEvents } from './task-record-repository'
import {
  createTask,
  deleteTaskById,
  deriveFillReport,
  deriveOriginalFileName,
  deriveOutputFileName,
  deriveOutputFileRef,
  deriveReportRef,
  getTaskById,
  listTaskVersionSummaries,
  listTasksByOwner,
  listTasksByOwnerPage,
  loadAggregate,
  loadTaskVersionDetail,
  saveAggregate,
  updateTaskCore,
  VERSION_PROMPT_SNIPPET_LENGTH
} from './task-repository'
import type { ArtifactStorageFact } from './task-repository'
import type { TaskArtifactType } from './task-record-repository'
import type { FieldDecision, FillTaskState, TaskFile } from '@shared/contracts/task'
import type { ValidationIssue } from '@shared/contracts/report'
import { isEasyFillError } from '@shared/errors'

// 任务聚合仓储测试：内存库 + 外键开启（与叶子仓储测试同一写法，绝不触碰真实数据目录）。
// 重点覆盖：完整态 round-trip（派生域一律用导出的派生函数构造夹具）、
// 单事务中途失败整体回滚、版本不可变（文件集合变化新版本 + 旧版本原样保留）、
// 同版本全量替换、fill_task 行级 CRUD（含 task_type 创建后不可更改）与 load 的缺失语义。

let db: Database.Database

beforeEach(() => {
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  // 聚合读写覆盖 task_type/prompt（002 列）与 reason（004 列），测试库迁移到现行最新 Schema。
  runMigrations(db, [
    initialSchemaMigration,
    taskTypePromptMigration,
    appMetaMigration,
    versionReasonMigration
  ])
})

afterEach(() => {
  db.close()
})

const TASK_ID = 'task-agg'
const NOW = '2026-09-02T11:00:00.000+08:00'
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

// 产物所属版本的夹具哨兵：真实 analysisVersionId 是保存时生成的 UUID，夹具无法预知，
// 派生函数只做相等比较，因此用哨兵字符串表达"属于当前版本 / 属于旧版本"。
const CURRENT_VERSION = 'v-current'
const OLD_VERSION = 'v-old'

function countRows(table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count
}

/** 统一错误断言：EasyFillError 且 code 匹配。 */
function expectErrorCode(thrown: unknown, code: string): void {
  expect(isEasyFillError(thrown)).toBe(true)
  expect((thrown as { code: string }).code).toBe(code)
}

// ---------- 夹具（派生域一律用被测模块导出的派生函数构造）----------

function makeTargetFile(taskId: string): TaskFile {
  return {
    id: `${taskId}-target`,
    taskId,
    role: 'target_workbook',
    fileName: '奖学金申请.xlsx',
    extension: '.xlsx',
    mimeType: XLSX_MIME,
    sizeBytes: 12800,
    contentHash: 'hash-target',
    status: 'ready',
    adapterId: 'mock-xlsx',
    adapterVersion: '1.0.0',
    estimatedInputUnits: 2400
  }
}

function makeSourceFiles(taskId: string): TaskFile[] {
  return [
    {
      id: `${taskId}-file-S-01`,
      taskId,
      role: 'source',
      sourceId: 'S-01',
      fileName: '个人信息.xlsx',
      extension: '.xlsx',
      mimeType: XLSX_MIME,
      sizeBytes: 8640,
      contentHash: 'hash-S-01',
      status: 'ready',
      adapterId: 'mock-xlsx',
      adapterVersion: '1.0.0',
      estimatedInputUnits: 3600
    },
    {
      id: `${taskId}-file-S-02`,
      taskId,
      role: 'source',
      sourceId: 'S-02',
      fileName: '个人简历.docx',
      extension: '.docx',
      mimeType: DOCX_MIME,
      sizeBytes: 84120,
      contentHash: 'hash-S-02',
      status: 'ready',
      adapterId: 'mock-docx',
      adapterVersion: '1.0.0',
      estimatedInputUnits: 5000
    }
  ]
}

/** 产物夹具：携带存储类型与所属版本（结果域派生判据），DTO 视图由构建器映射。 */
interface TypedArtifact {
  artifactId: string
  version: number
  fileName: string
  artifactType: TaskArtifactType
  analysisVersionId: string
  createdAt: string
}

function makeOutputArtifact(
  taskId: string,
  version: number,
  analysisVersionId: string = CURRENT_VERSION
): TypedArtifact {
  const suffix = version === 1 ? '' : `_v${version}`
  return {
    artifactId: `${taskId}-artifact-${version}`,
    version,
    fileName: `奖学金申请_已填写${suffix}.xlsx`,
    artifactType: 'output_excel',
    analysisVersionId,
    createdAt: NOW
  }
}

/** 产物夹具 → 契约 TaskArtifact DTO 视图（剥离存储事实，与聚合读回形状一致）。 */
function toArtifactDto(artifact: TypedArtifact): NonNullable<FillTaskState['artifacts']>[number] {
  return {
    artifactId: artifact.artifactId,
    artifactType: artifact.artifactType,
    version: artifact.version,
    fileName: artifact.fileName,
    createdAt: artifact.createdAt
  }
}

function factsFor(artifacts: TypedArtifact[]): ArtifactStorageFact[] {
  return artifacts.map((artifact) => ({
    artifactId: artifact.artifactId,
    pathRef: `tasks/${TASK_ID}/artifacts/${artifact.artifactId}.xlsx`,
    artifactType: artifact.artifactType,
    contentHash: `hash-${artifact.artifactId}`
  }))
}

function filesOf(
  targetFile: TaskFile,
  sourceFiles: TaskFile[]
): Array<{ file: TaskFile; pathRef: string }> {
  return [
    { file: targetFile, pathRef: `tasks/${TASK_ID}/files/${targetFile.id}.xlsx` },
    ...sourceFiles.map((file) => ({
      file,
      pathRef: `tasks/${TASK_ID}/files/${file.id}${file.extension}`
    }))
  ]
}

const COMPLETED_STEPS: FillTaskState['steps'] = [
  { id: 'prepare-files', label: '准备任务文件', status: 'completed' },
  { id: 'submit-batch', label: '整批提交文件', status: 'completed' },
  { id: 'direct-analysis', label: '执行直接模型分析', status: 'completed' },
  { id: 'validate-output', label: '校验结构化输出', status: 'completed' },
  { id: 'human-review', label: '等待人工处理', status: 'completed' }
]

function pendingSteps(): FillTaskState['steps'] {
  return COMPLETED_STEPS.map((step) => ({ ...step, status: 'pending' }))
}

/** 四条决策覆盖 Confirmed（富来源）/Conflict（备选+已选）/Missing（最小）/Inferred（推断原因）。 */
function fixtureDecisions(): FieldDecision[] {
  return [
    {
      fieldId: 'field-name',
      label: '申请人姓名',
      required: true,
      status: 'Confirmed',
      candidates: [
        {
          value: '张明远',
          sources: [
            {
              sourceId: 'S-02',
              fileName: '个人简历.docx',
              location: { section: '基本信息' },
              excerpt: '姓名：张明远'
            }
          ],
          confidence: 0.98
        }
      ],
      proposedValue: '张明远',
      sources: [
        {
          sourceId: 'S-01',
          fileName: '个人信息.xlsx',
          location: { sheet: '个人信息', range: 'B4' }
        }
      ],
      finalValue: '张明远',
      selectedCandidateIndex: 0,
      userModified: false,
      requiresReview: false
    },
    {
      fieldId: 'field-phone',
      label: '联系电话',
      required: true,
      status: 'Conflict',
      candidates: [
        {
          value: '13800000000',
          sources: [{ sourceId: 'S-02', fileName: '个人简历.docx', excerpt: '电话：13800000000' }]
        },
        {
          value: '13900000000',
          sources: [
            {
              sourceId: 'S-01',
              fileName: '个人信息.xlsx',
              location: { sheet: '个人信息', range: 'B8' }
            }
          ]
        }
      ],
      alternatives: [
        { value: '13800000000', sources: [{ sourceId: 'S-02', fileName: '个人简历.docx' }] },
        { value: '13900000000', sources: [{ sourceId: 'S-01', fileName: '个人信息.xlsx' }] }
      ],
      finalValue: '13900000000',
      selectedCandidateIndex: 1,
      selectedAlternativeIndex: 1,
      userModified: true,
      requiresReview: false
    },
    {
      fieldId: 'field-emergency-contact',
      label: '紧急联系人',
      required: true,
      status: 'Missing',
      candidates: [],
      userModified: false,
      requiresReview: true
    },
    {
      fieldId: 'field-project-summary',
      label: '项目简介',
      required: false,
      status: 'Inferred',
      candidates: [
        {
          value: '负责智能填表工具开发。',
          sources: [
            { sourceId: 'S-02', fileName: '个人简历.docx', excerpt: '参与智能填表工具开发' }
          ],
          confidence: 0.74
        }
      ],
      proposedValue: '负责智能填表工具开发。',
      reason: '根据项目经历摘要生成',
      finalValue: '负责智能填表工具开发。',
      selectedCandidateIndex: 0,
      userModified: false,
      requiresReview: true,
      inferenceReason: '根据项目经历摘要生成'
    }
  ]
}

/** 版本 4 重新完成时的决策：只引用保留下来的 S-01（S-02 已随文件集合变化删除）。 */
function versionFourDecisions(): FieldDecision[] {
  return [
    {
      fieldId: 'v4-field-name',
      label: '申请人姓名',
      required: true,
      status: 'Confirmed',
      candidates: [
        {
          value: '张明远',
          sources: [
            {
              sourceId: 'S-01',
              fileName: '个人信息.xlsx',
              location: { sheet: '个人信息', range: 'B4' }
            }
          ],
          confidence: 0.9
        }
      ],
      proposedValue: '张明远',
      sources: [{ sourceId: 'S-01', fileName: '个人信息.xlsx' }],
      finalValue: '张明远',
      selectedCandidateIndex: 0,
      userModified: false,
      requiresReview: false
    },
    {
      fieldId: 'v4-field-emergency-contact',
      label: '紧急联系人',
      required: true,
      status: 'Missing',
      candidates: [],
      userModified: false,
      requiresReview: true
    }
  ]
}

const FIXTURE_ISSUES: ValidationIssue[] = [
  { fieldId: 'field-phone', type: 'format', severity: 'error', message: '联系电话格式不正确' },
  { type: 'logic', severity: 'warning', message: '请复核跨字段逻辑关系' }
]

function fixtureActivities(taskId: string): FillTaskState['activities'] {
  return [
    {
      activityId: `${taskId}-activity-1`,
      action: 'review_saved',
      summary: '已保存“申请人姓名”的人工处理结果',
      fieldId: 'field-name',
      createdAt: NOW
    },
    {
      activityId: `${taskId}-activity-2`,
      action: 'result_generated',
      summary: '已生成结果文件 v1',
      createdAt: NOW
    },
    {
      activityId: `${taskId}-activity-3`,
      action: 'exported',
      summary: '已导出 奖学金申请_已填写.xlsx',
      createdAt: NOW
    }
  ]
}

function fixtureFormSchema(taskId: string): NonNullable<FillTaskState['formSchema']> {
  return {
    taskId,
    workbookName: '奖学金申请.xlsx',
    fields: [
      {
        id: 'field-name',
        label: '申请人姓名',
        sheet: '申请表',
        targetRange: 'C4',
        dataType: 'string',
        required: true,
        generative: false
      },
      {
        id: 'field-project-summary',
        label: '项目简介',
        sheet: '申请表',
        targetRange: 'B14:F18',
        dataType: 'string',
        required: false,
        maxLength: 300,
        generative: true
      }
    ],
    unrecognizedRegions: [{ sheet: '封面', range: 'A1:F2', reason: '封面区域不参与识别' }]
  }
}

const FIXTURE_BINDING = {
  providerId: 'mock',
  modelId: 'easyfill-direct-mock-v1',
  adapterVersion: '1.0.0',
  capabilityVersion: 'direct-context-v1'
}

/**
 * 阶段 8 报告上下文夹具：deriveFillReport 需要任务级 版本/来源清单/Provider 信息
 * （spec §4.9）。loadAggregate 读回时按版本行真实版本号与真实来源文件重算，
 * 夹具侧必须同源派生（版本取状态自身、来源清单取状态实际文件），否则
 * round-trip 深度相等断言必挂。
 */
function reportContextOf(state: { analysisVersion?: number; sourceFiles?: TaskFile[] }): {
  analysisVersion: number
  sourceFiles: { sourceId: string; fileName: string; contentHash: string }[]
  providerBinding: typeof FIXTURE_BINDING
} {
  return {
    analysisVersion: state.analysisVersion ?? 1,
    sourceFiles: (state.sourceFiles ?? []).flatMap((file) =>
      file.sourceId
        ? { sourceId: file.sourceId, fileName: file.fileName, contentHash: file.contentHash }
        : []
    ),
    providerBinding: { ...FIXTURE_BINDING }
  }
}

interface CompleteFixture {
  state: FillTaskState
  files: Array<{ file: TaskFile; pathRef: string }>
  facts: ArtifactStorageFact[]
}

/** 构建完整态夹具：结果域（report/输出引用/文件名）全部经派生函数生成。 */
function buildCompleteState(
  taskId: string,
  overrides: {
    analysisVersion?: number
    sourceFiles?: TaskFile[]
    artifacts?: TypedArtifact[]
  } = {}
): CompleteFixture {
  const targetFile = makeTargetFile(taskId)
  const sourceFiles = overrides.sourceFiles ?? makeSourceFiles(taskId)
  const artifacts = overrides.artifacts ?? [makeOutputArtifact(taskId, 1)]
  const decisions = fixtureDecisions()
  const issues = structuredClone(FIXTURE_ISSUES)
  const state: FillTaskState = {
    taskId,
    userId: 'user-agg',
    name: '2026 奖学金申请',
    taskType: 'form_fill',
    status: 'completed',
    analysisVersion: overrides.analysisVersion ?? 3,
    providerBinding: { ...FIXTURE_BINDING },
    targetFile,
    sourceFiles,
    originalFileName: deriveOriginalFileName(targetFile),
    progress: 100,
    steps: structuredClone(COMPLETED_STEPS),
    formSchema: fixtureFormSchema(taskId),
    decisions,
    validationIssues: issues,
    artifacts: artifacts.map((artifact) => ({
      artifactId: artifact.artifactId,
      artifactType: artifact.artifactType,
      version: artifact.version,
      fileName: artifact.fileName,
      createdAt: artifact.createdAt
    })),
    activities: fixtureActivities(taskId),
    createdAt: NOW,
    updatedAt: NOW
  }
  // 结果域四键联动：活动版本存在输出产物才出现（夹具产物默认属于当前版本）。
  const outputFileRef = deriveOutputFileRef(artifacts, CURRENT_VERSION)
  if (outputFileRef !== undefined) {
    state.outputFileRef = outputFileRef
    state.reportRef = deriveReportRef(taskId, artifacts, CURRENT_VERSION)
    state.outputFileName = deriveOutputFileName(artifacts, CURRENT_VERSION)
    state.report = deriveFillReport(taskId, decisions, issues, reportContextOf(state))
  }
  return { state, files: filesOf(targetFile, sourceFiles), facts: factsFor(artifacts) }
}

// ---------- 用例 ----------

describe('fill_task 行级 CRUD', () => {
  it('createTask 后按 owner 可见；updateTaskCore 更新可变列；delete 后读取抛 TASK_NOT_FOUND', () => {
    createTask(db, { taskId: 'task-row-1', ownerLocalId: 'user-a', name: '行级任务一' })
    createTask(db, { taskId: 'task-row-2', ownerLocalId: 'user-b', name: '行级任务二' })

    const listed = listTasksByOwner(db, 'user-a')
    expect(listed.map((task) => task.id)).toEqual(['task-row-1'])
    expect(listed[0]).toMatchObject({
      id: 'task-row-1',
      ownerLocalId: 'user-a',
      name: '行级任务一',
      status: 'draft',
      activeAnalysisVersion: null,
      remoteTaskId: null,
      completedAt: null,
      errorCode: null,
      errorMessage: null
    })

    updateTaskCore(db, 'task-row-1', {
      status: 'failed',
      errorCode: 'PROVIDER_TIMEOUT',
      errorMessage: 'AI 服务响应超时'
    })
    expect(getTaskById(db, 'task-row-1').status).toBe('failed')
    expect(getTaskById(db, 'task-row-1').errorCode).toBe('PROVIDER_TIMEOUT')

    // 显式传 null 表示清空列，而不是跳过。
    updateTaskCore(db, 'task-row-1', { status: 'draft', errorCode: null, errorMessage: null })
    expect(getTaskById(db, 'task-row-1').errorCode).toBeNull()

    let missing: unknown
    try {
      updateTaskCore(db, 'task-404', { name: '不存在' })
    } catch (error) {
      missing = error
    }
    expectErrorCode(missing, 'TASK_NOT_FOUND')

    expect(deleteTaskById(db, 'task-row-1')).toBe(true)
    expect(deleteTaskById(db, 'task-row-1')).toBe(false)
    let deleted: unknown
    try {
      getTaskById(db, 'task-row-1')
    } catch (error) {
      deleted = error
    }
    expectErrorCode(deleted, 'TASK_NOT_FOUND')
    expect(listTasksByOwner(db, 'user-a')).toEqual([])
  })

  it('task_type 随创建落库且创建后不可更改：缺省 form_fill，读取携带真实类型', () => {
    // 缺省创建：未显式携带类型时落列默认值 form_fill（与 002 迁移回填口径一致）。
    createTask(db, { taskId: 'task-type-default', ownerLocalId: 'user-a', name: '缺省类型' })
    expect(getTaskById(db, 'task-type-default').taskType).toBe('form_fill')

    // 生成任务：创建路径显式携带，行读取与列表读取都携带真实类型。
    createTask(db, {
      taskId: 'task-type-generate',
      ownerLocalId: 'user-a',
      name: '生成任务',
      taskType: 'generate'
    })
    expect(getTaskById(db, 'task-type-generate').taskType).toBe('generate')
    // 同批插入同毫秒，列表最新在前：generate 在前、default 在后。
    expect(listTasksByOwner(db, 'user-a').map((task) => [task.id, task.taskType])).toEqual([
      ['task-type-generate', 'generate'],
      ['task-type-default', 'form_fill']
    ])

    // updateTaskCore 的可变列不包含 task_type：任何更新路径都无法改写任务类型。
    updateTaskCore(db, 'task-type-generate', { name: '改名后的生成任务' })
    expect(getTaskById(db, 'task-type-generate').name).toBe('改名后的生成任务')
    expect(getTaskById(db, 'task-type-generate').taskType).toBe('generate')
  })
})

describe('listTasksByOwnerPage 服务端分页（步骤 8）', () => {
  // 夹具：user-a 五条任务（3 条 draft + 1 条 failed + 1 条 completed）+ user-b 一条。
  // 同批插入落在同一毫秒内，排序由 rowid DESC 兜底：最新插入的在前。
  function seedPageTasks(): void {
    createTask(db, { taskId: 'task-page-1', ownerLocalId: 'user-a', name: '分页一' })
    createTask(db, { taskId: 'task-page-2', ownerLocalId: 'user-a', name: '分页二' })
    createTask(db, { taskId: 'task-page-3', ownerLocalId: 'user-a', name: '分页三' })
    createTask(db, { taskId: 'task-page-4', ownerLocalId: 'user-a', name: '分页四' })
    createTask(db, { taskId: 'task-page-5', ownerLocalId: 'user-a', name: '分页五' })
    createTask(db, { taskId: 'task-other', ownerLocalId: 'user-b', name: '他人任务' })
    updateTaskCore(db, 'task-page-4', { status: 'failed' })
    updateTaskCore(db, 'task-page-5', { status: 'completed' })
  }

  it('statuses 为 null 时跳过状态条件：LIMIT/OFFSET 分页 + COUNT 全量总数', () => {
    seedPageTasks()

    const page1 = listTasksByOwnerPage(db, 'user-a', { statuses: null, page: 1, pageSize: 2 })
    expect(page1).toMatchObject({ total: 5 })
    expect(page1.items.map((task) => task.id)).toEqual(['task-page-5', 'task-page-4'])

    const page3 = listTasksByOwnerPage(db, 'user-a', { statuses: null, page: 3, pageSize: 2 })
    expect(page3.items.map((task) => task.id)).toEqual(['task-page-1'])

    // 越界页返回空页但 total 如实计数（页码钳制由调用方按 total 处理）。
    const beyond = listTasksByOwnerPage(db, 'user-a', { page: 9, pageSize: 2 })
    expect(beyond).toMatchObject({ items: [], total: 5 })
  })

  it('statuses 非空时按状态集合参数化过滤，total 为筛选后总数', () => {
    seedPageTasks()

    // 'draft' 状态（'pending' 筛选的子集）：3 条中取第 2 页每页 2 条，仅剩最早一条。
    const drafts = listTasksByOwnerPage(db, 'user-a', {
      statuses: ['draft'],
      page: 2,
      pageSize: 2
    })
    expect(drafts).toMatchObject({ total: 3 })
    expect(drafts.items.map((task) => task.id)).toEqual(['task-page-1'])

    // 多状态 IN 列表（'failed' + 'completed'，对应 recoverable + completed 语义并集）。
    const mixed = listTasksByOwnerPage(db, 'user-a', {
      statuses: ['failed', 'completed'],
      page: 1,
      pageSize: 20
    })
    expect(mixed.items.map((task) => task.id)).toEqual(['task-page-5', 'task-page-4'])

    // owner 隔离：user-b 只看到自己的草稿，user-a 的任务行不可见。
    const others = listTasksByOwnerPage(db, 'user-b', {
      statuses: ['draft'],
      page: 1,
      pageSize: 20
    })
    expect(others).toMatchObject({ total: 1 })
    expect(others.items.map((task) => task.id)).toEqual(['task-other'])
  })

  it('非法分页参数按调用错误抛出（page 从 1 起、pageSize 至少 1）', () => {
    expect(() => listTasksByOwnerPage(db, 'user-a', { page: 0, pageSize: 2 })).toThrow()
    expect(() => listTasksByOwnerPage(db, 'user-a', { page: 1, pageSize: 0 })).toThrow()
  })
})

describe('saveAggregate / loadAggregate 完整往返', () => {
  it('完整态 round-trip：文件/版本/表单/决策/校验/产物/活动/报告深度相等', () => {
    const { state, files, facts } = buildCompleteState(TASK_ID)

    saveAggregate(db, state, files, { fileSetHash: 'fileset-v3', artifactFacts: facts })

    expect(loadAggregate(db, TASK_ID)).toEqual(state)
    // 审计事件随保存追加（不属于契约 DTO，但证明保存路径完整执行）。
    expect(countRows('task_event')).toBe(1)
  })

  it('失败任务 round-trip：error 与失败步骤完整恢复', () => {
    const targetFile = makeTargetFile(TASK_ID)
    const failedSource: TaskFile = {
      ...makeSourceFiles(TASK_ID)[1],
      status: 'failed',
      error: {
        code: 'TASK_FILE_READ_FAILED',
        message: '无法读取来源文件，请移除后重试',
        retryable: false
      }
    }
    const state: FillTaskState = {
      taskId: TASK_ID,
      userId: 'user-agg',
      name: '文件读取失败场景',
      taskType: 'form_fill',
      status: 'failed',
      analysisVersion: 3,
      providerBinding: { ...FIXTURE_BINDING },
      targetFile,
      sourceFiles: [failedSource],
      originalFileName: deriveOriginalFileName(targetFile),
      progress: 18,
      steps: [
        { id: 'prepare-files', label: '准备任务文件', status: 'failed' },
        { id: 'submit-batch', label: '整批提交文件', status: 'pending' },
        { id: 'direct-analysis', label: '执行直接模型分析', status: 'pending' },
        { id: 'validate-output', label: '校验结构化输出', status: 'pending' },
        { id: 'human-review', label: '等待人工处理', status: 'pending' }
      ],
      decisions: [],
      validationIssues: [],
      error: {
        code: 'TASK_FILE_READ_FAILED',
        message: '至少一个来源文件读取失败',
        retryable: false
      },
      createdAt: NOW,
      updatedAt: NOW
    }

    saveAggregate(db, state, filesOf(targetFile, [failedSource]), { fileSetHash: 'fileset-v3' })

    expect(loadAggregate(db, TASK_ID)).toEqual(state)
  })

  it('生成任务 round-trip：task_type=generate 与提示词随版本行落库并完整恢复', () => {
    // 生成任务无目标表：只有来源文件，提示词挂版本行（§2.4 修改即新版本）。
    const sourceFiles = makeSourceFiles('task-generate')
    const state: FillTaskState = {
      taskId: 'task-generate',
      userId: 'user-agg',
      name: '生成个人陈述',
      taskType: 'generate',
      status: 'completed',
      analysisVersion: 1,
      providerBinding: { ...FIXTURE_BINDING },
      sourceFiles,
      prompt: '请依据材料生成一份个人陈述，突出学业表现。',
      originalFileName: '尚未选择目标工作簿',
      progress: 100,
      steps: structuredClone(COMPLETED_STEPS),
      decisions: [],
      validationIssues: [],
      createdAt: NOW,
      updatedAt: NOW
    }
    const files = sourceFiles.map((file) => ({
      file,
      pathRef: `tasks/task-generate/files/${file.id}${file.extension}`
    }))
    saveAggregate(db, state, files, { fileSetHash: 'fileset-generate' })

    const loaded = loadAggregate(db, 'task-generate')
    expect(loaded).toEqual(state)

    // 版本行真实持有 prompt 与任务的生成类型事实。
    const [version] = listAnalysisVersions(db, 'task-generate')
    expect(version.prompt).toBe('请依据材料生成一份个人陈述，突出学业表现。')
  })

  it('同一版本重复保存：决策按最新状态全量替换，版本行不新增', () => {
    const { state, files, facts } = buildCompleteState(TASK_ID)
    saveAggregate(db, state, files, { fileSetHash: 'fileset-v3', artifactFacts: facts })

    const updatedDecisions = structuredClone(state.decisions)
    updatedDecisions[0].finalValue = '李四'
    updatedDecisions[0].userModified = true
    const state2: FillTaskState = {
      ...state,
      decisions: updatedDecisions,
      // 报告是派生域：决策变化后必须用同一派生函数重建。
      report: deriveFillReport(
        TASK_ID,
        updatedDecisions,
        state.validationIssues,
        reportContextOf(state)
      ),
      updatedAt: '2026-09-02T12:00:00.000+08:00'
    }

    // 版本行已存在（无需 fileSetHash）、产物均已登记（无需 facts）。
    saveAggregate(db, state2, files)

    expect(loadAggregate(db, TASK_ID)).toEqual(state2)
    expect(listAnalysisVersions(db, TASK_ID)).toHaveLength(1)
  })
})

describe('聚合保存的事务边界', () => {
  it('双目标表在聚合保存中被拒：事务回滚且 fill_task 不留半写', () => {
    const { state, files, facts } = buildCompleteState(TASK_ID)
    const secondTarget: TaskFile = {
      ...makeTargetFile(TASK_ID),
      id: `${TASK_ID}-target-2`,
      contentHash: 'hash-target-2'
    }
    const badFiles = [...files, { file: secondTarget, pathRef: `tasks/${TASK_ID}/t2.xlsx` }]

    let thrown: unknown
    try {
      saveAggregate(db, state, badFiles, { fileSetHash: 'fileset-v3', artifactFacts: facts })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).message).toMatch(/UNIQUE constraint failed/)

    // 任务行在文件写入之前已插入，必须随事务一并回滚。
    let missing: unknown
    try {
      getTaskById(db, TASK_ID)
    } catch (error) {
      missing = error
    }
    expectErrorCode(missing, 'TASK_NOT_FOUND')
    expect(countRows('fill_task')).toBe(0)
    expect(countRows('task_file')).toBe(0)
  })

  it('聚合保存中途失败（决策引用越界 source_id）整体回滚，任何表无残留', () => {
    const { state, files, facts } = buildCompleteState(TASK_ID)
    const badDecisions = structuredClone(state.decisions)
    badDecisions[0].sources = [{ sourceId: 'S-404', fileName: '越界来源.pdf' }]
    const badState: FillTaskState = { ...state, decisions: badDecisions }

    let thrown: unknown
    try {
      saveAggregate(db, badState, files, { fileSetHash: 'fileset-v3', artifactFacts: facts })
    } catch (error) {
      thrown = error
    }
    expectErrorCode(thrown, 'INVALID_INPUT')
    expect((thrown as { message: string }).message).toContain('S-404')

    const taskTables = [
      'fill_task',
      'task_file',
      'analysis_version',
      'form_schema',
      'form_field',
      'field_decision',
      'field_candidate',
      'source_reference',
      'user_action',
      'validation_issue',
      'task_artifact',
      'task_event'
    ]
    for (const table of taskTables) {
      expect(countRows(table)).toBe(0)
    }
  })
})

describe('SaveAggregateOptions.taskEvents 与聚合同事务（审查 L6）', () => {
  it('聚合成功时 linkage 事件随事务落库，与审计事件并存', () => {
    const { state, files, facts } = buildCompleteState(TASK_ID)
    const linkageEvent = {
      taskId: TASK_ID,
      eventType: 'library_source_linked',
      detail: { taskFileId: 'src-1', sourceId: 'lib-1', entryId: 'entry-1', entryName: '实习证明' }
    }

    saveAggregate(db, state, files, {
      fileSetHash: 'fileset-v3',
      artifactFacts: facts,
      taskEvents: [linkageEvent]
    })

    const types = listTaskEvents(db, TASK_ID).map((event) => event.eventType)
    expect(types).toContain('library_source_linked')
    // 审计事件仍在（聚合保存本身的一条）。
    expect(countRows('task_event')).toBe(2)
  })

  it('聚合保存失败时 linkage 事件随事务回滚，不会出现"事件在、行不在"', () => {
    const { state, files, facts } = buildCompleteState(TASK_ID)
    // 决策引用越界触发聚合保存中途失败（同既有回滚用例的失败注入方式）。
    const badDecisions = structuredClone(state.decisions)
    badDecisions[0].sources = [{ sourceId: 'S-404', fileName: '越界来源.pdf' }]
    const badState: FillTaskState = { ...state, decisions: badDecisions }

    let thrown: unknown
    try {
      saveAggregate(db, badState, files, {
        fileSetHash: 'fileset-v3',
        artifactFacts: facts,
        taskEvents: [
          {
            taskId: TASK_ID,
            eventType: 'library_source_linked',
            detail: { taskFileId: 'src-1', sourceId: 'lib-1', entryId: 'entry-1' }
          }
        ]
      })
    } catch (error) {
      thrown = error
    }
    expectErrorCode(thrown, 'INVALID_INPUT')

    // linkage 与审计事件都不落库：事件与文件行永远不会单边存在。
    expect(countRows('task_event')).toBe(0)
    expect(countRows('task_file')).toBe(0)
  })
})

describe('版本不可变与文件集合变化', () => {
  it('删除一个来源 + 版本 +1：旧版本/表单/决策原样保留，新版本生成且可再次完成', () => {
    const first = buildCompleteState(TASK_ID)
    saveAggregate(db, first.state, first.files, {
      fileSetHash: 'fileset-v3',
      artifactFacts: first.facts
    })

    // 旧版本快照：后续保存必须逐字段一致。
    const [v3Row] = listAnalysisVersions(db, TASK_ID)
    const v3Decisions = getFieldDecisions(db, v3Row.id)
    const v3Schema = getFormSchema(db, v3Row.id)

    // 版本 +1（对齐 markFileCollectionChanged）：决策/表单/校验/结果域清空，
    // 历史产物保留（所属版本仍是旧版本）。
    const targetFile = makeTargetFile(TASK_ID)
    const keptSource = makeSourceFiles(TASK_ID)[0]
    const historicalArtifact = makeOutputArtifact(TASK_ID, 1, OLD_VERSION)
    const bumped: FillTaskState = {
      taskId: TASK_ID,
      userId: 'user-agg',
      name: '2026 奖学金申请',
      taskType: 'form_fill',
      status: 'draft',
      analysisVersion: 4,
      providerBinding: { ...FIXTURE_BINDING },
      targetFile,
      sourceFiles: [keptSource],
      originalFileName: deriveOriginalFileName(targetFile),
      progress: 0,
      steps: pendingSteps(),
      decisions: [],
      validationIssues: [],
      artifacts: [toArtifactDto(historicalArtifact)],
      activities: fixtureActivities(TASK_ID),
      createdAt: NOW,
      updatedAt: '2026-09-02T13:00:00.000+08:00'
    }
    saveAggregate(db, bumped, filesOf(targetFile, [keptSource]), { fileSetHash: 'fileset-v4' })
    // 结果域随版本切换消失：旧产物只作历史，不再派生 report/输出引用。
    expect(loadAggregate(db, TASK_ID)).toEqual(bumped)

    // 版本 4 重新完成：决策只引用保留的 S-01，新产物挂到当前版本，结果域恢复。
    // form_field.id 直接使用契约字段 id 且为全局主键：新版本表单字段必须携带新 id。
    const v4Schema = fixtureFormSchema(TASK_ID)
    v4Schema.fields = v4Schema.fields.map((field) => ({ ...field, id: `v4-${field.id}` }))
    const v4Decisions = versionFourDecisions()
    const newArtifact = makeOutputArtifact(TASK_ID, 2, CURRENT_VERSION)
    const allArtifacts = [historicalArtifact, newArtifact]
    const recompleted: FillTaskState = {
      ...bumped,
      status: 'completed',
      progress: 100,
      steps: structuredClone(COMPLETED_STEPS),
      formSchema: v4Schema,
      decisions: v4Decisions,
      report: deriveFillReport(TASK_ID, v4Decisions, [], reportContextOf(bumped)),
      outputFileRef: deriveOutputFileRef(allArtifacts, CURRENT_VERSION),
      reportRef: deriveReportRef(TASK_ID, allArtifacts, CURRENT_VERSION),
      outputFileName: deriveOutputFileName(allArtifacts, CURRENT_VERSION),
      artifacts: allArtifacts.map((artifact) => toArtifactDto(artifact)),
      updatedAt: '2026-09-02T14:30:00.000+08:00'
    }
    saveAggregate(db, recompleted, filesOf(targetFile, [keptSource]), {
      artifactFacts: factsFor([newArtifact])
    })

    // 旧版本三要素不可变；版本行只增不改。
    const versions = listAnalysisVersions(db, TASK_ID)
    expect(versions.map((row) => row.version)).toEqual([3, 4])
    expect(versions.find((row) => row.version === 3)).toEqual(v3Row)
    expect(getFieldDecisions(db, v3Row.id)).toEqual(v3Decisions)
    expect(getFormSchema(db, v3Row.id)).toEqual(v3Schema)

    // 活动版本已切换；文件集合以入参为准（S-02 行被删除）。
    expect(getActiveAnalysisVersion(db, TASK_ID)?.version).toBe(4)
    expect(getTaskFiles(db, TASK_ID).map((file) => file.id)).toEqual([
      `${TASK_ID}-target`,
      `${TASK_ID}-file-S-01`
    ])
    expect(loadAggregate(db, TASK_ID)).toEqual(recompleted)
  })
})

describe('loadAggregate 缺失语义', () => {
  it('任务不存在返回 null；只有 fill_task 行、从未保存聚合的任务同样返回 null', () => {
    // 选定语义：返回 null（而非抛错）。任务行不存在是常规读路径；行存在但活动版本行
    // 缺失意味着聚合从未整体保存、providerBinding 无从派生，两者统一交由服务层用
    // getTaskById 区分后决定是否抛 TASK_NOT_FOUND。
    expect(loadAggregate(db, 'task-404')).toBeNull()

    createTask(db, { taskId: 'task-bare', ownerLocalId: 'user-a', name: '只有行没有聚合' })
    expect(loadAggregate(db, 'task-bare')).toBeNull()
  })
})

// ===== 阶段 8 步骤 6：版本查询（listTaskVersionSummaries / loadTaskVersionDetail）=====
// 双版本夹具（v1/v2 均为完成态、决策/提示词/产物分离）+ 只读负向：
// 任何查询调用后 analysis_version / task_artifact / field_decision 行数不变。
describe('版本查询（阶段 8 步骤 6，只读）', () => {
  const V1_PROMPT = '第一版提示词：汇总两份材料。'
  // 长度刻意超过 VERSION_PROMPT_SNIPPET_LENGTH（40），验证摘要截断。
  const V2_PROMPT = `${'第二版提示词（更长版本用于验证摘要截断行为）：'.padEnd(48, '补')}请突出实习经历与课程成绩，并保持语气正式。`

  /** v2 决策：相对 v1 改一个终值、删一个字段、改一个状态（三种差异形态齐备）。 */
  function secondVersionDecisions(): FieldDecision[] {
    const cloned = structuredClone(fixtureDecisions())
    // 值变化：申请人姓名终值改为第二版人工修正值。
    cloned[0].finalValue = '张明远（第二版）'
    cloned[0].userModified = true
    // 移除字段：联系电话（Conflict 决策）在 v2 不再存在。
    cloned.splice(1, 1)
    // 状态变化：项目简介 Inferred → Confirmed（splice 后索引 2；候选带来源，满足
    // 契约 Confirmed 必须有来源的约束）。
    cloned[2].status = 'Confirmed'
    return cloned
  }

  /**
   * 落库双版本完成态：v1（fixtureDecisions + 产物 v1）→ v2（secondVersionDecisions +
   * 产物 v2，活动版本）。返回两版产物夹具供断言复用。
   */
  function seedTwoVersions(taskId: string): void {
    const v1Output = makeOutputArtifact(taskId, 1)
    const first = buildCompleteState(taskId, { analysisVersion: 1, artifacts: [v1Output] })
    first.state.prompt = V1_PROMPT
    saveAggregate(db, first.state, first.files, {
      fileSetHash: 'fileset-v1',
      artifactFacts: factsFor([v1Output])
    })

    const v2Output = makeOutputArtifact(taskId, 2)
    const decisions = secondVersionDecisions()
    const second = buildCompleteState(taskId, {
      analysisVersion: 2,
      artifacts: [v1Output, v2Output]
    })
    second.state.prompt = V2_PROMPT
    second.state.decisions = decisions
    // 报告是派生域：决策替换后按同源派生函数重建（保持夹具内部一致）。
    second.state.report = deriveFillReport(
      taskId,
      decisions,
      second.state.validationIssues,
      reportContextOf(second.state)
    )
    saveAggregate(db, second.state, second.files, {
      fileSetHash: 'fileset-v2',
      // v1 产物已登记（幂等跳过），只有 v2 新产物需要存储事实。
      artifactFacts: factsFor([v2Output])
    })
  }

  it('版本列表摘要：版本号降序、按版本计数产物数、提示词摘要按上限截断、未填写省略', () => {
    seedTwoVersions(TASK_ID)

    const summaries = listTaskVersionSummaries(db, TASK_ID)
    expect(summaries.map((row) => row.analysisVersion)).toEqual([2, 1])
    // 每版本各挂一个产物行（v1 产物挂 v1 版本行、v2 产物挂 v2 版本行）。
    expect(summaries.map((row) => row.artifactCount)).toEqual([1, 1])
    // v1 提示词短于上限：完整保留。
    expect(summaries[1].promptSnippet).toBe(V1_PROMPT)
    // v2 提示词超上限：截断到 40 字符并以省略号标注。
    expect(summaries[0].promptSnippet).toBe(`${V2_PROMPT.slice(0, VERSION_PROMPT_SNIPPET_LENGTH)}…`)
    // 创建时间为版本行事实（ISO 串）。
    expect(summaries[0].createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('未填写提示词的版本摘要省略 promptSnippet 键', () => {
    // buildCompleteState 的聚合不带 prompt（版本行 prompt 落 NULL）。
    const artifact = makeOutputArtifact(TASK_ID, 1)
    const only = buildCompleteState(TASK_ID, { analysisVersion: 1, artifacts: [artifact] })
    saveAggregate(db, only.state, only.files, {
      fileSetHash: 'fileset-v1',
      artifactFacts: factsFor([artifact])
    })

    const [summary] = listTaskVersionSummaries(db, TASK_ID)
    expect(summary.analysisVersion).toBe(1)
    expect('promptSnippet' in summary).toBe(false)
  })

  it('版本说明（004）：新建版本行携带 versionReason 落库进摘要；未携带与既有版本行省略键', () => {
    // v1 带 versionReason：随版本行落库，摘要读回原样。
    const v1Artifact = makeOutputArtifact(TASK_ID, 1)
    const first = buildCompleteState(TASK_ID, { analysisVersion: 1, artifacts: [v1Artifact] })
    saveAggregate(db, first.state, first.files, {
      fileSetHash: 'fileset-v1',
      versionReason: '创建任务草稿',
      artifactFacts: factsFor([v1Artifact])
    })
    // v2 不带 versionReason：版本行照常创建，reason 落 NULL、摘要省略键。
    const v2Artifact = makeOutputArtifact(TASK_ID, 2)
    const second = buildCompleteState(TASK_ID, {
      analysisVersion: 2,
      artifacts: [v1Artifact, v2Artifact]
    })
    saveAggregate(db, second.state, second.files, {
      fileSetHash: 'fileset-v2',
      artifactFacts: factsFor([v2Artifact])
    })

    const summaries = listTaskVersionSummaries(db, TASK_ID)
    expect(summaries.map((row) => row.analysisVersion)).toEqual([2, 1])
    expect(summaries[1].reason).toBe('创建任务草稿')
    expect('reason' in summaries[0]).toBe(false)
  })

  it('版本行已存在时 versionReason 不被使用（insert-if-absent：同版本重存不触碰身份事实）', () => {
    const artifact = makeOutputArtifact(TASK_ID, 1)
    const fixture = buildCompleteState(TASK_ID, { analysisVersion: 1, artifacts: [artifact] })
    saveAggregate(db, fixture.state, fixture.files, {
      fileSetHash: 'fileset-v1',
      versionReason: '创建任务草稿',
      artifactFacts: factsFor([artifact])
    })
    // 同版本二次保存（如准备/受理阶段的聚合刷新）：携带不同说明也不改写既有行。
    saveAggregate(db, fixture.state, fixture.files, {
      fileSetHash: 'fileset-v1',
      versionReason: '修改任务提示词',
      artifactFacts: factsFor([artifact])
    })

    const versions = listAnalysisVersions(db, TASK_ID)
    expect(versions).toHaveLength(1)
    expect(versions[0].reason).toBe('创建任务草稿')
  })

  it('按版本详情：v1/v2 决策与产物分离，prompt 快照随版本行冻结，报告按该版本重算', () => {
    seedTwoVersions(TASK_ID)

    const v1 = loadTaskVersionDetail(db, TASK_ID, 1)
    const v2 = loadTaskVersionDetail(db, TASK_ID, 2)

    // 决策分离：v1 四条（含 Conflict 电话），v2 三条（电话移除、姓名终值已改）。
    expect(v1.decisions).toHaveLength(4)
    expect(v2.decisions).toHaveLength(3)
    expect(v1.decisions.map((row) => row.fieldId)).toContain('field-phone')
    expect(v2.decisions.map((row) => row.fieldId)).not.toContain('field-phone')
    expect(v2.decisions.find((row) => row.fieldId === 'field-name')?.finalValue).toBe(
      '张明远（第二版）'
    )

    // 产物按版本行过滤：各版本只看到自己的输出产物。
    expect(v1.artifacts.map((row) => row.version)).toEqual([1])
    expect(v2.artifacts.map((row) => row.version)).toEqual([2])

    // 提示词快照：未填写省略键（v1/v2 均填写，取各自版本行值）。
    expect(v1.prompt).toBe(V1_PROMPT)
    expect(v2.prompt).toBe(V2_PROMPT)

    // 报告按该版本决策重算：recognized 4→3，v2 无 Conflict、姓名被人工修改。
    expect(v1.report).toMatchObject({
      taskId: TASK_ID,
      analysisVersion: 1,
      recognized: 4,
      conflicts: 1,
      suggested: 1,
      providerBinding: { ...FIXTURE_BINDING }
    })
    expect(v2.report).toMatchObject({
      analysisVersion: 2,
      recognized: 3,
      conflicts: 0,
      userModified: 1,
      inferred: 0
    })
    // 报告来源清单按 task_file 现状组装（既有语义：task_file 不版本化）。
    expect(v2.report.sourceFiles).toEqual([
      { sourceId: 'S-01', fileName: '个人信息.xlsx', contentHash: 'hash-S-01' },
      { sourceId: 'S-02', fileName: '个人简历.docx', contentHash: 'hash-S-02' }
    ])
  })

  it('校验问题版本口径：活动版本返回当前清单，历史版本如实为空', () => {
    seedTwoVersions(TASK_ID)
    // 双版本保存后 validation_issue 表持有 v2（活动版本）保存时的 2 条夹具问题。

    const v2 = loadTaskVersionDetail(db, TASK_ID, 2)
    const v1 = loadTaskVersionDetail(db, TASK_ID, 1)
    expect(v2.issues).toHaveLength(2)
    // 历史版本的校验问题不随版本行留存（任务级先删后插），如实为空、不伪造。
    expect(v1.issues).toEqual([])
    // 报告 risks 与 issues 数同源（v2=2、v1=0）。
    expect(v2.report.risks).toBe(2)
    expect(v1.report.risks).toBe(0)
  })

  it('生成任务版本详情：空决策集合重算报告（recognized=0、比率 100），markdown 产物按版本过滤', () => {
    const generateTaskId = 'task-version-generate'
    const sourceFiles = makeSourceFiles(generateTaskId)
    const markdownArtifact = {
      artifactId: `${generateTaskId}-markdown-1`,
      version: 1,
      fileName: '生成结果-v1.md',
      artifactType: 'markdown' as const,
      analysisVersionId: CURRENT_VERSION,
      createdAt: NOW
    }
    const state: FillTaskState = {
      taskId: generateTaskId,
      userId: 'user-agg',
      name: '生成个人小结',
      taskType: 'generate',
      status: 'completed',
      analysisVersion: 1,
      providerBinding: { ...FIXTURE_BINDING },
      sourceFiles,
      prompt: '请汇总材料生成个人小结。',
      progress: 100,
      steps: [],
      decisions: [],
      validationIssues: [],
      artifacts: [toArtifactDto(markdownArtifact)],
      createdAt: NOW,
      updatedAt: NOW
    }
    saveAggregate(
      db,
      state,
      sourceFiles.map((file) => ({
        file,
        pathRef: `tasks/${generateTaskId}/files/${file.id}${file.extension}`
      })),
      {
        fileSetHash: 'fileset-generate',
        artifactFacts: [
          {
            artifactId: markdownArtifact.artifactId,
            pathRef: `tasks/${generateTaskId}/artifacts/${markdownArtifact.artifactId}.md`,
            artifactType: 'markdown',
            contentHash: `hash-${markdownArtifact.artifactId}`
          }
        ]
      }
    )

    const detail = loadTaskVersionDetail(db, generateTaskId, 1)
    expect(detail.prompt).toBe('请汇总材料生成个人小结。')
    expect(detail.decisions).toEqual([])
    expect(detail.issues).toEqual([])
    // 契约要求 report 必填：空决策集合按既有语义重算（recognized=0、比率 100）。
    expect(detail.report).toMatchObject({
      analysisVersion: 1,
      recognized: 0,
      completionRate: 100,
      sourceCoverageRate: 100
    })
    expect(detail.artifacts.map((row) => row.artifactType)).toEqual(['markdown'])

    const summaries = listTaskVersionSummaries(db, generateTaskId)
    expect(summaries).toHaveLength(1)
    expect(summaries[0]).toMatchObject({ analysisVersion: 1, artifactCount: 1 })
  })

  it('版本查询零写路径：调用后版本行/产物行/决策行数不变，错误口径为 TASK_NOT_FOUND', () => {
    seedTwoVersions(TASK_ID)
    const before = {
      versions: countRows('analysis_version'),
      artifacts: countRows('task_artifact'),
      decisions: countRows('field_decision'),
      issues: countRows('validation_issue')
    }

    // 全部查询路径（含失败路径）走一遍。
    listTaskVersionSummaries(db, TASK_ID)
    loadTaskVersionDetail(db, TASK_ID, 1)
    loadTaskVersionDetail(db, TASK_ID, 2)

    let missingTask: unknown
    let missingVersion: unknown
    try {
      listTaskVersionSummaries(db, 'task-404')
    } catch (error) {
      missingTask = error
    }
    try {
      loadTaskVersionDetail(db, TASK_ID, 99)
    } catch (error) {
      missingVersion = error
    }
    try {
      loadTaskVersionDetail(db, 'task-404', 1)
    } catch {
      // 错误形态由下方断言统一覆盖
    }

    expectErrorCode(missingTask, 'TASK_NOT_FOUND')
    expectErrorCode(missingVersion, 'TASK_NOT_FOUND')

    expect(countRows('analysis_version')).toBe(before.versions)
    expect(countRows('task_artifact')).toBe(before.artifacts)
    expect(countRows('field_decision')).toBe(before.decisions)
    expect(countRows('validation_issue')).toBe(before.issues)
  })
})
