import type { Session } from '@shared/contracts/auth'
import type { LibraryEntry } from '@shared/contracts/library'
import type { ProviderDescriptor } from '@shared/contracts/provider'
import type { AppSettings } from '@shared/contracts/settings'
import type {
  AnalysisStep,
  ContextBudget,
  FieldDecision,
  FillTaskState,
  TaskFile
} from '@shared/contracts/task'
import { createEasyFillError } from '@shared/errors'

// 固定时间保证状态快照、测试与演示完全可重复。
export const MOCK_TIME = '2026-08-17T00:00:00.000Z'

export const mockSession: Session = {
  user: {
    id: 'user-mock-001',
    account: 'demo@easyfill.local',
    displayName: '演示用户'
  },
  authenticatedAt: MOCK_TIME,
  expiresAt: '2026-08-18T00:00:00.000Z'
}

// 任务文件 DTO 永远不含 localRef、绝对路径、文件内容或 Provider Secret。
export function createMockTargetFile(taskId: string): TaskFile {
  return {
    id: `${taskId}-target`,
    taskId,
    role: 'target_workbook',
    fileName: '奖学金申请.xlsx',
    extension: '.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    sizeBytes: 12_800,
    contentHash: 'mock-target-hash-v1',
    status: 'pending',
    adapterId: 'mock-xlsx',
    adapterVersion: '1.0.0',
    estimatedInputUnits: 2_400
  }
}

export function createMockSourceFiles(taskId: string): TaskFile[] {
  return [
    {
      id: `${taskId}-source-profile`,
      taskId,
      role: 'source',
      sourceId: 'source-profile',
      fileName: '个人信息.xlsx',
      extension: '.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sizeBytes: 8_640,
      contentHash: 'mock-source-profile-hash-v1',
      status: 'pending',
      adapterId: 'mock-xlsx',
      adapterVersion: '1.0.0',
      estimatedInputUnits: 3_600
    },
    {
      id: `${taskId}-source-resume`,
      taskId,
      role: 'source',
      sourceId: 'source-resume',
      fileName: '个人简历.docx',
      extension: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 84_120,
      contentHash: 'mock-source-resume-hash-v1',
      status: 'pending',
      adapterId: 'mock-docx',
      adapterVersion: '1.0.0',
      estimatedInputUnits: 5_000
    }
  ]
}

export function createMockBudget(
  status: ContextBudget['status'] = 'fits',
  estimatedInput = 11_000
): ContextBudget {
  const reservedOutput = 4_000
  const safetyMargin = 3_000
  return {
    providerId: 'mock',
    modelId: 'easyfill-direct-mock-v1',
    capabilityVersion: 'direct-context-v1',
    providerLimit: 32_000,
    estimatedInput,
    reservedOutput,
    safetyMargin,
    estimatedTotal: estimatedInput + reservedOutput + safetyMargin,
    status,
    checkedAt: MOCK_TIME,
    blockingReasons:
      status === 'fits'
        ? []
        : status === 'exceeded'
          ? ['完整文件集合预计超过 Mock Provider 上下文上限']
          : ['尚未取得可确认的完整文件容量']
  }
}

export function createMockAnalysisSteps(): AnalysisStep[] {
  return [
    { id: 'prepare-files', label: '准备任务文件', status: 'pending' },
    { id: 'check-capacity', label: '复核上下文容量', status: 'pending' },
    { id: 'submit-batch', label: '整批提交文件', status: 'pending' },
    { id: 'direct-analysis', label: '执行直接模型分析', status: 'pending' },
    { id: 'validate-output', label: '校验结构化输出', status: 'pending' },
    { id: 'human-review', label: '等待人工处理', status: 'pending' }
  ]
}

const profileSource = {
  sourceId: 'source-profile',
  fileName: '个人信息.xlsx',
  location: { sheet: '个人信息', range: 'B4:B8' },
  excerpt: '姓名：张明远；所在学院：计算机与信息工程学院；手机：13900000000'
}

const resumeSource = {
  sourceId: 'source-resume',
  fileName: '个人简历.docx',
  location: { section: '基本信息' },
  excerpt: '张明远，联系电话：13800000000；参与智能填表工具开发。'
}

