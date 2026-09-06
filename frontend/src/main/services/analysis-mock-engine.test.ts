import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  TASK_PROMPT_MAX_LENGTH,
  analysisStepSchema,
  createTaskDraftInputSchema,
  fillTaskStateSchema,
  taskArtifactContentSchema,
  taskArtifactSchema,
  taskFileSchema
} from '@shared/contracts/task'
import type { FillTaskState, TaskFile } from '@shared/contracts/task'
import { MOCK_GENERATION_PROMPT, MOCK_TIME, mockMarkdownArtifact } from '../mocks/mock-fixtures'
import {
  buildFieldDraft,
  GENERATION_MARKDOWN_MAX_LENGTH,
  analysisFailureForScenario,
  applyFileCollectionChanged,
  applyPromptChanged,
  buildGenerationMarkdown,
  completedGenerationSteps,
  computeFileSetHash,
  computePromptHash,
  defaultProviderBinding,
  deriveDraftTaskState,
  generationArtifactFileName,
  generationFailureForScenario,
  generationStepsAt,
  initialAnalysisSteps,
  initialGenerationSteps,
  initialStepsForTaskType,
  retryableForErrorCode
} from './analysis-mock-engine'

// analysis-mock-engine 纯函数单测【阶段 4 步骤 4】：引擎此前仅由
// easyfill-service 集成测试间接覆盖，本文件补齐引擎级用例，重点覆盖生成场景：
// 1. Markdown 产物夹具确定性（同输入必同输出、顺序无关、非空与长度上限）；
// 2. 生成三步序列与既有填表步骤的结构同构（analysisStepSchema 对齐）；
// 3. 提示词版本化（prompt 指纹参与输入指纹，applyPromptChanged 派生新版本）；
// 4. 文件名标记触发生成失败（超时 / Provider 拒绝 / 结构化异常三映射）；
// 5. 负向断言——生成场景不产出 formSchema / decisions 等表单结构。

const NOW = '2026-09-03T08:00:00.000Z'

/** 构造契约合法的来源文件行（全部 ready，供哈希与 Markdown 夹具消费）。 */
function buildSourceFile(id: string, fileName: string, contentHash: string): TaskFile {
  return taskFileSchema.parse({
    id: `task-generate-1-file-${id}`,
    taskId: 'task-generate-1',
    role: 'source',
    sourceId: id,
    fileName,
    extension: '.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    sizeBytes: 2_048,
    contentHash,
    status: 'ready'
  })
}

/** 构造契约合法的任务态（默认生成任务、已完成形态，供版本推进用例消费）。 */
function buildState(overrides: Partial<FillTaskState> = {}): FillTaskState {
  return fillTaskStateSchema.parse({
    taskId: 'task-generate-1',
    userId: 'user-mock-001',
    name: '生成任务演示',
    taskType: 'generate',
    status: 'completed',
    analysisVersion: 2,
    providerBinding: defaultProviderBinding(),
    prompt: MOCK_GENERATION_PROMPT,
    progress: 100,
    steps: completedGenerationSteps(),
    decisions: [],
    validationIssues: [],
    artifacts: [mockMarkdownArtifact],
    createdAt: MOCK_TIME,
    updatedAt: MOCK_TIME,
    ...overrides
  })
}

const SOURCES = [
  buildSourceFile('source-2', '个人简历.docx', 'hash-resume'),
  buildSourceFile('source-1', '个人信息.xlsx', 'hash-profile')
]

