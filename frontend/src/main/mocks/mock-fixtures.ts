import type { Session } from '@shared/contracts/auth'
import type { ProviderDescriptor } from '@shared/contracts/provider'
import type { AppSettings } from '@shared/contracts/settings'

// 跨进程共享的 Mock 夹具（阶段 2 步骤 6 瘦身后）。
//
// 保留范围与消费方：
// - MOCK_TIME / mockSession：EasyFillService 的鉴权域仍是内存 Mock（真实化在阶段 4）；
// - mockSettings：settings 域内存态（真实化在步骤 9）；
// - mockProvider：Provider 描述与 task-file-store 的 MIME 白名单口径来源（注释互引）。
//
// 已退役：预置任务（mockTasks）、资料库条目（随 LibraryService 迁至
// services/library-service.ts）、目标/来源文件与分析决策夹具（随分析引擎迁至
// services/analysis-mock-engine.ts）。新装用户从空任务列表开始。

// 固定时间保证会话夹具、测试与演示完全可重复。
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
