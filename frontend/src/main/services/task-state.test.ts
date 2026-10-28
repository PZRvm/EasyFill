import { describe, expect, it } from 'vitest'
import { analysisStepSchema, fillTaskStateSchema } from '@shared/contracts/task'
import type { FieldDecision, FillTaskState, TaskFile, TaskType } from '@shared/contracts/task'
import {
  applyAnalysisFailure,
  applyFileCollectionChanged,
  applyPromptChanged,
  completedAnalysisSteps,
  completedGenerationSteps,
  computeFileSetHash,
  computePromptHash,
  deriveDraftTaskState,
  generationArtifactFileName,
  generationStepsAt,
  initialAnalysisSteps,
  initialGenerationSteps,
  initialStepsForTaskType,
  retryableForErrorCode,
  reviewStatusFor,
  stepsAt,
  stepsForReviewPhase,
  type DraftTaskFacts
} from './task-state'

// 纯状态用例只构造最小事实，不依赖网络、文件、数据库或 Provider 夹具。
const CREATED_AT = '2026-10-28T10:00:00.000+08:00'
const UPDATED_AT = '2026-10-28T11:00:00.000+08:00'
const BINDING: FillTaskState['providerBinding'] = {
  providerId: 'provider-test',
  modelId: 'model-test',
  adapterVersion: 'adapter-1',
  capabilityVersion: 'capability-1'
}

/** 文件内容摘要由调用方提供，不读取真实文件。 */
function file(id: string, role: TaskFile['role'] = 'source'): TaskFile {
  return {
    id,
    taskId: 'task-state-test',
    role,
    ...(role === 'source' ? { sourceId: id } : {}),
    fileName: `${id}.xlsx`,
    extension: '.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    sizeBytes: 128,
    contentHash: `hash-${id}`,
    status: 'ready'
  }
}

function facts(taskType: TaskType = 'form_fill'): DraftTaskFacts {
  return {
    id: 'task-state-test',
    ownerLocalId: 'user-test',
    name: '状态测试任务',
    taskType,
    status: 'draft',
    errorCode: null,
    errorMessage: null,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT
  }
}

/** 只保留审核门禁消费的字段，其他字段保持契约合法。 */
function decision(requiresReview: boolean): FieldDecision {
  return {
    fieldId: 'field-test',
    label: '测试字段',
    required: true,
    status: 'Missing',
    candidates: [],
    userModified: false,
    requiresReview
  }
}

describe('任务步骤', () => {
  it('填表五步、生成三步均为独立且契约合法的 pending 快照', () => {
    expect(initialAnalysisSteps().map((step) => step.id)).toEqual([
      'prepare-files',
      'submit-batch',
      'direct-analysis',
      'validate-output',
      'human-review'
    ])
    expect(initialGenerationSteps().map((step) => step.id)).toEqual([
      'adapt-inputs',
      'generate-output',
      'register-artifacts'
    ])
    for (const taskType of ['form_fill', 'generate'] as const) {
      const steps = initialStepsForTaskType(taskType)
      expect(steps.every((step) => step.status === 'pending')).toBe(true)
      steps.forEach((step) => expect(analysisStepSchema.safeParse(step).success).toBe(true))
      steps[0]!.status = 'failed'
      expect(initialStepsForTaskType(taskType)[0]!.status).toBe('pending')
    }
  })

  it('步骤推进保持前完成、当前状态、后等待；未知步骤返回初始态', () => {
    expect(stepsAt('direct-analysis', 'failed').map((step) => step.status)).toEqual([
      'completed',
      'completed',
      'failed',
      'pending',
      'pending'
    ])
    expect(generationStepsAt('generate-output', 'running').map((step) => step.status)).toEqual([
      'completed',
      'running',
      'pending'
    ])
    expect(stepsAt('unknown', 'failed')).toEqual(initialAnalysisSteps())
    expect(generationStepsAt('unknown', 'completed')).toEqual(initialGenerationSteps())
  })

  it('审核只运行人工步骤，完成阶段全部完成，生成文件名保持版本口径', () => {
    expect(stepsForReviewPhase().map((step) => step.status)).toEqual([
      'completed',
      'completed',
      'completed',
      'completed',
      'running'
    ])
    expect(completedAnalysisSteps().every((step) => step.status === 'completed')).toBe(true)
    expect(completedGenerationSteps().every((step) => step.status === 'completed')).toBe(true)
    expect(generationArtifactFileName(3)).toBe('生成结果-v3.md')
  })
})

