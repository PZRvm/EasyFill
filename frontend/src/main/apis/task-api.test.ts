import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEasyFillError } from '@shared/errors'
import { createTaskApi, mapRemoteTaskError } from './task-api'
import type { BackendClient } from '../services/backend-client/client'

// task-api 单元测试【阶段 5 步骤 9 传输封装 / 步骤 10 契约对表与映射层】：
// 六个生成链路端点的方法/路径映射、创建/生成请求体的冻结键形（snake_case 幂等键、
// prompt 原文重提交）、multipart 上传的 FormData 组装、任务 ID 注入防御，
// 以及映射层两组核心断言：CapacityBudget snake_case → ContextBudget camelCase
// （含 422 超限预算映射）与服务端错误码 → 客户端错误码。BackendClient 用桩替换。

/** 64 位 hex 指纹样本（长度必须通过 strict Schema 校验）。 */
const HASH_64 = 'a'.repeat(64)

/** 与后端 ProviderBindingData 冻结形状一致的绑定四元组载荷。 */
const BINDING_PAYLOAD = {
  provider_id: 'mock',
  model_id: 'easyfill-direct-mock-v1',
  adapter_version: '1.0.0',
  capability_version: 'direct-context-v1'
}

/** 记录请求参数的客户端桩：按调用次序返回预设信封 data（返回类型显式以满足 lint）。 */
function stubClient(responses: unknown[] = []): {
  client: BackendClient
  request: ReturnType<typeof vi.fn>
} {
  const request = vi.fn().mockImplementation(async () => responses.shift() ?? {})
  return { client: { request } as unknown as BackendClient, request }
}

/** 成功精算预算样本（snake_case，与后端 CapacityBudget 冻结字段一致）。 */
const PASSED_BUDGET_PAYLOAD = {
  files: [
    {
      file_name: '个人简历.docx',
      content_hash: HASH_64,
      character_count: 120,
      estimated_tokens: 30
    }
  ],
  file_count: 1,
  total_input_tokens: 30,
  reserved_output_tokens: 4000,
  safety_margin_tokens: 500,
  context_limit_tokens: 32000,
  total_required_tokens: 4530,
  remaining_tokens: 27470,
  passed: true
}

const tempDirs: string[] = []

afterEach(async () => {
  let dir = tempDirs.pop()
  while (dir) {
    await rm(dir, { recursive: true, force: true })
    dir = tempDirs.pop()
  }
})

describe('task-api 端点映射', () => {
  it('createTask：POST /api/tasks，请求体携带 snake_case 幂等键与可选 prompt，载荷映射为 camelCase', async () => {
    const createdResponse = {
      task_id: 'remote-uuid-1',
      client_task_id: 'task-direct-1',
      status: 'created',
      task_type: 'generate',
      analysis_version: 1,
      file_set_hash: HASH_64,
      prompt_hash: HASH_64,
      provider_binding: BINDING_PAYLOAD,
      idempotent: false,
      created_at: '2026-09-04T10:00:00'
    }
    const { client, request } = stubClient([createdResponse, createdResponse])
    const api = createTaskApi({ client })

    const created = await api.createTask({
      clientTaskId: 'task-direct-1',
      taskType: 'generate',
      fileSetHash: HASH_64,
      prompt: '请生成项目摘要'
    })
    expect(request).toHaveBeenCalledWith('/api/tasks', {
      method: 'POST',
      body: JSON.stringify({
        client_task_id: 'task-direct-1',
        task_type: 'generate',
        file_set_hash: HASH_64,
        prompt: '请生成项目摘要'
      })
    })
    expect(created).toEqual({
      taskId: 'remote-uuid-1',
      idempotent: false,
      analysisVersion: 1,
      providerBinding: {
        providerId: 'mock',
        modelId: 'easyfill-direct-mock-v1',
        adapterVersion: '1.0.0',
        capabilityVersion: 'direct-context-v1'
      }
    })

    // prompt 缺省（填表任务）时键整体省略，不发空字符串。
    await api.createTask({
      clientTaskId: 'task-direct-2',
      taskType: 'form_fill',
      fileSetHash: HASH_64
    })
    const body = JSON.parse(request.mock.calls[1]?.[1]?.body as string) as Record<string, unknown>
    expect(body).not.toHaveProperty('prompt')
    expect(body).toEqual({
      client_task_id: 'task-direct-2',
      task_type: 'form_fill',
      file_set_hash: HASH_64
    })
  })

  it('generate：POST /api/tasks/{id}/generate，请求体重新提交 prompt 原文，产物载荷映射保留指纹', async () => {
    const { client, request } = stubClient([
      {
        task_id: 'remote-uuid-1',
        status: 'completed',
        analysis_version: 1,
        markdown: '# 生成结果',
        artifact_meta: {
          artifact_type: 'markdown',
          content_hash: HASH_64,
          character_count: 6
        }
      }
    ])
    const api = createTaskApi({ client })

    const result = await api.generate({ taskId: 'task-1', prompt: '汇总要点' })
    const [path, init] = request.mock.calls[0] as unknown as [
      string,
      { method?: string; body?: string }
    ]
    expect(path).toBe('/api/tasks/task-1/generate')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({ prompt: '汇总要点' })
    expect(result.markdown).toBe('# 生成结果')
    expect(result.artifactMeta).toEqual({
      artifactType: 'markdown',
      contentHash: HASH_64,
      characterCount: 6
    })
  })

  it('status / cancel：路径与方法一一对应，状态载荷映射为脱敏视图', async () => {
    const { client, request } = stubClient([
      {
        task_id: 'remote-uuid-1',
        client_task_id: 'task-direct-1',
        status: 'capacity_checked',
        task_type: 'generate',
        analysis_version: 2,
        error_code: null,
        prompt_hash: HASH_64,
        file_set_hash: HASH_64,
        provider_binding: BINDING_PAYLOAD,
        created_at: '2026-09-04T10:00:00',
        updated_at: '2026-09-04T10:05:00'
      },
      { task_id: 'remote-uuid-1', status: 'cancelled' }
    ])
    const api = createTaskApi({ client })

    const status = await api.getTaskStatus('task-1')
    await api.cancelTask('task-1')

    expect(status).toMatchObject({ status: 'capacity_checked', analysisVersion: 2 })
    expect(request.mock.calls.map(([path, init]) => [path, init?.method])).toEqual([
      ['/api/tasks/task-1', undefined],
      ['/api/tasks/task-1/cancel', 'POST']
    ])
  })

  it('任务 ID 含路径注入字符：在发起请求前即被拒绝', async () => {
    const { client, request } = stubClient()
    const api = createTaskApi({ client })

    await expect(api.cancelTask('../../etc')).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      retryable: false
    })
    expect(request).not.toHaveBeenCalled()
  })
})