describe('buildGenerationMarkdown：确定性 Markdown 产物夹具', () => {
  it('同输入必同输出，且来源数组顺序不影响产物', () => {
    const first = buildGenerationMarkdown(SOURCES, MOCK_GENERATION_PROMPT, 3)
    const second = buildGenerationMarkdown(SOURCES, MOCK_GENERATION_PROMPT, 3)
    const reordered = buildGenerationMarkdown([...SOURCES].reverse(), MOCK_GENERATION_PROMPT, 3)
    expect(second).toBe(first)
    expect(reordered).toBe(first)
  })

  it('回显来源文件名、任务提示词与分析版本号', () => {
    const markdown = buildGenerationMarkdown(SOURCES, MOCK_GENERATION_PROMPT, 3)
    expect(markdown).toContain('个人信息.xlsx')
    expect(markdown).toContain('个人简历.docx')
    expect(markdown).toContain(MOCK_GENERATION_PROMPT)
    expect(markdown).toContain('v3')
  })

  it('任一输入变化产物必然变化（版本号 / 提示词 / 文件集合）', () => {
    const base = buildGenerationMarkdown(SOURCES, MOCK_GENERATION_PROMPT, 1)
    expect(buildGenerationMarkdown(SOURCES, MOCK_GENERATION_PROMPT, 2)).not.toBe(base)
    expect(buildGenerationMarkdown(SOURCES, '换一个生成口径', 1)).not.toBe(base)
    expect(buildGenerationMarkdown(SOURCES.slice(0, 1), MOCK_GENERATION_PROMPT, 1)).not.toBe(base)
  })

  it('产物通过非空与长度上限校验（对齐产物正文契约）', () => {
    const markdown = buildGenerationMarkdown(SOURCES, MOCK_GENERATION_PROMPT, 1)
    expect(markdown.length).toBeGreaterThan(0)
    expect(markdown.length).toBeLessThanOrEqual(GENERATION_MARKDOWN_MAX_LENGTH)
    // 正文读取契约（text 非空字段 + truncated 标记）可原样承载引擎产物。
    expect(() =>
      taskArtifactContentSchema.parse({ text: markdown, truncated: false })
    ).not.toThrow()
  })

  it('超长输入确定性截断到长度上限', () => {
    // 绕过契约上限的直接调用（引擎是纯函数，不预设调用方已过校验）。
    const overflow = buildGenerationMarkdown(SOURCES, '长'.repeat(60_000), 1)
    expect(overflow.length).toBe(GENERATION_MARKDOWN_MAX_LENGTH)
    // 截断同样确定性：同输入两次调用逐字符一致。
    expect(buildGenerationMarkdown(SOURCES, '长'.repeat(60_000), 1)).toBe(overflow)
  })

  it('空提示词与空来源清单有确定的安全回退文案', () => {
    const noPrompt = buildGenerationMarkdown(SOURCES, '   ', 1)
    expect(noPrompt).toContain('未携带任务提示词')
    const noSources = buildGenerationMarkdown([], MOCK_GENERATION_PROMPT, 1)
    expect(noSources).toContain('无来源材料')
    expect(noSources).toContain('0 份')
  })
})

describe('生成步骤序列', () => {
  it('三步序列（适配 → 生成 → 产物登记）对齐 analysisStepSchema（容量步骤已移除）', () => {
    const steps = initialGenerationSteps()
    expect(steps.map((step) => step.id)).toEqual([
      'adapt-inputs',
      'generate-output',
      'register-artifacts'
    ])
    expect(steps.every((step) => step.status === 'pending')).toBe(true)
    // 结构对齐既有步骤契约：每一步都能通过 analysisStepSchema 校验。
    for (const step of steps) {
      expect(() => analysisStepSchema.parse(step)).not.toThrow()
    }
  })

  it('generationStepsAt 推进语义与 stepsAt 同构', () => {
    const steps = generationStepsAt('generate-output', 'failed')
    expect(steps).toEqual([
      { id: 'adapt-inputs', label: '适配来源材料', status: 'completed' },
      { id: 'generate-output', label: '执行内容生成', status: 'failed' },
      { id: 'register-artifacts', label: '登记生成产物', status: 'pending' }
    ])
    expect(completedGenerationSteps().every((step) => step.status === 'completed')).toBe(true)
  })

  it('按任务类型取初始步骤：生成三步 / 填表五步', () => {
    expect(initialStepsForTaskType('generate')).toEqual(initialGenerationSteps())
    expect(initialStepsForTaskType('form_fill')).toEqual(initialAnalysisSteps())
  })
})

describe('提示词版本化：提示词指纹与新版本派生', () => {
  it('prompt 指纹稳定：缺失/空串/纯空白同指纹，不同提示词不同指纹', () => {
    expect(computePromptHash(undefined)).toBe(computePromptHash(null))
    expect(computePromptHash('')).toBe(computePromptHash('   '))
    expect(computePromptHash(undefined)).not.toBe(computePromptHash('生成摘要'))
    expect(computePromptHash('生成摘要')).not.toBe(computePromptHash('生成纪要'))
  })

  it('form_fill 兼容：文件集合摘要与来源顺序无关（computeFileSetHash 既有语义）', () => {
    expect(computeFileSetHash(SOURCES)).toBe(computeFileSetHash([...SOURCES].reverse()))
  })

  it('applyPromptChanged：版本 +1、回 draft、清空结果域，步骤按任务类型重置', () => {
    const before = buildState()
    // 模拟调用方合入新提示词，并带上一条残留错误：推进后必须被清空。
    const changed: FillTaskState = {
      ...before,
      prompt: '重新生成的口径',
      error: { code: 'X', message: '残留', retryable: false }
    }
    const next = applyPromptChanged(changed, NOW)
    expect(next.analysisVersion).toBe(before.analysisVersion! + 1)
    expect(next.status).toBe('draft')
    expect(next.progress).toBe(0)
    expect(next.decisions).toEqual([])
    expect(next.validationIssues).toEqual([])
    expect(next.prompt).toBe('重新生成的口径')
    expect(next.error).toBeUndefined()
    expect(next.formSchema).toBeUndefined()
    expect(next.report).toBeUndefined()
    expect(next.updatedAt).toBe(NOW)
    // 生成任务重置到四步序列。
    expect(next.steps).toEqual(initialGenerationSteps())
  })

  it('applyFileCollectionChanged：generate 重置生成四步，form_fill 保持既有六步', () => {
    const generateNext = applyFileCollectionChanged(buildState(), NOW)
    expect(generateNext.steps).toEqual(initialGenerationSteps())

    const formState = buildState({ taskType: 'form_fill', prompt: undefined })
    const formNext = applyFileCollectionChanged(formState, NOW)
    // 既有 form_fill 行为完全兼容：六步初始序列 + 版本 +1 + 回 draft。
    expect(formNext.steps).toEqual(initialAnalysisSteps())
    expect(formNext.analysisVersion).toBe(formState.analysisVersion! + 1)
    expect(formNext.status).toBe('draft')
  })
})