describe('输入指纹', () => {
  it('文件顺序归一不修改输入，内容、角色或集合变化产生新摘要', () => {
    const target = file('target', 'target_workbook')
    const sources = [file('source-2'), file('source-1')]
    const input = [sources[0]!, target, sources[1]!]
    const snapshot = structuredClone(input)
    const hash = computeFileSetHash(input)
    expect(hash).toMatch(/^[a-f0-9]{64}$/)
    expect(computeFileSetHash([...input].reverse())).toBe(hash)
    expect(input).toEqual(snapshot)
    expect(computeFileSetHash(input.slice(1))).not.toBe(hash)
    expect(computeFileSetHash([{ ...target, contentHash: 'changed' }, ...sources])).not.toBe(hash)
    expect(computeFileSetHash([file('target'), ...sources])).not.toBe(hash)
    expect(computeFileSetHash([])).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    )
  })

  it('空提示词等价，首尾空白归一，正文变化不等价', () => {
    for (const empty of [undefined, null, '', '  \n']) {
      expect(computePromptHash(empty)).toBe(computePromptHash(''))
    }
    expect(computePromptHash('  生成摘要  ')).toBe(computePromptHash('生成摘要'))
    expect(computePromptHash('生成摘要')).not.toBe(computePromptHash('生成纪要'))
  })
})

describe('草稿派生与审核状态', () => {
  it('显式绑定与文件进入草稿，修改结果不会反向修改 Provider 快照', () => {
    const target = file('target', 'target_workbook')
    const source = file('source-1')
    const binding = { ...BINDING }
    const state = deriveDraftTaskState(facts(), [source, target], binding)
    expect(state.providerBinding).toEqual(BINDING)
    expect(state.providerBinding).not.toBe(binding)
    expect(state.targetFile).toEqual(target)
    expect(state.sourceFiles).toEqual([source])
    expect(state.originalFileName).toBe(target.fileName)
    expect(state.analysisVersion).toBe(1)
    expect(state.progress).toBe(0)
    expect(fillTaskStateSchema.safeParse(state).success).toBe(true)
    state.providerBinding.modelId = 'changed'
    expect(binding.modelId).toBe(BINDING.modelId)
  })

  it('填表缺目标保留提示，生成不补表单结果；残留错误按原码恢复', () => {
    const emptyForm = deriveDraftTaskState(facts(), [], BINDING)
    expect(emptyForm.originalFileName).toBe('尚未选择目标工作簿')
    expect(emptyForm.sourceFiles).toBeUndefined()
    const generated = deriveDraftTaskState(facts('generate'), [file('source-1')], BINDING)
    expect(generated).not.toHaveProperty('originalFileName')
    expect(generated).not.toHaveProperty('formSchema')
    expect(generated).not.toHaveProperty('targetFile')
    expect(generated.decisions).toEqual([])
    expect(generated.steps).toEqual(initialGenerationSteps())
    expect(fillTaskStateSchema.safeParse(generated).success).toBe(true)
    const failed = deriveDraftTaskState(
      { ...facts(), errorCode: 'PROVIDER_TIMEOUT', errorMessage: '服务超时' },
      [],
      BINDING
    )
    expect(failed.error).toEqual({ code: 'PROVIDER_TIMEOUT', message: '服务超时', retryable: true })
    expect(deriveDraftTaskState({ ...facts(), errorCode: 'UNKNOWN' }, [], BINDING).error).toEqual({
      code: 'UNKNOWN',
      message: '',
      retryable: false
    })
  })

  it('任一字段待审时等待人工输入，空决策或全部免审时等待确认', () => {
    expect(reviewStatusFor([decision(false), decision(true)])).toBe('awaiting_user_input')
    expect(reviewStatusFor([decision(false)])).toBe('awaiting_confirmation')
    expect(reviewStatusFor([])).toBe('awaiting_confirmation')
  })

  it.each([
    'TASK_FILE_READ_FAILED',
    'TASK_CANCELLED',
    'PROVIDER_TIMEOUT',
    'PROVIDER_CONTEXT_REJECTED',
    'PROVIDER_OUTPUT_INVALID',
    'PROVIDER_INVALID_OUTPUT',
    'GENERATION_OUTPUT_INVALID',
    'EXCEL_WRITE_FAILED',
    'EXPORT_FILE_BUSY'
  ])('登记错误 %s 可重试，未知与禁止写入错误不可重试', (code) => {
    expect(retryableForErrorCode(code)).toBe(true)
    expect(retryableForErrorCode('UNKNOWN')).toBe(false)
    expect(retryableForErrorCode('WRITE_RANGE_FORBIDDEN')).toBe(false)
  })
})