// 候选与字段结果都只携带 SourceReference，覆盖 Confirmed、Conflict 与 Inferred 四类状态。
export const mockDirectDecisions: FieldDecision[] = [
  {
    fieldId: 'field-name',
    label: '申请人姓名',
    required: true,
    status: 'Confirmed',
    candidates: [{ value: '张明远', sources: [resumeSource], confidence: 0.98 }],
    proposedValue: '张明远',
    sources: [resumeSource],
    finalValue: '张明远',
    selectedCandidateIndex: 0,
    userModified: false,
    requiresReview: false
  },
  {
    fieldId: 'field-school',
    label: '所在学院',
    required: true,
    status: 'Confirmed',
    candidates: [
      {
        value: '计算机与信息工程学院',
        sources: [profileSource],
        confidence: 0.96
      }
    ],
    proposedValue: '计算机与信息工程学院',
    sources: [profileSource],
    finalValue: '计算机与信息工程学院',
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
      { value: '13800000000', sources: [resumeSource], confidence: 0.92 },
      { value: '13900000000', sources: [profileSource], confidence: 0.88 }
    ],
    alternatives: [
      { value: '13800000000', sources: [resumeSource] },
      { value: '13900000000', sources: [profileSource] }
    ],
    userModified: false,
    requiresReview: true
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
        value: '负责易填通智能填表项目的需求分析与前端实现。',
        sources: [resumeSource],
        confidence: 0.74
      }
    ],
    proposedValue: '负责易填通智能填表项目的需求分析与前端实现。',
    sources: [resumeSource],
    reason: '根据项目经历中的职责描述进行摘要',
    finalValue: '负责易填通智能填表项目的需求分析与前端实现。',
    selectedCandidateIndex: 0,
    userModified: false,
    requiresReview: true,
    inferenceReason: '根据项目经历中的职责描述进行摘要'
  }
]

export function createMockFormSchema(
  taskId: string,
  workbookName = '奖学金申请.xlsx'
): NonNullable<FillTaskState['formSchema']> {
  return {
    taskId,
    workbookName,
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
        id: 'field-school',
        label: '所在学院',
        sheet: '申请表',
        targetRange: 'C5',
        dataType: 'string',
        required: true,
        generative: false
      },
      {
        id: 'field-phone',
        label: '联系电话',
        sheet: '申请表',
        targetRange: 'F4',
        dataType: 'string',
        required: true,
        generative: false
      },
      {
        id: 'field-emergency-contact',
        label: '紧急联系人',
        sheet: '申请表',
        targetRange: 'F5',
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
    unrecognizedRegions: []
  }
}

function createBaseTask(taskId: string, name: string): FillTaskState {
  return {
    taskId,
    userId: mockSession.user.id,
    name,
    status: 'draft',
    analysisVersion: 1,
    providerBinding: {
      providerId: 'mock',
      modelId: 'easyfill-direct-mock-v1',
      adapterVersion: '1.0.0',
      capabilityVersion: 'direct-context-v1'
    },
    originalFileName: '尚未选择目标工作簿',
    progress: 0,
    steps: createMockAnalysisSteps(),
    decisions: [],
    validationIssues: [],
    createdAt: MOCK_TIME,
    updatedAt: MOCK_TIME
  }
}

function readyFiles(taskId: string): { targetFile: TaskFile; sourceFiles: TaskFile[] } {
  return {
    targetFile: { ...createMockTargetFile(taskId), status: 'ready' },
    sourceFiles: createMockSourceFiles(taskId).map((file) => ({ ...file, status: 'ready' }))
  }
}

function checkedCapacitySteps(): AnalysisStep[] {
  return createMockAnalysisSteps().map((step, index) => ({
    ...step,
    status: index <= 1 ? 'completed' : 'pending'
  }))
}

function createReviewTask(taskId: string, name: string): FillTaskState {
  const files = readyFiles(taskId)
  return {
    ...createBaseTask(taskId, name),
    ...files,
    status: 'awaiting_user_input',
    analysisVersion: 3,
    contextBudget: createMockBudget(),
    originalFileName: files.targetFile.fileName,
    progress: 82,
    steps: createMockAnalysisSteps().map((step) => ({
      ...step,
      status: step.id === 'human-review' ? 'running' : 'completed'
    })),
    formSchema: createMockFormSchema(taskId),
    decisions: structuredClone(mockDirectDecisions)
  }
}