describe('task-api 容量预算映射（snake_case → 客户端 ContextBudget）', () => {
  it('精算通过：passed=true 映射为 fits 预算，字段一一对应且无阻断原因', async () => {
    const { client } = stubClient([PASSED_BUDGET_PAYLOAD])
    const api = createTaskApi({ client })

    const budget = await api.checkCapacity({
      taskId: 'task-1',
      binding: {
        providerId: 'mock',
        modelId: 'easyfill-direct-mock-v1',
        adapterVersion: '1.0.0',
        capabilityVersion: 'direct-context-v1'
      }
    })
    expect(budget).toMatchObject({
      providerId: 'mock',
      modelId: 'easyfill-direct-mock-v1',
      capabilityVersion: 'direct-context-v1',
      providerLimit: 32000,
      estimatedInput: 30,
      reservedOutput: 4000,
      safetyMargin: 500,
      estimatedTotal: 4530,
      status: 'fits',
      blockingReasons: []
    })
  })

  it('容量超限（422 CONTEXT_CAPACITY_EXCEEDED）：details 数字预算映射为 exceeded 预算，不抛错', async () => {
    const exceeded = createEasyFillError(
      'CONTEXT_CAPACITY_EXCEEDED',
      '完整文件集合超出模型上下文上限',
      false,
      {
        file_count: 1,
        total_input_tokens: 40000,
        reserved_output_tokens: 4000,
        safety_margin_tokens: 500,
        total_required_tokens: 44500,
        context_limit_tokens: 32000,
        remaining_tokens: -12500,
        exceeded_tokens: 12500
      }
    )
    const request = vi.fn().mockRejectedValue(exceeded)
    const client = { request } as unknown as BackendClient
    const api = createTaskApi({ client })

    const budget = await api.checkCapacity({
      taskId: 'task-1',
      binding: {
        providerId: 'mock',
        modelId: 'easyfill-direct-mock-v1',
        adapterVersion: '1.0.0',
        capabilityVersion: 'direct-context-v1'
      }
    })
    expect(budget).toMatchObject({
      status: 'exceeded',
      providerLimit: 32000,
      estimatedInput: 40000,
      estimatedTotal: 44500,
      // 阻断原因如实转述服务端固定文案
      blockingReasons: ['完整文件集合超出模型上下文上限']
    })
  })

  it('容量阶段的其他服务端错误按映射表归一后抛出', async () => {
    const request = vi
      .fn()
      .mockRejectedValue(
        createEasyFillError('FILE_UNREADABLE', '来源文件无法读取：文件为空', false)
      )
    const client = { request } as unknown as BackendClient
    const api = createTaskApi({ client })

    await expect(
      api.checkCapacity({
        taskId: 'task-1',
        binding: {
          providerId: 'mock',
          modelId: 'm',
          adapterVersion: '1',
          capabilityVersion: 'v1'
        }
      })
    ).rejects.toMatchObject({ code: 'TASK_FILE_READ_FAILED', retryable: true })
  })

  it('422 超限但 details 缺数字键：不编造预算，原错误上抛', async () => {
    const malformed = createEasyFillError('CONTEXT_CAPACITY_EXCEEDED', '容量超限', false, {
      file_count: 1
    })
    const request = vi.fn().mockRejectedValue(malformed)
    const client = { request } as unknown as BackendClient
    const api = createTaskApi({ client })

    await expect(
      api.checkCapacity({
        taskId: 'task-1',
        binding: {
          providerId: 'mock',
          modelId: 'm',
          adapterVersion: '1',
          capabilityVersion: 'v1'
        }
      })
    ).rejects.toMatchObject({ code: 'CONTEXT_CAPACITY_EXCEEDED' })
  })
})

