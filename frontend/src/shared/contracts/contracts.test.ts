import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { registerInputSchema } from './auth'
import {
  fieldDraftStreamPushSchema,
  fieldDraftTriggerAckSchema,
  fieldDraftWatchSnapshotSchema,
  generateFieldDraftInputSchema
} from './task'
import {
  fieldDraftAcceptedDataSchema,
  fieldDraftStreamEventSchema,
  generationAcceptedDataSchema,
  generationStreamEventSchema,
  generationWatchSnapshotSchema
} from './generation-stream'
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
import {
  directProviderDescriptorSchema,
  providerCapabilitiesSchema,
  providerDescriptorSchema
} from './provider'
import { pageQuerySchema, pagedResultSchema } from './pagination'
import { appSettingsSchema, appSettingsUpdateInputSchema } from './settings'
import { startupCheckResultSchema } from './startup'
import { systemDiagnosticsSchema } from './system'
import type { ReviewDecisionInput } from './task'
import {
  createTaskDraftInputSchema,
  directAnalysisInputSchema,
  fieldDecisionSchema,
  fillReportSchema,
  cleanupSummarySchema,
  providerTemporaryFileSummarySchema,
  outputPreviewSchema,
  taskVersionSummarySchema,
  taskVersionDetailSchema,
  taskVersionInputSchema,
  REVIEW_INPUT_MAX_LENGTH,
  reviewInputSchema,
  addSourceFilesFromLibraryInputSchema,
  LIBRARY_SOURCE_MAX_ENTRIES,
  TASK_PROMPT_MAX_LENGTH,
  fillTaskStateSchema,
  libraryOriginSchema,
  taskArtifactContentSchema,
  updateTaskNameInputSchema,
  taskArtifactSchema,
  taskFileSchema,
  taskFilterSchema,
  taskStatusSchema,
  taskStatusesForFilter,
  taskTypeSchema,
  updateTaskPromptInputSchema
} from './task'
import { reportSummarySchema } from './report'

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
    expect(
      createTaskDraftInputSchema.safeParse({ name: '  ', taskType: 'form_fill', extra: 'field' })
        .success
    ).toBe(false)
    expect(
      createTaskDraftInputSchema.safeParse({
        name: '直接上下文任务',
        taskType: 'form_fill'
      }).success
    ).toBe(true)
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

  it('Confirmed 字段必须包含来源（容量门禁已移除，直接分析无容量前置）', () => {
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
      outputSchemaVersion: '1.0.0'
    }
    // 合法形态直接通过（容量前置已移除）；目标表携带 sourceId 仍被拒绝。
    expect(directAnalysisInputSchema.safeParse(input).success).toBe(true)
    expect(
      directAnalysisInputSchema.safeParse({
        ...input,
        target: { ...input.target, sourceId: 'source-1' }
      }).success
    ).toBe(false)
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

// 阶段 2 步骤 9 契约双轨清零：startup 新 ID 枚举、system 存储统计、provider 退役字段
// 与 settings 拆分的正负边界。
describe('阶段 2 契约切换（startup / system / provider / settings）', () => {
  /** 构造第二项服务 ID 可替换的启动检查结果（其余三项固定为新枚举）。 */
  function buildStartupResult(secondServiceId: string): object {
    return {
      services: [
        { id: 'app-data', label: '应用数据目录', status: 'ready', message: '写入探针通过' },
        { id: secondServiceId, label: '任务存储', status: 'ready', message: '数据库已就绪' },
        { id: 'client-capability', label: '客户端能力', status: 'ready', message: '能力可用' },
        { id: 'remote-provider', label: 'Flask / AI 服务', status: 'ready', message: '连接正常' }
      ],
      canContinue: true,
      checkedAt: '2026-09-02T00:00:00.000Z'
    }
  }

  it('startup 服务 ID 只接受新枚举，旧 ID（local-service / search-index）被拒', () => {
    expect(startupCheckResultSchema.safeParse(buildStartupResult('task-storage')).success).toBe(
      true
    )
    expect(startupCheckResultSchema.safeParse(buildStartupResult('local-service')).success).toBe(
      false
    )
    expect(startupCheckResultSchema.safeParse(buildStartupResult('search-index')).success).toBe(
      false
    )
  })

  it('system 诊断只接受存储统计字段，旧 indexStatus / indexedFileCount 与负数被拒', () => {
    const diagnostics = {
      databaseSizeBytes: 8_912_896,
      taskCount: 2,
      libraryEntryCount: 3,
      storageBytes: 12_646_400,
      schemaVersion: 'sqlite-v1',
      checkedAt: '2026-09-02T00:00:00.000Z'
    }
    expect(systemDiagnosticsSchema.safeParse(diagnostics).success).toBe(true)
    expect(systemDiagnosticsSchema.safeParse({ ...diagnostics, taskCount: -1 }).success).toBe(false)
    expect(
      systemDiagnosticsSchema.safeParse({ ...diagnostics, libraryEntryCount: -1 }).success
    ).toBe(false)
    expect(systemDiagnosticsSchema.safeParse({ ...diagnostics, storageBytes: 1.5 }).success).toBe(
      false
    )
    expect(
      systemDiagnosticsSchema.safeParse({ ...diagnostics, indexStatus: 'ready' }).success
    ).toBe(false)
    expect(systemDiagnosticsSchema.safeParse({ ...diagnostics, indexedFileCount: 3 }).success).toBe(
      false
    )
  })

  it('Provider 能力严格拒绝已退役的 maxContextTokens 字段', () => {
    const capabilities = {
      structuredOutput: true,
      textInput: true,
      imageInput: true,
      authModes: ['api_key']
    }
    expect(providerCapabilitiesSchema.safeParse(capabilities).success).toBe(true)
    expect(
      providerCapabilitiesSchema.safeParse({ ...capabilities, maxContextTokens: 32_000 }).success
    ).toBe(false)
  })

  it('设置输出必含 localDataPath，更新输入拒绝 localDataPath 与非 HTTP 协议', () => {
    const output = {
      flaskBaseUrl: 'http://127.0.0.1:5000',
      localDataPath: '/Users/demo/Library/Application Support/易填通',
      autoCheckUpdates: true
    }
    expect(appSettingsSchema.safeParse(output).success).toBe(true)
    expect(appSettingsSchema.safeParse({ ...output, localDataPath: '' }).success).toBe(false)
    expect(appSettingsSchema.safeParse({ ...output, localDataPath: undefined }).success).toBe(false)

    const updateInput = {
      flaskBaseUrl: 'http://127.0.0.1:5000',
      autoCheckUpdates: true
    }
    expect(appSettingsUpdateInputSchema.safeParse(updateInput).success).toBe(true)
    expect(
      appSettingsUpdateInputSchema.safeParse({
        ...updateInput,
        localDataPath: '/private/other-path'
      }).success
    ).toBe(false)
    expect(
      appSettingsUpdateInputSchema.safeParse({
        ...updateInput,
        flaskBaseUrl: 'ftp://127.0.0.1:5000'
      }).success
    ).toBe(false)
    // 长度上限（B2 审查修复）：恰好 2048 通过，超出即拒绝，超大串不进 IPC。
    expect(
      appSettingsUpdateInputSchema.safeParse({
        ...updateInput,
        flaskBaseUrl: `http://127.0.0.1:5000/${'a'.repeat(2048 - 'http://127.0.0.1:5000/'.length)}`
      }).success
    ).toBe(true)
    expect(
      appSettingsUpdateInputSchema.safeParse({
        ...updateInput,
        flaskBaseUrl: `http://127.0.0.1:5000/${'a'.repeat(2049 - 'http://127.0.0.1:5000/'.length)}`
      }).success
    ).toBe(false)
  })

  it('设置严格拒绝退役模式字段，更新只接受 URL 和自动更新开关', () => {
    const output = {
      flaskBaseUrl: 'http://127.0.0.1:5000',
      localDataPath: '/Users/demo/Library/Application Support/易填通',
      autoCheckUpdates: true
    }
    expect(appSettingsSchema.safeParse(output).success).toBe(true)
    const input = { flaskBaseUrl: output.flaskBaseUrl, autoCheckUpdates: false }
    expect(appSettingsUpdateInputSchema.safeParse(input).success).toBe(true)
    for (const backendConnection of ['mock', 'real', 'prod']) {
      expect(appSettingsSchema.safeParse({ ...output, backendConnection }).success).toBe(false)
      expect(appSettingsUpdateInputSchema.safeParse({ ...input, backendConnection }).success).toBe(
        false
      )
    }
  })
})

// 资料库来源选择输入【3.2 追加】：entryIds 数量边界与严格模式。
describe('资料库来源材料输入契约', () => {
  it('entryIds 至少 1 个、最多 20 个，逐项非空', () => {
    expect(
      addSourceFilesFromLibraryInputSchema.safeParse({ taskId: 't1', entryIds: ['e1'] }).success
    ).toBe(true)
    expect(
      addSourceFilesFromLibraryInputSchema.safeParse({ taskId: 't1', entryIds: [] }).success
    ).toBe(false)
    expect(
      addSourceFilesFromLibraryInputSchema.safeParse({ taskId: 't1', entryIds: [''] }).success
    ).toBe(false)
    const tooMany = {
      taskId: 't1',
      entryIds: Array.from({ length: LIBRARY_SOURCE_MAX_ENTRIES + 1 }, (_, i) => `e${i}`)
    }
    expect(addSourceFilesFromLibraryInputSchema.safeParse(tooMany).success).toBe(false)
    const exactMax = {
      taskId: 't1',
      entryIds: Array.from({ length: LIBRARY_SOURCE_MAX_ENTRIES }, (_, i) => `e${i}`)
    }
    expect(addSourceFilesFromLibraryInputSchema.safeParse(exactMax).success).toBe(true)
  })

  it('严格模式拒绝未知字段与空 taskId', () => {
    expect(
      addSourceFilesFromLibraryInputSchema.safeParse({
        taskId: 't1',
        entryIds: ['e1'],
        storageKeys: ['2026/09/x.pdf']
      }).success
    ).toBe(false)
    expect(
      addSourceFilesFromLibraryInputSchema.safeParse({ taskId: '', entryIds: ['e1'] }).success
    ).toBe(false)
  })
})

// ===== 阶段 4：任务类型 / 任务提示词 / markdown 产物 / 回链契约 =====

describe('阶段 4 任务类型与提示词契约', () => {
  it('任务类型是 form_fill/generate 闭集，非法值拒绝', () => {
    expect(taskTypeSchema.safeParse('form_fill').success).toBe(true)
    expect(taskTypeSchema.safeParse('generate').success).toBe(true)
    expect(taskTypeSchema.safeParse('FORM_FILL').success).toBe(false)
    expect(taskTypeSchema.safeParse('unknown').success).toBe(false)
  })

  it('创建时提示词完全可选（两种任务一致），空白提示词仍被拒绝【用户实测反馈】', () => {
    // 先选文件、后补提示词是合法顺序：生成任务建草稿不再强制携带提示词，
    // 必填门禁收口在准备文件/开始生成侧（prepareTaskFiles 服务层校验）。
    expect(
      createTaskDraftInputSchema.safeParse({ name: '生成任务', taskType: 'generate' }).success
    ).toBe(true)
    // 空白字符串（trim 后为空）依旧非法：要携带就必须是非空文本。
    expect(
      createTaskDraftInputSchema.safeParse({
        name: '生成任务',
        taskType: 'generate',
        prompt: '   '
      }).success
    ).toBe(false)
    expect(
      createTaskDraftInputSchema.safeParse({
        name: '生成任务',
        taskType: 'generate',
        prompt: '总结这些材料的共同点'
      }).success
    ).toBe(true)
    expect(
      createTaskDraftInputSchema.safeParse({ name: '填表任务', taskType: 'form_fill' }).success
    ).toBe(true)
  })

  it('改名入参：trim 后 1-80 位才接受，多余键拒绝', () => {
    expect(updateTaskNameInputSchema.safeParse({ taskId: 'task-1', name: '新名称' }).success).toBe(
      true
    )
    expect(updateTaskNameInputSchema.safeParse({ taskId: 'task-1', name: '  ' }).success).toBe(
      false
    )
    expect(
      updateTaskNameInputSchema.safeParse({ taskId: 'task-1', name: 'x'.repeat(81) }).success
    ).toBe(false)
    expect(
      updateTaskNameInputSchema.safeParse({ taskId: 'task-1', name: '新名称', extra: 1 }).success
    ).toBe(false)
  })

  it('提示词超长在创建与修改两个入口都被拒绝', () => {
    const tooLong = '长'.repeat(TASK_PROMPT_MAX_LENGTH + 1)
    expect(
      createTaskDraftInputSchema.safeParse({
        name: '生成任务',
        taskType: 'generate',
        prompt: tooLong
      }).success
    ).toBe(false)
    expect(updateTaskPromptInputSchema.safeParse({ taskId: 't1', prompt: tooLong }).success).toBe(
      false
    )
    expect(
      updateTaskPromptInputSchema.safeParse({ taskId: 't1', prompt: '新的填写口径' }).success
    ).toBe(true)
    // prompt 缺省表示清空提示词（是否允许清空由服务层按任务类型裁决）
    expect(updateTaskPromptInputSchema.safeParse({ taskId: 't1' }).success).toBe(true)
  })

  it('任务状态契约：taskType 必填、originalFileName 放宽为可选、prompt 有上限', () => {
    const base = {
      taskId: 't1',
      userId: 'user-1',
      name: '任务',
      status: 'draft',
      analysisVersion: 1,
      providerBinding: {
        providerId: 'mock',
        modelId: 'mock-model',
        adapterVersion: '1',
        capabilityVersion: '1'
      },
      progress: 0,
      steps: [{ id: 's1', label: '读取文件', status: 'pending' as const }],
      decisions: [],
      validationIssues: [],
      createdAt: '2026-09-03T00:00:00.000+08:00',
      updatedAt: '2026-09-03T00:00:00.000+08:00'
    }
    // 缺 taskType 拒绝
    expect(fillTaskStateSchema.safeParse(base).success).toBe(false)
    // 生成任务：无 originalFileName 合法（无目标表），prompt 必须满足上限约束
    expect(fillTaskStateSchema.safeParse({ ...base, taskType: 'generate' }).success).toBe(true)
    expect(
      fillTaskStateSchema.safeParse({
        ...base,
        taskType: 'generate',
        prompt: '长'.repeat(TASK_PROMPT_MAX_LENGTH + 1)
      }).success
    ).toBe(false)
    // 填表任务草稿态：originalFileName 可缺省（选定目标后由服务层保证）
    expect(fillTaskStateSchema.safeParse({ ...base, taskType: 'form_fill' }).success).toBe(true)
  })
})

describe('阶段 4 产物与回链契约', () => {
  it('产物类型是含 markdown 的闭集，产物 DTO 必须携带 artifactType', () => {
    const artifact = {
      artifactId: 'a1',
      version: 1,
      fileName: '生成结果.md',
      createdAt: '2026-09-03T00:00:00.000+08:00'
    }
    expect(taskArtifactSchema.safeParse(artifact).success).toBe(false)
    expect(taskArtifactSchema.safeParse({ ...artifact, artifactType: 'markdown' }).success).toBe(
      true
    )
    expect(
      taskArtifactSchema.safeParse({ ...artifact, artifactType: 'unknown_type' }).success
    ).toBe(false)
  })

  it('产物正文读取结果必须携带截断标记', () => {
    expect(taskArtifactContentSchema.safeParse({ text: '# 标题' }).success).toBe(false)
    expect(taskArtifactContentSchema.safeParse({ text: '# 标题', truncated: false }).success).toBe(
      true
    )
    expect(
      taskArtifactContentSchema.safeParse({ text: '# 标题', truncated: true, extra: 1 }).success
    ).toBe(false)
  })

  it('来源文件回链信息携带条目标识与删除标记', () => {
    const origin = { entryId: 'e1', entryName: '奖学金证明', deleted: false }
    expect(libraryOriginSchema.safeParse(origin).success).toBe(true)
    expect(libraryOriginSchema.safeParse({ ...origin, deleted: 'no' }).success).toBe(false)
    expect(
      libraryOriginSchema.safeParse({ entryId: '', entryName: 'x', deleted: true }).success
    ).toBe(false)
  })

  it('任务文件可选携带回链信息，其他字段规则保持不变', () => {
    const file = {
      id: 'f1',
      taskId: 't1',
      role: 'source',
      sourceId: 's1',
      fileName: '证明.pdf',
      extension: '.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1024,
      contentHash: 'hash',
      status: 'ready'
    }
    expect(taskFileSchema.safeParse(file).success).toBe(true)
    expect(
      taskFileSchema.safeParse({
        ...file,
        libraryOrigin: { entryId: 'e1', entryName: '奖学金证明', deleted: true }
      }).success
    ).toBe(true)
  })
})

describe('生成任务 SSE 流式契约', () => {
  const sampleResult = {
    task_id: 'task-1',
    status: 'completed',
    analysis_version: 2,
    markdown: '# 生成结果',
    artifact_meta: {
      artifact_type: 'markdown',
      content_hash: 'a'.repeat(64),
      character_count: 7
    }
  }

  it('六种事件按 event 判别字段解析，字段名沿用服务端 snake_case', () => {
    expect(
      generationStreamEventSchema.safeParse({
        event: 'meta',
        id: 0,
        data: {
          request_id: 'req-1',
          task_id: 'task-1',
          analysis_version: 2,
          provider: { provider_id: 'mock', model_id: 'mock-easy' },
          replayed: false
        }
      }).success
    ).toBe(true)
    expect(
      generationStreamEventSchema.safeParse({
        event: 'status',
        id: 1,
        data: { phase: 'generate_output', started_at: '2026-09-05T20:00:00+08:00' }
      }).success
    ).toBe(true)
    expect(
      generationStreamEventSchema.safeParse({
        event: 'delta',
        id: 5,
        data: { seq: 5, text: '## ' }
      }).success
    ).toBe(true)
    expect(
      generationStreamEventSchema.safeParse({
        event: 'done',
        id: 40,
        data: { result: sampleResult }
      }).success
    ).toBe(true)
    expect(
      generationStreamEventSchema.safeParse({
        event: 'error',
        id: 41,
        data: {
          error: { code: 'GENERATION_INTERRUPTED', message: '生成中断', retryable: true },
          last_seq: 40
        }
      }).success
    ).toBe(true)
    expect(
      generationStreamEventSchema.safeParse({ event: 'cancelled', id: 12, data: { last_seq: 11 } })
        .success
    ).toBe(true)
  })

  it('未知事件类型与多余字段被拒绝（心跳注释行不进入本契约）', () => {
    expect(generationStreamEventSchema.safeParse({ event: 'ping', id: 1, data: {} }).success).toBe(
      false
    )
    expect(
      generationStreamEventSchema.safeParse({
        event: 'delta',
        id: 2,
        data: { seq: 2, text: 'x', extra: true }
      }).success
    ).toBe(false)
    expect(
      generationStreamEventSchema.safeParse({ event: 'delta', id: 0, data: { seq: 0, text: 'x' } })
        .success
    ).toBe(false)
  })

  it('202 受理载荷与 watch 快照按冻结形状校验', () => {
    expect(
      generationAcceptedDataSchema.safeParse({
        task_id: 'task-1',
        status: 'generating',
        stream_path: '/api/tasks/task-1/events',
        analysis_version: 2
      }).success
    ).toBe(true)
    expect(
      generationAcceptedDataSchema.safeParse({
        task_id: 'task-1',
        status: 'completed',
        stream_path: '/api/tasks/task-1/events',
        analysis_version: 2
      }).success
    ).toBe(false)
    expect(
      generationWatchSnapshotSchema.safeParse({
        task_id: 'task-1',
        phase: 'generate_output',
        text: '# 生成结果',
        started_at: '2026-09-05T20:00:00+08:00'
      }).success
    ).toBe(true)
    expect(
      generationWatchSnapshotSchema.safeParse({
        task_id: 'task-1',
        phase: 'capacity_check',
        text: '',
        started_at: '2026-09-05T20:00:00+08:00'
      }).success
    ).toBe(false)
  })
})

describe('风险字段 AI 草稿契约', () => {
  it('受理载荷：四键齐全通过，多余键拒绝（与服务端 Pydantic 同口径）', () => {
    const payload = {
      task_id: 'task-1',
      field_id: 'field-信息汇总-A2',
      request_id: 'req-1',
      stream_path: '/api/tasks/task-1/events'
    }
    expect(fieldDraftAcceptedDataSchema.safeParse(payload).success).toBe(true)
    expect(fieldDraftAcceptedDataSchema.safeParse({ ...payload, status: 'drafting' }).success).toBe(
      false
    )
  })

  it('草稿流事件联合：meta/status/delta 复用生成流形状，done 为草稿 result', () => {
    expect(
      fieldDraftStreamEventSchema.safeParse({
        event: 'delta',
        id: 3,
        data: { seq: 3, text: '草稿增量' }
      }).success
    ).toBe(true)
    expect(
      fieldDraftStreamEventSchema.safeParse({
        event: 'done',
        id: 9,
        data: { result: { task_id: 'task-1', field_id: 'f-1', draft_text: '最终草稿' } }
      }).success
    ).toBe(true)
    // done 的 result 是草稿形状：混入生成流形状（markdown）必须拒绝
    expect(
      fieldDraftStreamEventSchema.safeParse({
        event: 'done',
        id: 9,
        data: {
          result: {
            task_id: 'task-1',
            status: 'completed',
            analysis_version: 1,
            markdown: '# 不是草稿',
            artifact_meta: {
              artifact_type: 'markdown',
              content_hash: 'a'.repeat(64),
              character_count: 5
            }
          }
        }
      }).success
    ).toBe(false)
    // 空草稿拒绝（min(1)）
    expect(
      fieldDraftStreamEventSchema.safeParse({
        event: 'done',
        id: 9,
        data: { result: { task_id: 'task-1', field_id: 'f-1', draft_text: '' } }
      }).success
    ).toBe(false)
  })

  it('IPC 输入/回执/推送/快照：形状锁定（mock 回执可缺省远端字段）', () => {
    expect(
      generateFieldDraftInputSchema.safeParse({ taskId: 'task-1', fieldId: 'f-1' }).success
    ).toBe(true)
    expect(
      generateFieldDraftInputSchema.safeParse({ taskId: 'task-1', fieldId: 'f-1', hint: 'x' })
        .success
    ).toBe(false)
    expect(fieldDraftTriggerAckSchema.safeParse({ fieldId: 'f-1' }).success).toBe(true)
    expect(
      fieldDraftTriggerAckSchema.safeParse({
        fieldId: 'f-1',
        requestId: 'req-1',
        streamPath: '/api/tasks/task-1/events'
      }).success
    ).toBe(true)
    expect(
      fieldDraftStreamPushSchema.safeParse({
        taskId: 'task-1',
        fieldId: 'f-1',
        event: { event: 'delta', id: 2, data: { seq: 2, text: '增量' } }
      }).success
    ).toBe(true)
    expect(
      fieldDraftStreamPushSchema.safeParse({ taskId: 'task-1', fieldId: 'f-1', event: null })
        .success
    ).toBe(false)
    expect(
      fieldDraftWatchSnapshotSchema.safeParse({
        taskId: 'task-1',
        fieldId: 'f-1',
        status: 'streaming',
        draftText: '累积中',
        startedAt: '2026-09-06T18:00:00+08:00'
      }).success
    ).toBe(true)
    expect(
      fieldDraftWatchSnapshotSchema.safeParse({
        taskId: 'task-1',
        fieldId: 'f-1',
        status: 'running',
        draftText: '',
        startedAt: '2026-09-06T18:00:00+08:00'
      }).success
    ).toBe(false)
  })
})

// ===== 阶段 8：校验、报告、历史与清理——新契约运行时锁定 =====
// 报告统计命名对齐 spec §4.9（suggested/userModified/conflicts），旧字段名
// confirmed/userConfirmed 归零；四个新 IPC DTO（预览矩阵/清理摘要/版本摘要与详情）
// 在此锁形状。样本决策与来源满足 fieldDecisionSchema 的 Confirmed 来源约束。
describe('阶段 8 报告与新 IPC 契约', () => {
  const sourcedDecision = {
    fieldId: 'field-姓名-A2',
    label: '姓名',
    required: true,
    status: 'Confirmed',
    candidates: [],
    proposedValue: '演示用户',
    sources: [{ sourceId: 'source-1', fileName: '来源材料.pdf' }],
    finalValue: '演示用户',
    userModified: false,
    requiresReview: false
  }
  const missingDecision = {
    fieldId: 'field-证件号码-B2',
    label: '证件号码',
    required: true,
    status: 'Missing',
    candidates: [],
    userModified: false,
    requiresReview: true
  }
  const validSummary = {
    recognized: 2,
    suggested: 1,
    userModified: 0,
    inferred: 0,
    missing: 1,
    conflicts: 0,
    risks: 1,
    completionRate: 50,
    sourceCoverageRate: 50
  }

  it('报告摘要：新命名（suggested/userModified/conflicts）通过，旧字段名拒绝', () => {
    expect(reportSummarySchema.safeParse(validSummary).success).toBe(true)
    // 旧字段名 confirmed/userConfirmed 已退役（阶段 8 契约核对第 1 条）。
    expect(
      reportSummarySchema.safeParse({
        recognized: 2,
        confirmed: 1,
        userConfirmed: 0,
        inferred: 0,
        missing: 1,
        risks: 1,
        completionRate: 50,
        sourceCoverageRate: 50
      }).success
    ).toBe(false)
    // risks 语义为校验 issues 总数：非负整数即可，但缺 conflicts 键必须拒绝。
    const withoutConflicts = { ...validSummary } as Record<string, unknown>
    delete withoutConflicts.conflicts
    expect(reportSummarySchema.safeParse(withoutConflicts).success).toBe(false)
  })

  it('报告完整形状：analysisVersion/sourceFiles/providerBinding 缺一不可', () => {
    const reportBase = {
      taskId: 'task-1',
      ...validSummary,
      fields: [sourcedDecision, missingDecision],
      issues: [
        {
          fieldId: 'field-证件号码-B2',
          type: 'required',
          severity: 'error',
          message: '必填字段未填写'
        }
      ]
    }
    const context = {
      analysisVersion: 1,
      sourceFiles: [{ sourceId: 'source-1', fileName: '来源材料.pdf', contentHash: 'h-1' }],
      providerBinding: { providerId: 'mock', modelId: 'mock-model', adapterVersion: '1.0.0' }
    }
    expect(fillReportSchema.safeParse({ ...reportBase, ...context }).success).toBe(true)
    expect(fillReportSchema.safeParse(reportBase).success).toBe(false)
    // providerBinding 四元组残缺（缺 adapterVersion）拒绝。
    expect(
      fillReportSchema.safeParse({
        ...reportBase,
        ...context,
        providerBinding: { providerId: 'mock', modelId: 'mock-model' }
      }).success
    ).toBe(false)
  })

  it('临时文件摘要：cleanupStatus 四态枚举，未知状态拒绝', () => {
    const file = {
      fileName: '目标表.xlsx',
      isTarget: true,
      cleanupStatus: 'pending',
      expiresAt: '2026-09-08T00:00:00+08:00'
    }
    for (const status of ['pending', 'deleted', 'expired', 'failed'] as const) {
      expect(
        providerTemporaryFileSummarySchema.safeParse({ ...file, cleanupStatus: status }).success
      ).toBe(true)
    }
    expect(
      providerTemporaryFileSummarySchema.safeParse({ ...file, cleanupStatus: 'cleaned' }).success
    ).toBe(false)
    // 脱敏最小集：混入 contentHash/providerFileId 必须拒绝（不暴露哈希与远端 ID）。
    expect(
      providerTemporaryFileSummarySchema.safeParse({ ...file, contentHash: 'h-1' }).success
    ).toBe(false)
  })

  it('清理摘要：remoteFiles 可为 null（mock/不可达如实降级），本地计数非负', () => {
    expect(
      cleanupSummarySchema.safeParse({
        localFileCount: 3,
        localArtifactCount: 2,
        remoteFiles: null
      }).success
    ).toBe(true)
    expect(
      cleanupSummarySchema.safeParse({
        localFileCount: 3,
        localArtifactCount: 2,
        remoteFiles: [
          {
            fileName: '目标表.xlsx',
            isTarget: true,
            cleanupStatus: 'deleted',
            expiresAt: '2026-09-08T00:00:00+08:00'
          }
        ]
      }).success
    ).toBe(true)
    expect(
      cleanupSummarySchema.safeParse({
        localFileCount: -1,
        localArtifactCount: 0,
        remoteFiles: null
      }).success
    ).toBe(false)
    // remoteFiles 缺省不可（三态语义必须显式表达，不允许 undefined 混入）。
    expect(
      cleanupSummarySchema.safeParse({ localFileCount: 1, localArtifactCount: 1 }).success
    ).toBe(false)
  })

  it('输出预览矩阵：rows 为字符串二维数组，truncated 必填', () => {
    const preview = {
      fileName: '表格_已填写.xlsx',
      sheetName: 'Sheet1',
      rows: [
        ['姓名', '演示用户'],
        ['证件号码', '']
      ],
      truncated: false,
      mergedRegionCount: 2
    }
    expect(outputPreviewSchema.safeParse(preview).success).toBe(true)
    const withoutTruncated = { ...preview } as Record<string, unknown>
    delete withoutTruncated.truncated
    expect(outputPreviewSchema.safeParse(withoutTruncated).success).toBe(false)
    // 单元格统一字符串呈现：数字单元格（未转换）拒绝。
    expect(outputPreviewSchema.safeParse({ ...preview, rows: [['序号', 1]] }).success).toBe(false)
  })

  it('版本摘要与版本输入：版本号为正整数，promptSnippet/reason 可缺省', () => {
    expect(
      taskVersionSummarySchema.safeParse({
        analysisVersion: 2,
        createdAt: '2026-09-07T10:00:00+08:00',
        artifactCount: 3,
        reason: '添加来源材料（2 份）',
        promptSnippet: '请按最新模板填写'
      }).success
    ).toBe(true)
    // reason/promptSnippet 均为 optional：004 前的旧行（无说明、无提示词）合法。
    expect(
      taskVersionSummarySchema.safeParse({
        analysisVersion: 2,
        createdAt: '2026-09-07T10:00:00+08:00',
        artifactCount: 0
      }).success
    ).toBe(true)
    // reason 省略键合法，但显式空串不合法（与 promptSnippet 同一 min(1) 口径）。
    expect(
      taskVersionSummarySchema.safeParse({
        analysisVersion: 2,
        createdAt: '2026-09-07T10:00:00+08:00',
        artifactCount: 0,
        reason: ''
      }).success
    ).toBe(false)
    expect(taskVersionInputSchema.safeParse({ taskId: 'task-1', analysisVersion: 2 }).success).toBe(
      true
    )
    expect(taskVersionInputSchema.safeParse({ taskId: 'task-1', analysisVersion: 0 }).success).toBe(
      false
    )
  })

  it('版本详情：决策/校验问题/重算报告/产物齐备通过，报告缺失拒绝', () => {
    const report = {
      taskId: 'task-1',
      ...validSummary,
      ...{
        analysisVersion: 1,
        sourceFiles: [{ sourceId: 'source-1', fileName: '来源材料.pdf', contentHash: 'h-1' }],
        providerBinding: { providerId: 'mock', modelId: 'mock-model', adapterVersion: '1.0.0' }
      },
      fields: [sourcedDecision, missingDecision],
      issues: []
    }
    const artifact = {
      artifactId: 'task-1-artifact-1',
      artifactType: 'output_excel',
      version: 1,
      fileName: '表格_已填写.xlsx',
      createdAt: '2026-09-07T10:00:00+08:00'
    }
    const detail = {
      analysisVersion: 1,
      decisions: [sourcedDecision, missingDecision],
      issues: [],
      report,
      artifacts: [artifact]
    }
    expect(taskVersionDetailSchema.safeParse(detail).success).toBe(true)
    const withoutReport = { ...detail } as Record<string, unknown>
    delete withoutReport.report
    expect(taskVersionDetailSchema.safeParse(withoutReport).success).toBe(false)
  })

  it('校验问题五类枚举锁定：write_consistency 通过，未知类型拒绝', () => {
    expect(
      fillReportSchema.safeParse({
        taskId: 'task-1',
        ...validSummary,
        analysisVersion: 1,
        sourceFiles: [{ sourceId: 'source-1', fileName: '来源材料.pdf', contentHash: 'h-1' }],
        providerBinding: { providerId: 'mock', modelId: 'mock-model', adapterVersion: '1.0.0' },
        fields: [sourcedDecision, missingDecision],
        issues: [
          { type: 'write_consistency', severity: 'error', message: '写入位置与审核结果不一致' }
        ]
      }).success
    ).toBe(true)
    // 六类之外（如拼写错误 write_inconsistent）必须拒绝——校验器产物只走五类通道。
    expect(
      fillReportSchema.safeParse({
        taskId: 'task-1',
        ...validSummary,
        analysisVersion: 1,
        sourceFiles: [{ sourceId: 'source-1', fileName: '来源材料.pdf', contentHash: 'h-1' }],
        providerBinding: { providerId: 'mock', modelId: 'mock-model', adapterVersion: '1.0.0' },
        fields: [sourcedDecision, missingDecision],
        issues: [{ type: 'write_inconsistent', severity: 'error', message: '拼错类型' }]
      }).success
    ).toBe(false)
  })
})