describe('输入变更与失败推进', () => {
  it.each(['form_fill', 'generate'] as const)(
    '%s 输入变化推进版本并清除结果，保留历史产物',
    (taskType) => {
      const state: FillTaskState = {
        ...deriveDraftTaskState(facts(taskType), [], BINDING),
        analysisVersion: 2,
        status: 'completed',
        progress: 100,
        prompt: '新提示词',
        decisions: [decision(true)],
        validationIssues: [{ type: 'required', severity: 'error', message: '旧版本必填问题' }],
        formSchema: {
          taskId: 'task-state-test',
          workbookName: 'target.xlsx',
          fields: [],
          unrecognizedRegions: []
        },
        report: {
          taskId: 'task-state-test',
          analysisVersion: 2,
          providerBinding: BINDING,
          sourceFiles: [],
          fields: [decision(true)],
          issues: [],
          recognized: 1,
          suggested: 0,
          userModified: 0,
          inferred: 0,
          missing: 1,
          conflicts: 0,
          risks: 0,
          completionRate: 0,
          sourceCoverageRate: 0
        },
        outputFileRef: 'artifact-output',
        reportRef: 'artifact-report',
        outputFileName: 'output.xlsx',
        artifacts: [
          {
            artifactId: 'output-old',
            artifactType: 'output_excel',
            version: 1,
            fileName: 'old.xlsx',
            createdAt: CREATED_AT
          }
        ],
        error: { code: 'PROVIDER_TIMEOUT', message: '旧错误', retryable: true }
      }
      const original = structuredClone(state)
      for (const reset of [applyFileCollectionChanged, applyPromptChanged]) {
        const next = reset(state, UPDATED_AT)
        expect(next).toMatchObject({
          analysisVersion: 3,
          status: 'draft',
          progress: 0,
          prompt: '新提示词',
          decisions: [],
          validationIssues: [],
          updatedAt: UPDATED_AT,
          providerBinding: BINDING,
          artifacts: state.artifacts
        })
        expect(next.steps).toEqual(initialStepsForTaskType(taskType))
        for (const key of [
          'formSchema',
          'report',
          'outputFileRef',
          'reportRef',
          'outputFileName',
          'error'
        ]) {
          expect(next).not.toHaveProperty(key)
        }
        expect(state).toEqual(original)
      }
      expect(
        applyPromptChanged({ ...state, analysisVersion: undefined }, UPDATED_AT).analysisVersion
      ).toBe(1)
    }
  )

  it('失败推进保留绑定，定位失败步骤并清除决策，不修改输入', () => {
    const state = { ...deriveDraftTaskState(facts(), [], BINDING), decisions: [decision(true)] }
    const error = { code: 'PROVIDER_INVALID_OUTPUT', message: '输出校验失败', retryable: true }
    const next = applyAnalysisFailure(state, { error, stepId: 'validate-output' }, UPDATED_AT)
    expect(next.status).toBe('failed')
    expect(next.error).toEqual(error)
    expect(next.steps).toEqual(stepsAt('validate-output', 'failed'))
    expect(next.decisions).toEqual([])
    expect(next.providerBinding).toEqual(BINDING)
    expect(next.updatedAt).toBe(UPDATED_AT)
    expect(state.status).toBe('draft')
    expect(state.decisions).toHaveLength(1)
  })
})
