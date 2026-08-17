import type { Session } from '@shared/contracts/auth'
import type { FileDetail, LocalFile } from '@shared/contracts/library'
import type { ProviderDescriptor } from '@shared/contracts/provider'
import type { AppSettings } from '@shared/contracts/settings'
import type { FillTaskState } from '@shared/contracts/task'
import { createEasyFillError } from '@shared/errors'

// Mock 时间固定，保证测试、截图和演示结果可重复，不依赖系统当前时间。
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

export const mockFiles: LocalFile[] = [
  {
    id: 'file-excel',
    name: '个人成绩单.xlsx',
    fileType: 'excel',
    sizeBytes: 6_805,
    parseStatus: 'parsed',
    parseProgress: 100,
    factCount: 6,
    groupName: '学业成绩',
    hash: 'eec91d9a37c11c2347001cbd524cfb176edc48168e9f1fc24dae71e60f6bea50',
    parseVersion: 'mock-excel-v1',
    updatedAt: MOCK_TIME
  },
  {
    id: 'file-word',
    name: '个人简历.docx',
    fileType: 'word',
    sizeBytes: 84_120,
    parseStatus: 'parsed',
    parseProgress: 100,
    factCount: 12,
    hash: 'mock-hash-word',
    parseVersion: 'mock-word-v1',
    updatedAt: MOCK_TIME
  },
  {
    id: 'file-pdf',
    name: '获奖证明.pdf',
    fileType: 'pdf',
    sizeBytes: 420_800,
    parseStatus: 'parsing',
    parseProgress: 62,
    factCount: 0,
    groupName: '奖学金',
    hash: 'mock-hash-pdf',
    parseVersion: 'mock-pdf-v1',
    updatedAt: MOCK_TIME
  },
  {
    id: 'file-text',
    name: '项目经历.txt',
    fileType: 'text',
    sizeBytes: 3_280,
    parseStatus: 'parsed',
    parseProgress: 100,
    factCount: 7,
    hash: 'mock-hash-text',
    parseVersion: 'mock-text-v1',
    updatedAt: MOCK_TIME
  },
  {
    id: 'file-image',
    name: '证件照.png',
    fileType: 'image',
    sizeBytes: 236_500,
    parseStatus: 'empty',
    parseProgress: 100,
    factCount: 0,
    hash: 'mock-hash-image',
    parseVersion: 'mock-ocr-v1',
    updatedAt: MOCK_TIME
  }
]

export const mockFileDetails: Record<string, FileDetail> = {
  'file-excel': {
    ...mockFiles[0],
    units: [
      {
        id: 'unit-transcript-summary',
        fileId: 'file-excel',
        unitType: 'table',
        title: '2025—2026 学年成绩汇总',
        content: '共修读 19 门课程，总学分 41，综合平均绩点 3.88。',
        source: { sheet: '个人成绩单', range: 'A3:E6' },
        metadata: {
          parserVersion: 'mock-excel-v1',
          mockResource: 'resources/mock-documents/个人成绩单.xlsx'
        }
      },
      {
        id: 'unit-transcript-spring',
        fileId: 'file-excel',
        unitType: 'table_row',
        title: '2025—2026 学年春季汇总',
        content: '10 门课程，19.5 学分，平均绩点 3.86。',
        source: { sheet: '个人成绩单', range: 'A4:E4' },
        metadata: { parserVersion: 'mock-excel-v1' }
      },
      {
        id: 'unit-transcript-autumn',
        fileId: 'file-excel',
        unitType: 'table_row',
        title: '2025—2026 学年秋季汇总',
        content: '9 门课程，21.5 学分，平均绩点 3.90。',
        source: { sheet: '个人成绩单', range: 'A5:E5' },
        metadata: { parserVersion: 'mock-excel-v1' }
      },
      {
        id: 'unit-transcript-courses',
        fileId: 'file-excel',
        unitType: 'table',
        title: '19 门课程成绩明细',
        content:
          '包含设计模式、网络系统安装与维护、编译原理、软件项目管理、操作系统、机器学习、计算机网络等课程。',
        source: { sheet: '个人成绩单', range: 'A11:J30' },
        metadata: { parserVersion: 'mock-excel-v1', rowCount: 19 }
      }
    ],
    facts: [
      {
        id: 'fact-gpa',
        factType: 'overall_gpa',
        value: '3.88',
        normalizedValue: '3.88',
        status: 'Extracted',
        sourceUnitId: 'unit-transcript-summary',
        sourceKind: 'document_unit',
        confirmedByUser: false,
        updatedAt: MOCK_TIME
      },
      {
        id: 'fact-total-credits',
        factType: 'total_credits',
        value: '41',
        normalizedValue: '41',
        status: 'Extracted',
        sourceUnitId: 'unit-transcript-summary',
        sourceKind: 'document_unit',
        confirmedByUser: false,
        updatedAt: MOCK_TIME
      },
      {
        id: 'fact-course-count',
        factType: 'course_count',
        value: '19',
        normalizedValue: '19',
        status: 'Extracted',
        sourceUnitId: 'unit-transcript-summary',
        sourceKind: 'document_unit',
        confirmedByUser: false,
        updatedAt: MOCK_TIME
      },
      {
        id: 'fact-spring-gpa',
        factType: 'semester_gpa_spring',
        value: '3.86',
        normalizedValue: '3.86',
        status: 'Extracted',
        sourceUnitId: 'unit-transcript-spring',
        sourceKind: 'document_unit',
        confirmedByUser: false,
        updatedAt: MOCK_TIME
      },
      {
        id: 'fact-autumn-gpa',
        factType: 'semester_gpa_autumn',
        value: '3.90',
        normalizedValue: '3.90',
        status: 'Extracted',
        sourceUnitId: 'unit-transcript-autumn',
        sourceKind: 'document_unit',
        confirmedByUser: false,
        updatedAt: MOCK_TIME
      },
      {
        id: 'fact-highest-course',
        factType: 'highest_course_score',
        value: '软件项目管理：97 分，绩点 4.7',
        status: 'Extracted',
        sourceUnitId: 'unit-transcript-courses',
        sourceKind: 'document_unit',
        confirmedByUser: false,
        updatedAt: MOCK_TIME
      }
    ],
    indexStatus: 'ready'
  }
}