describe('生成失败注入：文件名标记与场景映射', () => {
  it('模拟AI超时 → PROVIDER_TIMEOUT，定位 generate-output，可重试', () => {
    const failure = generationFailureForScenario('success', ['素材-模拟AI超时.docx'])
    expect(failure?.error.code).toBe('PROVIDER_TIMEOUT')
    expect(failure?.error.retryable).toBe(true)
    expect(failure?.stepId).toBe('generate-output')
  })

  it('模拟Provider拒绝 → PROVIDER_CONTEXT_REJECTED，定位 generate-output', () => {
    const failure = generationFailureForScenario('success', ['素材-模拟Provider拒绝.xlsx'])
    expect(failure?.error.code).toBe('PROVIDER_CONTEXT_REJECTED')
    expect(failure?.error.retryable).toBe(true)
    expect(failure?.stepId).toBe('generate-output')
  })

  it('模拟结构化异常在生成场景映射为"输出为空或超长"最小校验失败', () => {
    const failure = generationFailureForScenario('success', ['素材-模拟结构化异常.pdf'])
    expect(failure?.error.code).toBe('GENERATION_OUTPUT_INVALID')
    expect(failure?.error.message).toContain('为空或超过长度上限')
    expect(failure?.error.retryable).toBe(true)
    expect(failure?.stepId).toBe('generate-output')
    // 错误码已登记 retryable 语义表（失败/取消任务的界面重试门禁依赖它）。
    expect(retryableForErrorCode('GENERATION_OUTPUT_INVALID')).toBe(true)
  })

  it('全局场景同样触发，且校验顺序与既有 analysis 路径一致', () => {
    expect(generationFailureForScenario('ai_timeout', [])?.error.code).toBe('PROVIDER_TIMEOUT')
    expect(generationFailureForScenario('provider_rejected', [])?.error.code).toBe(
      'PROVIDER_CONTEXT_REJECTED'
    )
    expect(generationFailureForScenario('invalid_output', [])?.error.code).toBe(
      'GENERATION_OUTPUT_INVALID'
    )
    // 多标记并存时 provider_rejected 优先（与 analysisFailureForScenario 顺序一致）。
    const both = generationFailureForScenario('success', ['模拟AI超时-且-模拟Provider拒绝.docx'])
    expect(both?.error.code).toBe('PROVIDER_CONTEXT_REJECTED')
    // success 场景 + 无标记 → 不注入失败。
    expect(generationFailureForScenario('success', ['普通素材.docx'])).toBeNull()
  })

  it('既有填表失败注入不受生成扩展影响（回归保护）', () => {
    const failure = analysisFailureForScenario('success', ['素材-模拟结构化异常.pdf'])
    expect(failure?.error.code).toBe('PROVIDER_OUTPUT_INVALID')
    expect(failure?.stepId).toBe('validate-output')
  })
})