const completedTask = createReviewTask('task-completed', '课程目标分析')
completedTask.status = 'completed'
completedTask.progress = 100
completedTask.steps = completedTask.steps.map((step) => ({ ...step, status: 'completed' }))
completedTask.outputFileName = '课程分析表_已填写.xlsx'
completedTask.outputFileRef = 'artifact://task-completed-artifact-1'
completedTask.reportRef = 'report://task-completed-v1'
completedTask.artifacts = [
  {
    artifactId: 'task-completed-artifact-1',
    version: 1,
    fileName: '课程分析表_已填写.xlsx',
    createdAt: MOCK_TIME
  }
]
completedTask.activities = [
  {
    activityId: 'task-completed-activity-1',
    action: 'result_generated',
    summary: '已生成结果文件 v1',
    createdAt: MOCK_TIME
  }
]
completedTask.report = {
  taskId: 'task-completed',
  recognized: mockDirectDecisions.length,
  confirmed: 2,
  userConfirmed: 2,
  inferred: 1,
  missing: 0,
  risks: 2,
  completionRate: 100,
  sourceCoverageRate: 80,
  fields: structuredClone(mockDirectDecisions).map((decision) => ({
    ...decision,
    requiresReview: false
  })),
  issues: []
}

const failedFiles = readyFiles('task-file-read-failed')
failedFiles.sourceFiles[1] = {
  ...failedFiles.sourceFiles[1],
  status: 'failed',
  error: createEasyFillError('TASK_FILE_READ_FAILED', '无法读取来源文件', true)
}

// 冻结场景 ID 同时供单元测试和 E2E 使用，不依赖随机数或真实文件。
export const mockTasks: FillTaskState[] = [
  createBaseTask('task-direct-happy', '2026 奖学金申请'),
  {
    ...createBaseTask('task-file-read-failed', '文件读取失败场景'),
    ...failedFiles,
    status: 'failed',
    analysisVersion: 3,
    originalFileName: failedFiles.targetFile.fileName,
    progress: 18,
    contextBudget: createMockBudget('unknown', 0),
    error: createEasyFillError('TASK_FILE_READ_FAILED', '至少一个来源文件读取失败', true)
  },
  {
    ...createBaseTask('task-context-exceeded', '上下文容量超限场景'),
    ...readyFiles('task-context-exceeded'),
    status: 'checking_context',
    analysisVersion: 3,
    originalFileName: '奖学金申请.xlsx',
    progress: 32,
    steps: checkedCapacitySteps(),
    contextBudget: createMockBudget('exceeded', 36_000)
  },
  {
    ...createBaseTask('task-provider-rejected', 'Provider 拒绝场景'),
    ...readyFiles('task-provider-rejected'),
    status: 'checking_context',
    analysisVersion: 3,
    originalFileName: '奖学金申请.xlsx',
    progress: 42,
    steps: checkedCapacitySteps(),
    contextBudget: createMockBudget()
  },
  {
    ...createBaseTask('task-auth-expired', 'Token 过期场景'),
    ...readyFiles('task-auth-expired'),
    status: 'checking_context',
    analysisVersion: 3,
    originalFileName: '奖学金申请.xlsx',
    progress: 42,
    steps: checkedCapacitySteps(),
    contextBudget: createMockBudget()
  },
  {
    ...createBaseTask('task-ai-timeout', 'AI 超时场景'),
    ...readyFiles('task-ai-timeout'),
    status: 'failed',
    analysisVersion: 3,
    originalFileName: '奖学金申请.xlsx',
    progress: 56,
    contextBudget: createMockBudget(),
    error: createEasyFillError('PROVIDER_TIMEOUT', 'AI 服务响应超时，请重试', true)
  },
  {
    ...createBaseTask('task-cancelled', '用户取消场景'),
    ...readyFiles('task-cancelled'),
    status: 'cancelled',
    analysisVersion: 3,
    originalFileName: '奖学金申请.xlsx',
    progress: 56,
    contextBudget: createMockBudget(),
    error: createEasyFillError('TASK_CANCELLED', '任务已由用户取消', true)
  },
  // 待审核与已完成各保留一个固定场景，供风险处理、审核与结果页面和测试直接复用。
  createReviewTask('task-review', '2026 奖学金申请（待审核）'),
  completedTask
]

export const mockSettings: AppSettings = {
  flaskBaseUrl: 'http://127.0.0.1:5000',
  localDataPath: '/mock/EasyFill',
  autoCheckUpdates: true
}

