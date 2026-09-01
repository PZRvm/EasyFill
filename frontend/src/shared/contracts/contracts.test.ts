import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { registerInputSchema } from './auth'
import {
  LIBRARY_DESCRIPTION_MAX_LENGTH,
  LIBRARY_KEYWORD_MAX_LENGTH,
  LIBRARY_NAME_MAX_LENGTH,
  LIBRARY_TAG_MAX_COUNT,
  LIBRARY_TAG_MAX_LENGTH,
  libraryEntrySchema,
  libraryQuerySchema,
  libraryTagSchema,
  libraryUpdateInputSchema
} from './library'
import { directProviderDescriptorSchema, providerDescriptorSchema } from './provider'
import { pageQuerySchema, pagedResultSchema } from './pagination'
import type { ReviewDecisionInput } from './task'
import {
  contextBudgetSchema,
  createTaskDraftInputSchema,
  directAnalysisInputSchema,
  fieldDecisionSchema,
  REVIEW_INPUT_MAX_LENGTH,
  reviewInputSchema,
  taskFileSchema,
  taskFilterSchema,
  taskStatusSchema,
  taskStatusesForFilter
} from './task'

// 契约测试验证 TypeScript 无法覆盖的运行时边界，非法输入不得进入 Main Service。
describe('Shared 运行时契约', () => {
  it('拒绝密码确认不一致和未同意协议的注册输入', () => {
    const result = registerInputSchema.safeParse({
      account: 'demo@easyfill.local',
      displayName: '演示用户',
      password: 'password123',
      confirmPassword: 'different123',
      acceptedTerms: false
    })
    expect(result.success).toBe(false)
  })

  it('任务草稿只接受受控名称，非法输入被拒绝', () => {
    expect(createTaskDraftInputSchema.safeParse({ name: '  ', extra: 'field' }).success).toBe(false)
    expect(createTaskDraftInputSchema.safeParse({ name: '直接上下文任务' }).success).toBe(true)
  })

  it('任务状态不再接受已退役的资料检索阶段', () => {
    expect(taskStatusSchema.safeParse('retrieving').success).toBe(false)
    expect(taskStatusSchema.safeParse('pending_analysis').success).toBe(false)
    expect(taskStatusSchema.safeParse('analyzing').success).toBe(true)
  })

  it('拒绝不完整审核动作', () => {
    expect(
      reviewInputSchema.safeParse({
        decisions: [{ fieldId: 'field-1', action: 'select_candidate' }]
      }).success
    ).toBe(false)
  })

  it('人工输入值超过 2000 字符被拒绝，恰好 2000 字符仍通过', () => {
    const manualDecision = {
      fieldId: 'field-1',
      action: 'manual_input',
      value: 'x'.repeat(REVIEW_INPUT_MAX_LENGTH)
    } as const
    expect(reviewInputSchema.safeParse({ decisions: [manualDecision] }).success).toBe(true)
    expect(
      reviewInputSchema.safeParse({
        decisions: [{ ...manualDecision, value: 'x'.repeat(REVIEW_INPUT_MAX_LENGTH + 1) }]
      }).success
    ).toBe(false)
  })

  it('审核决策数组 501 条被拒绝，恰好 500 条仍通过', () => {
    const buildDecisions = (count: number): ReviewDecisionInput[] =>
      Array.from({ length: count }, (_, index) => ({
        fieldId: `field-${index}`,
        action: 'keep_empty'
      }))
    expect(reviewInputSchema.safeParse({ decisions: buildDecisions(500) }).success).toBe(true)
    expect(reviewInputSchema.safeParse({ decisions: buildDecisions(501) }).success).toBe(false)
  })

  it('Provider Descriptor 严格拒绝 Secret 字段', () => {
    const result = providerDescriptorSchema.safeParse({
      providerId: 'mock',
      displayName: 'Mock',
      adapterVersion: '1.0.0',
      modelId: 'mock-v1',
      capabilities: {
        structuredOutput: true,
        textInput: true,
        imageInput: false,
        nativeFileInput: true,
        maxContext: 32_000,
        maxOutput: 4_000,
        contextUnit: 'token',
        supportsCancellation: true,
        supportsTemporaryFileDelete: true,
        authModes: ['api_key']
      },
      health: 'healthy',
      authStatus: 'valid',
      apiKey: '不得进入 Renderer'
    })
    expect(result.success).toBe(false)
  })

  it('直接上下文 Provider 能力必须声明版本、容量单位和文件能力', () => {
    expect(
      directProviderDescriptorSchema.safeParse({
        providerId: 'mock',
        displayName: 'Mock',
        adapterVersion: '1.0.0',
        capabilityVersion: '2026-09-01',
        modelId: 'mock-v2',
        capabilities: {
          structuredOutput: true,
          textInput: true,
          imageInput: true,
          nativeFileInput: true,
          supportedMimeTypes: ['application/pdf'],
          maxFilesPerRequest: 16,
          maxFileBytes: 20_000_000,
          maxContext: 128_000,
          maxOutput: 8_000,
          contextUnit: 'token',
          supportsCancellation: true,
          supportsTemporaryFileDelete: true,
          authModes: ['api_key']
        },
        health: 'healthy',
        authStatus: 'valid'
      }).success
    ).toBe(true)
  })

  it('TaskFile 拒绝路径泄漏、来源缺少 sourceId 和无错误的失败状态', () => {
    const sourceFile = {
      id: 'file-source-1',
      taskId: 'task-1',
      role: 'source',
      fileName: '虚构成绩单.pdf',
      extension: '.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1024,
      contentHash: 'sha256-source-1',
      status: 'ready'
    }
    expect(taskFileSchema.safeParse(sourceFile).success).toBe(false)
    expect(
      taskFileSchema.safeParse({ ...sourceFile, sourceId: 'source-1', localRef: '/private/file' })
        .success
    ).toBe(false)
    expect(
      taskFileSchema.safeParse({ ...sourceFile, sourceId: 'source-1', status: 'failed' }).success
    ).toBe(false)
  })

  it('Context Budget 拒绝总量错误和带阻断原因的 fits 状态', () => {
    const budget = {
      providerId: 'mock',
      modelId: 'mock-v2',
      capabilityVersion: '2026-09-01',
      providerLimit: 128_000,
      estimatedInput: 80_000,
      reservedOutput: 8_000,
      safetyMargin: 4_000,
      estimatedTotal: 92_000,
      status: 'fits',
      checkedAt: '2026-09-01T00:00:00.000Z',
      blockingReasons: []
    }
    expect(contextBudgetSchema.safeParse(budget).success).toBe(true)
    expect(contextBudgetSchema.safeParse({ ...budget, estimatedTotal: 91_999 }).success).toBe(false)
    expect(
      contextBudgetSchema.safeParse({ ...budget, blockingReasons: ['仍有文件读取失败'] }).success
    ).toBe(false)
  })

  it('Confirmed 字段必须包含来源，直接分析必须使用 fits 容量', () => {
    const decision = {
      fieldId: 'field-name',
      label: '姓名',
      required: true,
      status: 'Confirmed',
      candidates: [],
      userModified: false,
      requiresReview: false
    }
    expect(fieldDecisionSchema.safeParse(decision).success).toBe(false)

    const target = {
      taskFileId: 'target-1',
      fileName: '虚构申请表.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      contentTransport: 'full_workbook',
      contentRef: 'multipart-target',
      contentHash: 'sha256-target'
    }
    const source = {
      taskFileId: 'source-file-1',
      sourceId: 'source-1',
      fileName: '虚构成绩单.pdf',
      mimeType: 'application/pdf',
      contentTransport: 'native_file',
      contentRef: 'multipart-source-1',
      contentHash: 'sha256-source-1'
    }
    const input = {
      taskId: 'task-1',
      analysisVersion: 1,
      target,
      sources: [source],
      formSchema: {
        taskId: 'task-1',
        workbookName: '虚构申请表.xlsx',
        fields: [],
        unrecognizedRegions: []
      },
      contextBudget: {
        providerId: 'mock',
        modelId: 'mock-v2',
        capabilityVersion: '2026-09-01',
        providerLimit: 128_000,
        estimatedInput: 80_000,
        reservedOutput: 8_000,
        safetyMargin: 4_000,
        estimatedTotal: 92_000,
        status: 'exceeded',
        checkedAt: '2026-09-01T00:00:00.000Z',
        blockingReasons: ['容量超限']
      },
      outputSchemaVersion: '1.0.0'
    }
    expect(directAnalysisInputSchema.safeParse(input).success).toBe(false)
  })
})