// 字段夹具覆盖自动确认、已有值覆盖和三类风险，供任务全流程稳定演示。
const reviewDecisions: FillTaskState['decisions'] = [
  {
    fieldId: 'field-name',
    label: '申请人姓名',
    required: true,
    status: 'Confirmed',
    candidates: [
      {
        value: '张明远',
        confidence: 0.98,
        evidence: [
          {
            kind: 'fact',
            refId: 'fact-name-resume',
            fileId: 'file-word',
            fileName: '个人简历.docx',
            location: '基本信息',
            excerpt: '姓名：张明远'
          }
        ]
      }
    ],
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
        confidence: 0.96,
        evidence: [
          {
            kind: 'document_unit',
            refId: 'unit-school-profile',
            fileId: 'file-excel',
            fileName: '个人信息.xlsx',
            location: '个人信息!B5',
            excerpt: '所在学院：计算机与信息工程学院'
          }
        ]
      }
    ],
    finalValue: '计算机与信息工程学院',
    selectedCandidateIndex: 0,
    userModified: false,
    requiresReview: false
  },
  {
    fieldId: 'field-gpa',
    label: '平均绩点',
    required: false,
    status: 'Confirmed',
    candidates: [
      {
        value: '3.88',
        confidence: 0.99,
        evidence: [
          {
            kind: 'fact',
            refId: 'fact-gpa',
            fileId: 'file-excel',
            fileName: '个人成绩单.xlsx',
            location: '个人成绩单!E6',
            excerpt: '学校汇总：19 门课程，41 学分，综合平均绩点 3.88'
          }
        ]
      }
    ],
    finalValue: '3.88',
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
        confidence: 0.92,
        evidence: [
          {
            kind: 'fact',
            refId: 'fact-phone-resume',
            fileId: 'file-word',
            fileName: '个人简历.docx',
            location: '基本信息',
            excerpt: '联系电话：13800000000'
          }
        ]
      },
      {
        value: '13900000000',
        confidence: 0.88,
        evidence: [
          {
            kind: 'fact',
            refId: 'fact-phone-profile',
            fileId: 'file-excel',
            fileName: '个人信息.xlsx',
            location: 'B8',
            excerpt: '手机：13900000000'
          }
        ]
      }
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
        confidence: 0.74,
        evidence: [
          {
            kind: 'document_unit',
            refId: 'unit-project',
            fileId: 'file-text',
            fileName: '项目经历.txt',
            location: '第 2 段',
            excerpt: '参与智能填表工具开发，负责需求与客户端界面。'
          }
        ]
      }
    ],
    finalValue: '负责易填通智能填表项目的需求分析与前端实现。',
    selectedCandidateIndex: 0,
    userModified: false,
    requiresReview: true,
    inferenceReason: '根据项目经历中的职责描述进行摘要'
  }
]