export const mockProvider: ProviderDescriptor = {
  providerId: 'mock',
  displayName: '易填通直接上下文 Mock Provider',
  adapterVersion: '1.0.0',
  capabilityVersion: 'direct-context-v1',
  modelId: 'easyfill-direct-mock-v1',
  capabilities: {
    structuredOutput: true,
    textInput: true,
    imageInput: true,
    nativeFileInput: true,
    supportedMimeTypes: [
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/pdf',
      'text/plain',
      'image/png',
      'image/jpeg'
    ],
    maxFilesPerRequest: 8,
    maxFileBytes: 10_485_760,
    maxContext: 32_000,
    maxOutput: 4_000,
    contextUnit: 'token',
    supportsCancellation: true,
    supportsTemporaryFileDelete: true,
    authModes: ['api_key']
  },
  health: 'healthy',
  authStatus: 'valid',
  checkedAt: MOCK_TIME
}

// ---------- 资料库夹具（阶段 1.5：仅元数据，无真实文件、无存储位置字段） ----------

// 供重复上传提示复用的固定内容 Hash：夹具条目 1 与 Mock 上传的第 1 个文件"内容相同"。
export const MOCK_LIBRARY_DUPLICATE_HASH = 'sha256-library-transcript-v1'

// 标签池固定 6 个，供列表页筛选下拉与夹具共享；用户仍可在编辑时自由输入新标签。
export const mockLibraryTags = ['个人信息', '成绩', '奖学金', '证件', '财务', '实习'] as const

// 固定四条初始条目：覆盖 PDF/DOCX/XLSX/PNG 四类与不同标签组合，ID 固定供单测与 E2E 复用。
export const mockLibraryEntries: LibraryEntry[] = [
  {
    entryId: 'library-entry-1',
    name: '本科成绩单',
    description: '大三学年中文成绩单扫描件',
    tags: ['成绩', '个人信息'],
    fileName: '本科成绩单.pdf',
    extension: '.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 348_160,
    contentHash: MOCK_LIBRARY_DUPLICATE_HASH,
    createdAt: MOCK_TIME,
    updatedAt: MOCK_TIME
  },
  {
    entryId: 'library-entry-2',
    name: '个人简历',
    description: '用于奖学金申请的最新版简历',
    tags: ['个人信息', '实习'],
    fileName: '个人简历.docx',
    extension: '.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    sizeBytes: 84_120,
    contentHash: 'sha256-library-resume-v1',
    createdAt: MOCK_TIME,
    updatedAt: MOCK_TIME
  },
  {
    entryId: 'library-entry-3',
    name: '家庭收入明细',
    tags: ['财务'],
    fileName: '家庭收入明细.xlsx',
    extension: '.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    sizeBytes: 23_040,
    contentHash: 'sha256-library-income-v1',
    createdAt: MOCK_TIME,
    updatedAt: MOCK_TIME
  },
  {
    entryId: 'library-entry-4',
    name: '学生证扫描件',
    tags: ['证件', '个人信息'],
    fileName: '学生证.png',
    extension: '.png',
    mimeType: 'image/png',
    sizeBytes: 1_204_736,
    contentHash: 'sha256-library-student-id-v1',
    createdAt: MOCK_TIME,
    updatedAt: MOCK_TIME
  }
]

// Mock 上传文件描述：只携带元数据，entryId/tags/时间戳由服务写入状态时补齐。
export interface MockLibraryUploadFile {
  name: string
  fileName: string
  extension: string
  mimeType: string
  sizeBytes: number
  contentHash: string
}

// Mock 上传固定携带三个文件（不弹对话框、不读磁盘，内容 Hash 为夹具字面值）：
// 1. 成绩单与夹具条目 1 内容相同，从第一次上传起就命中重复提示（夹具预置相同 Hash）；
// 2. 申请书 Hash 固定，首次为新条目、再次上传即判为重复（首次上传预置相同 Hash）；
// 3. 获奖证书 Hash 按上传批次递增，永远视为新内容，保证 added 与 duplicates 并存。
export function createMockLibraryUploadFiles(batch: number): MockLibraryUploadFile[] {
  return [
    {
      name: '本科成绩单',
      fileName: '本科成绩单.pdf',
      extension: '.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 348_160,
      contentHash: MOCK_LIBRARY_DUPLICATE_HASH
    },
    {
      name: '奖学金申请书',
      fileName: '奖学金申请书.docx',
      extension: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 65_536,
      contentHash: 'sha256-library-application-v1'
    },
    {
      name: `获奖证书 ${batch}`,
      fileName: `获奖证书-${batch}.png`,
      extension: '.png',
      mimeType: 'image/png',
      sizeBytes: 524_288,
      contentHash: `sha256-library-certificate-v${batch}`
    }
  ]
}