describe('资料库契约（仅元数据）', () => {
  // 阶段 1.5：资料库条目边界与"无存储位置字段"的安全默认值。
  const validEntry = {
    entryId: 'library-entry-1',
    name: '本科成绩单',
    description: '大三学年成绩单扫描件',
    tags: ['个人信息', '成绩'],
    fileName: '成绩单.pdf',
    extension: '.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 348_160,
    contentHash: 'sha256-library-1',
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z'
  }

  it('合法条目通过，严格模式拒绝存储位置等未知字段', () => {
    expect(libraryEntrySchema.safeParse(validEntry).success).toBe(true)
    const leaked = libraryEntrySchema.safeParse({ ...validEntry, storageKey: 'library/a.pdf' })
    expect(leaked.success).toBe(false)
  })

  it('名称与描述长度边界：恰好上限通过，超限被拒', () => {
    expect(
      libraryEntrySchema.safeParse({
        ...validEntry,
        name: '名'.repeat(LIBRARY_NAME_MAX_LENGTH),
        description: '述'.repeat(LIBRARY_DESCRIPTION_MAX_LENGTH)
      }).success
    ).toBe(true)
    expect(
      libraryEntrySchema.safeParse({
        ...validEntry,
        name: '名'.repeat(LIBRARY_NAME_MAX_LENGTH + 1)
      }).success
    ).toBe(false)
    expect(
      libraryEntrySchema.safeParse({
        ...validEntry,
        description: '述'.repeat(LIBRARY_DESCRIPTION_MAX_LENGTH + 1)
      }).success
    ).toBe(false)
  })

  it('标签拒绝空白、控制字符、超长与超额数量', () => {
    expect(libraryTagSchema.safeParse('奖学金').success).toBe(true)
    expect(libraryTagSchema.safeParse('成绩 单').success).toBe(false)
    expect(libraryTagSchema.safeParse(' 标签').success).toBe(false)
    expect(libraryTagSchema.safeParse(`标${'\u0007'}签`).success).toBe(false)
    expect(libraryTagSchema.safeParse('长'.repeat(LIBRARY_TAG_MAX_LENGTH + 1)).success).toBe(false)
    const tooManyTags = Array.from({ length: LIBRARY_TAG_MAX_COUNT + 1 }, (_, i) => `标签${i}`)
    expect(libraryEntrySchema.safeParse({ ...validEntry, tags: tooManyTags }).success).toBe(false)
  })

  it('查询与更新输入的边界', () => {
    expect(libraryQuerySchema.safeParse({ tag: '奖学金' }).success).toBe(true)
    expect(
      libraryQuerySchema.safeParse({ keyword: '关'.repeat(LIBRARY_KEYWORD_MAX_LENGTH + 1) }).success
    ).toBe(false)
    expect(libraryUpdateInputSchema.safeParse({ entryId: 'e1', name: '新名称' }).success).toBe(true)
    expect(libraryUpdateInputSchema.safeParse({ entryId: '', name: 'x' }).success).toBe(false)
    expect(libraryUpdateInputSchema.safeParse({ entryId: 'e1', tags: ['带 空格'] }).success).toBe(
      false
    )
  })
})