// Form Schema 只包含 Renderer 展示所需的安全字段，不携带真实文件路径或解析器对象。
const reviewFormSchema: NonNullable<FillTaskState['formSchema']> = {
  taskId: 'task-review',
  workbookName: '奖学金申请.xlsx',
  fields: [
    {
      id: 'field-name',
      label: '申请人姓名',
      sheet: '申请表',
      targetRange: 'C4',
      dataType: 'string',
      required: true,
      existingValue: '待填写',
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
      id: 'field-gpa',
      label: '平均绩点',
      sheet: '申请表',
      targetRange: 'C8',
      dataType: 'number',
      required: false,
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

export const mockTasks: FillTaskState[] = [
  {
    taskId: 'task-review',
    userId: mockSession.user.id,
    name: '2026 奖学金申请',
    status: 'awaiting_user_input',
    providerBinding: {
      providerId: 'mock',
      modelId: 'easyfill-mock-v1',
      adapterVersion: '1.0.0'
    },
    originalFileName: '奖学金申请.xlsx',
    progress: 68,
    steps: [
      { id: 'structure', label: '重建 Excel 结构', status: 'completed' },
      { id: 'fields', label: '识别表单字段', status: 'completed' },
      { id: 'facts', label: '查询结构化 Fact', status: 'completed' },
      { id: 'search', label: '执行全文与向量检索', status: 'completed' },
      { id: 'evidence', label: '匹配字段证据', status: 'completed' },
      { id: 'evaluate', label: '判断冲突与缺失', status: 'completed' },
      { id: 'review', label: '等待人工处理', status: 'running' }
    ],
    formSchema: reviewFormSchema,
    decisions: reviewDecisions,
    validationIssues: [],
    createdAt: MOCK_TIME,
    updatedAt: MOCK_TIME
  },
  {
    taskId: 'task-completed',
    userId: mockSession.user.id,
    name: '课程目标分析',
    status: 'completed',
    providerBinding: {
      providerId: 'mock',
      modelId: 'easyfill-mock-v1',
      adapterVersion: '1.0.0'
    },
    originalFileName: '课程分析表.xlsx',
    outputFileName: '课程分析表_已填写.xlsx',
    artifacts: [
      {
        artifactId: 'task-completed-artifact-1',
        version: 1,
        fileName: '课程分析表_已填写.xlsx',
        createdAt: MOCK_TIME
      }
    ],
    activities: [
      {
        activityId: 'task-completed-activity-1',
        action: 'result_generated',
        summary: '已生成结果文件 v1',
        createdAt: MOCK_TIME
      }
    ],
    progress: 100,
    steps: [{ id: 'complete', label: '任务已完成', status: 'completed' }],
    formSchema: {
      ...reviewFormSchema,
      taskId: 'task-completed',
      workbookName: '课程分析表.xlsx'
    },
    decisions: reviewDecisions.map((decision) => ({ ...decision, requiresReview: false })),
    validationIssues: [],
    report: {
      taskId: 'task-completed',
      recognized: 42,
      confirmed: 32,
      userConfirmed: 6,
      inferred: 3,
      missing: 1,
      risks: 1,
      completionRate: 97.6,
      evidenceCoverageRate: 90.5,
      fields: reviewDecisions.map((decision) => ({ ...decision, requiresReview: false })),
      issues: []
    },
    createdAt: MOCK_TIME,
    updatedAt: MOCK_TIME
  },
  {
    taskId: 'task-failed',
    userId: mockSession.user.id,
    name: '项目申报信息',
    status: 'failed',
    providerBinding: {
      providerId: 'mock',
      modelId: 'easyfill-mock-v1',
      adapterVersion: '1.0.0'
    },
    originalFileName: '项目申报表.xlsx',
    progress: 48,
    steps: [{ id: 'retrieve', label: '匹配字段证据', status: 'failed' }],
    decisions: [],
    validationIssues: [],
    error: createEasyFillError('PROVIDER_TIMEOUT', 'AI 服务响应超时，请重试当前阶段', true),
    createdAt: MOCK_TIME,
    updatedAt: MOCK_TIME
  }
]

export const mockSettings: AppSettings = {
  flaskBaseUrl: 'http://127.0.0.1:5000',
  localDataPath: '/mock/EasyFill',
  autoCheckUpdates: true
}

export const mockProvider: ProviderDescriptor = {
  providerId: 'mock',
  displayName: '易填通 Mock Provider',
  adapterVersion: '1.0.0',
  modelId: 'easyfill-mock-v1',
  capabilities: {
    structuredOutput: true,
    textInput: true,
    imageInput: false,
    fileInput: false,
    streaming: false,
    maxContextTokens: 32_000,
    authModes: ['api_key']
  },
  health: 'healthy',
  authStatus: 'valid',
  checkedAt: MOCK_TIME
}