describe('task-api 错误码映射（mapRemoteTaskError）', () => {
  it('映射表命中：服务端码替换为客户端既有码，message/details 保留', () => {
    const mapped = mapRemoteTaskError(
      createEasyFillError('PROVIDER_INVALID_OUTPUT', '生成产物为空或元数据不一致', false, {
        reason: 'x'
      })
    )
    expect(mapped).toMatchObject({
      code: 'GENERATION_OUTPUT_INVALID',
      retryable: true,
      message: '生成产物为空或元数据不一致'
    })
    expect(mapped.details).toEqual({ reason: 'x' })
  })

  it('FILE_* / 容量码归一为客户端来源读取失败码（retryable 对齐客户端语义表）', () => {
    for (const code of ['FILE_UNSUPPORTED', 'FILE_UNREADABLE', 'CONTEXT_CHECK_FAILED']) {
      expect(mapRemoteTaskError(createEasyFillError(code, 'x', false))).toMatchObject({
        code: 'TASK_FILE_READ_FAILED',
        retryable: true
      })
    }
    expect(
      mapRemoteTaskError(createEasyFillError('CONTEXT_CAPACITY_EXCEEDED', 'x', false))
    ).toMatchObject({ code: 'PROVIDER_CONTEXT_REJECTED', retryable: true })
    expect(mapRemoteTaskError(createEasyFillError('TOKEN_EXPIRED', 'x', false))).toMatchObject({
      code: 'AUTH_TOKEN_EXPIRED',
      retryable: false
    })
  })

  it('未命中的服务端码与传输层码原样直传', () => {
    for (const code of [
      'PROVIDER_TIMEOUT',
      'AUTH_REQUIRED',
      'TASK_INVALID_STATE',
      'TASK_NOT_FOUND',
      'FORBIDDEN',
      'INVALID_REQUEST',
      'BACKEND_TIMEOUT'
    ]) {
      const error = createEasyFillError(code, 'x', true)
      expect(mapRemoteTaskError(error)).toEqual(error)
    }
  })

  it('非结构化异常先收敛为统一错误信封再查表', () => {
    expect(mapRemoteTaskError(new Error('boom'))).toMatchObject({ code: 'INTERNAL_ERROR' })
  })
})

describe('task-api multipart 上传', () => {
  it('uploadTaskFiles：POST /api/tasks/{id}/files，FormData 按文件名组装 files 字段，载荷映射文件数', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'easyfill-task-api-'))
    tempDirs.push(dir)
    const firstPath = join(dir, '个人简历.docx')
    const secondPath = join(dir, '成绩单.pdf')
    await writeFile(firstPath, 'resume-bytes', 'utf8')
    await writeFile(secondPath, 'transcript-bytes', 'utf8')

    const { client, request } = stubClient([
      {
        task_id: 'remote-uuid-1',
        status: 'files_received',
        file_count: 2,
        files: [
          { file_name: '个人简历.docx', mime_type: 'a', size_bytes: 12, content_hash: HASH_64 },
          { file_name: '成绩单.pdf', mime_type: 'b', size_bytes: 16, content_hash: HASH_64 }
        ]
      }
    ])
    const uploaded = await createTaskApi({ client }).uploadTaskFiles({
      taskId: 'task-1',
      files: [
        {
          fileName: '个人简历.docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          absolutePath: firstPath
        },
        { fileName: '成绩单.pdf', mimeType: 'application/pdf', absolutePath: secondPath }
      ]
    })
    expect(uploaded).toEqual({ taskId: 'remote-uuid-1', status: 'files_received', fileCount: 2 })

    const [path, init] = request.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/tasks/task-1/files')
    expect(init.method).toBe('POST')
    // multipart 断言：body 为 FormData 且 files 字段携带真实文件字节与展示文件名。
    expect(init.body).toBeInstanceOf(FormData)
    const form = init.body as FormData
    const entries = form.getAll('files') as File[]
    expect(entries).toHaveLength(2)
    expect(entries.map((file) => file.name)).toEqual(['个人简历.docx', '成绩单.pdf'])
    expect(entries.map((file) => file.type)).toEqual([
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/pdf'
    ])
    await expect(entries[0].text()).resolves.toBe('resume-bytes')
    await expect(entries[1].text()).resolves.toBe('transcript-bytes')
  })
})
