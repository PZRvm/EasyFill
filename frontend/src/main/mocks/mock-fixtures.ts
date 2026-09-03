import type { Session } from '@shared/contracts/auth'
import type { ProviderDescriptor } from '@shared/contracts/provider'
import type { AppSettings } from '@shared/contracts/settings'
import type { TaskArtifact } from '@shared/contracts/task'

// 跨进程共享的 Mock 夹具（阶段 2 步骤 6 瘦身后）。
//
// 保留范围与消费方：
// - MOCK_TIME / mockSession：EasyFillService 的鉴权域仍是内存 Mock（真实化在阶段 4）；
// - mockSettings：settings 域内存态（真实化在步骤 9）；
// - mockProvider：Provider 描述与 task-file-store 的 MIME 白名单口径来源（注释互引）；
// - MOCK_GENERATION_PROMPT / mockMarkdownArtifact【阶段 4 追加】：生成任务的
//   演示提示词与 markdown 产物行夹具，供服务层（步骤 5）与结果页（步骤 8）
//   消费；产物正文本身由 analysis-mock-engine.buildGenerationMarkdown 确定性生成。
//
// 已退役：预置任务（mockTasks）、资料库条目（随 LibraryService 迁至
// services/library-service.ts）、目标/来源文件与分析决策夹具（随分析引擎迁至
// services/analysis-mock-engine.ts）。新装用户从空任务列表开始。

// 固定时间保证会话夹具、测试与演示完全可重复。
export const MOCK_TIME = '2026-08-17T00:00:00.000Z'

// 生成任务演示提示词【阶段 4 追加】：长度远小于 TASK_PROMPT_MAX_LENGTH（4000），
// 口径对齐 PRD §13（填写口径/评定标准/特殊要求）；仅作缺省演示值，
// 引擎指纹与产物生成不依赖本夹具的具体内容。
export const MOCK_GENERATION_PROMPT =
  '请根据来源材料生成一份项目申请摘要：整理申请人的基本信息、项目经历与联系方式，语言简洁准确，突出与申请项目的匹配度。'

export const mockSession: Session = {
  user: {
    id: 'user-mock-001',
    account: 'demo@easyfill.local',
    displayName: '演示用户'
  },
  authenticatedAt: MOCK_TIME,
  expiresAt: '2026-08-18T00:00:00.000Z'
}

export const mockSettings: AppSettings = {
  flaskBaseUrl: 'http://127.0.0.1:5000',
  // 阶段 5 步骤 9：连接模式默认 mock（真实连接经设置页显式切换 'real'）。
  backendConnection: 'mock',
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

// 生成任务 markdown 产物行夹具【阶段 4 追加】：artifact_type='markdown' 的演示
// 登记行（文件名以 .md 结尾，与引擎 generationArtifactFileName 命名口径一致）。
// 真实任务的产物行由服务层在生成完成后登记，本夹具仅供测试与页面演示消费。
export const mockMarkdownArtifact: TaskArtifact = {
  artifactId: 'artifact-mock-markdown-001',
  artifactType: 'markdown',
  version: 1,
  fileName: '生成结果-v1.md',
  createdAt: MOCK_TIME
}