describe('负向断言：生成场景不产出表单/决策结构', () => {
  it('Markdown 产物是纯文本夹具，不含 formSchema/decisions 结构', () => {
    const markdown = buildGenerationMarkdown(SOURCES, MOCK_GENERATION_PROMPT, 1)
    expect(typeof markdown).toBe('string')
    expect(markdown).not.toContain('formSchema')
    expect(markdown).not.toContain('decisions')
    // 不是 JSON 文档：无法被解析成结构化表单/决策对象。
    expect(() => JSON.parse(markdown)).toThrow()
  })

  it('生成任务 draft 派生态：无 formSchema、决策为空、无目标表占位', () => {
    const facts = {
      id: 'task-generate-1',
      ownerLocalId: 'user-mock-001',
      name: '生成任务演示',
      taskType: 'generate' as const,
      status: 'draft' as const,
      errorCode: null,
      errorMessage: null,
      createdAt: MOCK_TIME,
      updatedAt: MOCK_TIME
    }
    const state = deriveDraftTaskState(facts, SOURCES)
    expect(state.steps).toEqual(initialGenerationSteps())
    expect(state.decisions).toEqual([])
    expect('formSchema' in state).toBe(false)
    expect('originalFileName' in state).toBe(false)
    // 状态整体仍通过契约校验（originalFileName 已放宽为可选）。
    expect(() => fillTaskStateSchema.parse(state)).not.toThrow()
  })

  it('填表任务 draft 派生态保持既有形状（回归保护）', () => {
    const facts = {
      id: 'task-form-1',
      ownerLocalId: 'user-mock-001',
      name: '填表任务演示',
      taskType: 'form_fill' as const,
      status: 'draft' as const,
      errorCode: null,
      errorMessage: null,
      createdAt: MOCK_TIME,
      updatedAt: MOCK_TIME
    }
    const state = deriveDraftTaskState(facts, SOURCES)
    expect(state.steps).toEqual(initialAnalysisSteps())
    expect(state.originalFileName).toBe('尚未选择目标工作簿')
  })

  it('版本推进清空残留的表单/决策结构（即使状态被外部污染）', () => {
    // 用 form_fill 形态构造带决策的污染态，再走 generate 任务的提示词推进：
    // 重置片段必须把结果域与决策清空，不向新版本泄漏任何表单结构。
    const polluted = buildState({
      taskType: 'generate',
      formSchema: {
        taskId: 'task-generate-1',
        workbookName: '污染.xlsx',
        fields: [],
        unrecognizedRegions: []
      },
      decisions: [
        {
          fieldId: 'field-v2-name',
          label: '申请人姓名',
          required: true,
          status: 'Missing',
          candidates: [],
          userModified: false,
          requiresReview: true
        }
      ]
    })
    const next = applyPromptChanged(polluted, NOW)
    expect(next.decisions).toEqual([])
    expect(next.formSchema).toBeUndefined()
  })
})

describe('生成提示词与 markdown 产物夹具（mock-fixtures）', () => {
  it('生成提示词夹具满足创建契约（generate 必填 + 长度上限）', () => {
    expect(MOCK_GENERATION_PROMPT.length).toBeLessThanOrEqual(TASK_PROMPT_MAX_LENGTH)
    expect(() =>
      createTaskDraftInputSchema.parse({
        name: '生成任务演示',
        taskType: 'generate',
        prompt: MOCK_GENERATION_PROMPT
      })
    ).not.toThrow()
  })

  it('markdown 产物行夹具：artifactType=markdown、.md 文件名、契约合法', () => {
    expect(mockMarkdownArtifact.artifactType).toBe('markdown')
    expect(mockMarkdownArtifact.fileName.endsWith('.md')).toBe(true)
    expect(() => taskArtifactSchema.parse(mockMarkdownArtifact)).not.toThrow()
    // 引擎的产物文件名与夹具口径一致（版本号 + .md 后缀）。
    expect(generationArtifactFileName(1)).toBe('生成结果-v1.md')
    expect(generationArtifactFileName(2).endsWith('.md')).toBe(true)
  })
})

// 双端草稿文本冻结夹具（AI 草稿批次审查修复 L1）：与 backend
// build_field_draft_text 消费同一份 JSON 期望（backend/tests/fixtures/
// field_draft_text_cases.json），模板或截断口径漂移时双侧同红。
describe('buildFieldDraft 双端夹具一致性', () => {
  const fixturePath = join(
    import.meta.dirname,
    '../../../../backend/tests/fixtures/field_draft_text_cases.json'
  )

  it('与 backend 共享夹具逐例一致（标签/份数/截断）', () => {
    const cases = (
      JSON.parse(readFileSync(fixturePath, 'utf8')) as Array<{
        cases: Array<{
          label: string
          source_count: number
          max_length: number | null
          expected: string
        }>
      }>
    )[0]!.cases
    expect(cases.length).toBeGreaterThanOrEqual(4)
    for (const fixtureCase of cases) {
      const sources = Array.from({ length: fixtureCase.source_count }, (_, index) => ({
        id: `s-${index}`,
        fileName: `来源${index}.txt`
      })) as TaskFile[]
      const got = buildFieldDraft(sources, {
        id: 'field-fixture',
        label: fixtureCase.label,
        maxLength: fixtureCase.max_length ?? undefined
      })
      expect(got, `label=${fixtureCase.label}`).toBe(fixtureCase.expected)
    }
  })
})