// 分页契约（阶段 2 服务端分页）：页码与页大小边界、默认值与结果形状。
describe('列表分页契约', () => {
  it('页码必须为正整数，页大小只接受受控选项', () => {
    expect(pageQuerySchema.safeParse({ page: 1, pageSize: 5 }).success).toBe(true)
    expect(pageQuerySchema.safeParse({ page: 1, pageSize: 20 }).success).toBe(true)
    expect(pageQuerySchema.safeParse({ page: 0, pageSize: 5 }).success).toBe(false)
    expect(pageQuerySchema.safeParse({ page: -1 }).success).toBe(false)
    expect(pageQuerySchema.safeParse({ page: 1, pageSize: 4 }).success).toBe(false)
    expect(pageQuerySchema.safeParse({ page: 1, pageSize: 21 }).success).toBe(false)
    expect(pageQuerySchema.safeParse({ page: 1.5, pageSize: 5 }).success).toBe(false)
    expect(pageQuerySchema.safeParse({ page: 1, pageSize: 10, extra: true }).success).toBe(false)
  })

  it('省略参数时应用默认值（第 1 页、每页 20 条）', () => {
    const parsed = pageQuerySchema.parse({})
    expect(parsed).toEqual({ page: 1, pageSize: 20 })
  })

  it('分页结果的 total 与页大小受约束且拒绝未知字段', () => {
    const resultSchema = pagedResultSchema(z.string())
    expect(resultSchema.safeParse({ items: ['a'], total: 1, page: 1, pageSize: 5 }).success).toBe(
      true
    )
    expect(resultSchema.safeParse({ items: [], total: -1, page: 1, pageSize: 5 }).success).toBe(
      false
    )
    expect(resultSchema.safeParse({ items: [], total: 0, page: 0, pageSize: 5 }).success).toBe(
      false
    )
    expect(resultSchema.safeParse({ items: [], total: 0, page: 1, pageSize: 15 }).success).toBe(
      false
    )
    expect(
      resultSchema.safeParse({ items: [], total: 0, page: 1, pageSize: 5, keyword: 'x' }).success
    ).toBe(false)
  })

  it('任务筛选枚举与状态集合映射稳定', () => {
    expect(taskFilterSchema.safeParse('recoverable').success).toBe(true)
    expect(taskFilterSchema.safeParse('unknown').success).toBe(false)
    expect(taskStatusesForFilter('all')).toBeNull()
    expect(taskStatusesForFilter('active')).toEqual([
      'preparing_files',
      'checking_context',
      'analyzing',
      'filling',
      'validating'
    ])
    expect(taskStatusesForFilter('pending')).toEqual([
      'draft',
      'awaiting_user_input',
      'awaiting_confirmation'
    ])
    expect(taskStatusesForFilter('recoverable')).toEqual(['failed', 'cancelled'])
    expect(taskStatusesForFilter('completed')).toEqual(['completed'])
  })
})
