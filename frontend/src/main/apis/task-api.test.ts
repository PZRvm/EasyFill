import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEasyFillError } from '@shared/errors'
import {
  createTaskApi,
  mapRemoteTaskError,
  type ResumeTaskRequest,
  type TriggerAnalysisRequest,
  type TriggerFieldDraftRequest
} from './task-api'
import type { BackendClient } from '../services/backend-client/client'

// task-api 单元测试【阶段 5 步骤 9 传输封装 / 步骤 10 契约对表与映射层】：
// 五个生成链路端点的方法/路径映射、创建/触发请求体的冻结键形（snake_case 幂等键、
// prompt 原文重提交）、multipart 上传的 FormData 组装、任务 ID 注入防御，
// 以及映射层核心断言：服务端错误码 → 客户端错误码。BackendClient 用桩替换。
// SSE 流式改造批次（步骤 8）：旧同步 generate 已删除——202 受理断言统一收敛在
// triggerGeneration（载荷不含 markdown，产物正文经 SSE 事件流推送）。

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
      status: 'created',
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

describe('task-api triggerGeneration（SSE 流式改造批次 202 受理）', () => {
  it('POST /api/tasks/{id}/generate，202 载荷经冻结 schema 校验并映射为 camelCase（不含 markdown 正文）', async () => {
    const { client, request } = stubClient([
      {
        task_id: 'remote-uuid-1',
        status: 'generating',
        stream_path: '/api/tasks/remote-uuid-1/events',
        analysis_version: 3
      }
    ])
    const api = createTaskApi({ client })

    const accepted = await api.triggerGeneration({ taskId: 'task-1', prompt: '生成项目周报' })

    const [path, init] = request.mock.calls[0] as unknown as [
      string,
      { method?: string; body?: string }
    ]
    expect(path).toBe('/api/tasks/task-1/generate')
    expect(init.method).toBe('POST')
    // 与既有 generate 同形：服务端不存 prompt 原文，触发必须重新提交。
    expect(JSON.parse(init.body as string)).toEqual({ prompt: '生成项目周报' })
    expect(accepted).toEqual({
      taskId: 'remote-uuid-1',
      status: 'generating',
      streamPath: '/api/tasks/remote-uuid-1/events',
      analysisVersion: 3
    })
  })

  it('202 载荷违背冻结契约（缺 stream_path / status 非 generating）：Zod 校验拒绝，不产出半映射结果', async () => {
    const missingPath = { task_id: 'remote-uuid-1', status: 'generating', analysis_version: 1 }
    const wrongStatus = {
      task_id: 'remote-uuid-1',
      status: 'completed',
      stream_path: '/api/tasks/remote-uuid-1/events',
      analysis_version: 1
    }
    for (const payload of [missingPath, wrongStatus]) {
      const { client } = stubClient([payload])
      await expect(
        createTaskApi({ client }).triggerGeneration({ taskId: 'task-1', prompt: 'p' })
      ).rejects.toBeInstanceOf(Error)
    }
  })

  it('任务 ID 含路径注入字符：在发起请求前即被拒绝（与既有方法同一守卫）', async () => {
    const { client, request } = stubClient()
    await expect(
      createTaskApi({ client }).triggerGeneration({ taskId: '../events', prompt: 'p' })
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', retryable: false })
    expect(request).not.toHaveBeenCalled()
  })
})

describe('task-api 错误码映射（mapRemoteTaskError）', () => {
  it('PROVIDER_INVALID_OUTPUT 直传【2026-09-06】：码不映射为生成码，message/details/retryable 原样保留', () => {
    const mapped = mapRemoteTaskError(
      createEasyFillError('PROVIDER_INVALID_OUTPUT', '模型输出未通过校验，可重试', true, {
        reason: 'value_not_number',
        field_id: 'f-1'
      })
    )
    expect(mapped).toMatchObject({
      code: 'PROVIDER_INVALID_OUTPUT',
      retryable: true,
      message: '模型输出未通过校验，可重试'
    })
    expect(mapped.details).toEqual({ reason: 'value_not_number', field_id: 'f-1' })
  })

  it('FILE_* / 输入一致性码归一为客户端来源读取失败码（retryable 对齐客户端语义表）', () => {
    for (const code of ['FILE_UNSUPPORTED', 'FILE_UNREADABLE', 'CONTEXT_CHECK_FAILED']) {
      expect(mapRemoteTaskError(createEasyFillError(code, 'x', false))).toMatchObject({
        code: 'TASK_FILE_READ_FAILED',
        retryable: true
      })
    }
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

// ===== 阶段 6 填表分析（triggerAnalysis / analysis_result 恢复通道） ================
// 断言口径：请求体 snake_case 冻结键形（可选键缺省省略、双端冻结常量原样提交）、
// 202 受理载荷复用冻结 schema、analysis_result 五类来源定位的 snake → camel 映射、
// analyze 受理层错误码的归一/直传。既有用例零改动（仅追加）。

/** 最小合法触发请求（prompt 缺省形态；可选键全部省略；以请求类型注解保持字面量收窄）。 */
const MINIMAL_ANALYZE_REQUEST: TriggerAnalysisRequest = {
  taskId: 'task-1',
  formSchema: {
    taskId: 'task-1',
    workbookName: '申请表.xlsx',
    fields: [
      {
        id: 'f-name',
        label: '姓名',
        sheet: 'Sheet1',
        targetRange: 'C4',
        dataType: 'string',
        required: true,
        generative: false
      }
    ],
    unrecognizedRegions: []
  },
  targetFileName: '申请表.xlsx',
  sources: [{ sourceId: 'src-1', fileName: '个人简历.docx' }]
}

describe('task-api triggerAnalysis（阶段 6 填表分析 202 受理）', () => {
  it('POST /api/tasks/{id}/analyze，请求体按 snake_case 冻结键形组装，202 载荷映射为 camelCase', async () => {
    const { client, request } = stubClient([
      {
        task_id: 'remote-uuid-1',
        status: 'analyzing',
        stream_path: '/api/tasks/remote-uuid-1/events',
        analysis_version: 2
      }
    ])
    const api = createTaskApi({ client })

    const accepted = await api.triggerAnalysis({
      taskId: 'task-1',
      formSchema: {
        taskId: 'task-1',
        workbookName: '申请表.xlsx',
        fields: [
          {
            id: 'f-name',
            label: '姓名',
            semanticType: 'name',
            sheet: 'Sheet1',
            targetRange: 'C4',
            dataType: 'string',
            required: true,
            maxLength: 20,
            format: 'text',
            existingValue: '张三',
            generative: false
          },
          {
            id: 'f-remark',
            label: '备注',
            sheet: 'Sheet1',
            targetRange: 'C5',
            dataType: 'string',
            required: false,
            generative: true
          }
        ],
        unrecognizedRegions: [{ sheet: 'Sheet2', range: 'A1:B2', reason: '合并单元格无法定位' }]
      },
      targetFileName: '申请表.xlsx',
      sources: [
        { sourceId: 'src-1', fileName: '个人简历.docx' },
        { sourceId: 'src-2', fileName: '成绩单.pdf' }
      ],
      prompt: '按最新材料优先'
    })

    const [path, init] = request.mock.calls[0] as unknown as [
      string,
      { method?: string; body?: string }
    ]
    expect(path).toBe('/api/tasks/task-1/analyze')
    expect(init.method).toBe('POST')
    // 冻结请求体：form_schema 嵌套 snake_case（可选键缺省时整体省略）、
    // 双端冻结常量 schema_version / output_schema_version 原样提交。
    expect(JSON.parse(init.body as string)).toEqual({
      form_schema: {
        workbook_name: '申请表.xlsx',
        schema_version: 'form-schema-v1',
        fields: [
          {
            id: 'f-name',
            label: '姓名',
            semantic_type: 'name',
            sheet: 'Sheet1',
            target_range: 'C4',
            data_type: 'string',
            required: true,
            max_length: 20,
            format: 'text',
            existing_value: '张三',
            generative: false
          },
          {
            id: 'f-remark',
            label: '备注',
            sheet: 'Sheet1',
            target_range: 'C5',
            data_type: 'string',
            required: false,
            generative: true
          }
        ],
        unrecognized_regions: [{ sheet: 'Sheet2', range: 'A1:B2', reason: '合并单元格无法定位' }]
      },
      target_file_name: '申请表.xlsx',
      sources: [
        { source_id: 'src-1', file_name: '个人简历.docx' },
        { source_id: 'src-2', file_name: '成绩单.pdf' }
      ],
      prompt: '按最新材料优先',
      output_schema_version: 'analysis-output-v1'
    })
    expect(accepted).toEqual({
      taskId: 'remote-uuid-1',
      status: 'analyzing',
      streamPath: '/api/tasks/remote-uuid-1/events',
      analysisVersion: 2
    })
  })

  it('prompt 缺省或空字符串时键整体省略（服务端选填语义），可选字段键不进 JSON', async () => {
    const accepted = {
      task_id: 'remote-uuid-1',
      status: 'analyzing',
      stream_path: '/api/tasks/remote-uuid-1/events',
      analysis_version: 1
    }
    const { client, request } = stubClient([accepted, accepted])
    const api = createTaskApi({ client })

    await api.triggerAnalysis(MINIMAL_ANALYZE_REQUEST)
    await api.triggerAnalysis({ ...MINIMAL_ANALYZE_REQUEST, prompt: '' })

    const first = JSON.parse(request.mock.calls[0]?.[1]?.body as string) as Record<string, unknown>
    const second = JSON.parse(request.mock.calls[1]?.[1]?.body as string) as Record<string, unknown>
    for (const body of [first, second]) {
      expect(body).not.toHaveProperty('prompt')
    }
    // 最小形态锁定：可选字段键（semantic_type 等）缺省时整体省略。
    expect(first).toEqual({
      form_schema: {
        workbook_name: '申请表.xlsx',
        schema_version: 'form-schema-v1',
        fields: [
          {
            id: 'f-name',
            label: '姓名',
            sheet: 'Sheet1',
            target_range: 'C4',
            data_type: 'string',
            required: true,
            generative: false
          }
        ],
        unrecognized_regions: []
      },
      target_file_name: '申请表.xlsx',
      sources: [{ source_id: 'src-1', file_name: '个人简历.docx' }],
      output_schema_version: 'analysis-output-v1'
    })
    expect(second).toEqual(first)
  })

  it('202 载荷违背冻结契约（status 非 analyzing / 缺 stream_path）：Zod 校验拒绝', async () => {
    const wrongStatus = {
      task_id: 'remote-uuid-1',
      status: 'analyzed',
      stream_path: '/api/tasks/remote-uuid-1/events',
      analysis_version: 1
    }
    const missingPath = { task_id: 'remote-uuid-1', status: 'analyzing', analysis_version: 1 }
    for (const payload of [wrongStatus, missingPath]) {
      const { client } = stubClient([payload])
      await expect(
        createTaskApi({ client }).triggerAnalysis(MINIMAL_ANALYZE_REQUEST)
      ).rejects.toBeInstanceOf(Error)
    }
  })

  it('任务 ID 含路径注入字符：在发起请求前即被拒绝（与既有方法同一守卫）', async () => {
    const { client, request } = stubClient()
    await expect(
      createTaskApi({ client }).triggerAnalysis({
        ...MINIMAL_ANALYZE_REQUEST,
        taskId: '../analyze'
      })
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', retryable: false })
    expect(request).not.toHaveBeenCalled()
  })
})

describe('task-api getTaskStatus analysis_result（阶段 6 恢复通道）', () => {
  /** 无 analysis_result 的基础状态载荷（与既有用例同形状，form_fill 任务）。 */
  const baseStatus = {
    task_id: 'remote-uuid-1',
    client_task_id: 'task-direct-1',
    status: 'analyzed',
    task_type: 'form_fill',
    analysis_version: 3,
    error_code: null,
    prompt_hash: null,
    file_set_hash: HASH_64,
    provider_binding: BINDING_PAYLOAD,
    created_at: '2026-09-04T10:00:00',
    updated_at: '2026-09-04T10:05:00'
  }

  /** 含五类来源定位（pdf 页码 / xlsx sheet+range / docx 章节 / txt 行区间 / 图片 bbox）
   *  的决策载荷：同时覆盖 null（proposed_value/reason/sources）收敛为缺省的形态。 */
  const analysisResultPayload = {
    task_id: 'remote-uuid-1',
    status: 'analyzed',
    analysis_version: 3,
    fields: [
      {
        field_id: 'f-pdf',
        label: '证书编号',
        required: true,
        status: 'Confirmed',
        proposed_value: 'CERT-001',
        reason: null,
        candidates: [],
        sources: [
          {
            source_id: 'src-pdf',
            file_name: '证书.pdf',
            location: { page: 2 },
            excerpt: '证书编号：CERT-001'
          }
        ],
        user_modified: false,
        requires_review: false
      },
      {
        field_id: 'f-xlsx',
        label: '联系电话',
        required: true,
        status: 'Conflict',
        proposed_value: null,
        reason: '两份材料号码不一致',
        candidates: [
          {
            value: '13800000000',
            sources: [
              {
                source_id: 'src-xlsx',
                file_name: '通讯录.xlsx',
                location: { sheet: '联系人', range: 'B2:C4' }
              }
            ],
            confidence: 0.9
          },
          {
            value: '13900000000',
            sources: [{ source_id: 'src-xlsx', file_name: '通讯录.xlsx' }]
          }
        ],
        alternatives: [
          {
            value: '13800000000',
            sources: [{ source_id: 'src-xlsx', file_name: '通讯录.xlsx' }]
          },
          {
            value: '13900000000',
            sources: [{ source_id: 'src-xlsx', file_name: '通讯录.xlsx' }]
          }
        ],
        sources: null,
        user_modified: false,
        requires_review: true
      },
      {
        field_id: 'f-docx',
        label: '毕业院校',
        required: true,
        status: 'Inferred',
        proposed_value: '上海第二工业大学',
        reason: '简历教育经历节推断',
        candidates: [],
        sources: [
          {
            source_id: 'src-docx',
            file_name: '个人简历.docx',
            location: { section: '教育经历', paragraph: 2 }
          }
        ],
        user_modified: false,
        requires_review: true
      },
      {
        field_id: 'f-txt',
        label: '绩点',
        required: false,
        status: 'Confirmed',
        proposed_value: '3.6',
        reason: '成绩说明原文摘录',
        candidates: [],
        sources: [
          {
            source_id: 'src-txt',
            file_name: '成绩说明.txt',
            location: { line_start: 10, line_end: 42 }
          }
        ],
        user_modified: false,
        requires_review: false
      },
      {
        field_id: 'f-img',
        label: '获奖等级',
        required: false,
        status: 'Confirmed',
        proposed_value: '金牌',
        reason: '奖牌图片识别',
        candidates: [],
        sources: [
          {
            source_id: 'src-img',
            file_name: '奖牌.png',
            location: { bbox: [0.1, 0.2, 0.5, 0.9] }
          }
        ],
        user_modified: false,
        requires_review: false
      },
      {
        field_id: 'f-missing',
        label: '紧急联系人',
        required: false,
        status: 'Missing',
        proposed_value: null,
        reason: '所有来源均未提及',
        candidates: [],
        sources: null,
        user_modified: false,
        requires_review: true
      }
    ]
  }

  it('含 analysis_result：决策映射为客户端 FieldDecision 形状，五类定位改名正确、null 收敛为缺省', async () => {
    const { client } = stubClient([{ ...baseStatus, analysis_result: analysisResultPayload }])
    const status = await createTaskApi({ client }).getTaskStatus('task-1')

    expect(status.analysisResult).toEqual({
      taskId: 'remote-uuid-1',
      status: 'analyzed',
      analysisVersion: 3,
      fields: [
        {
          fieldId: 'f-pdf',
          label: '证书编号',
          required: true,
          status: 'Confirmed',
          proposedValue: 'CERT-001',
          // Confirmed 的 proposed_value 提升为终值（审核页必填非空门禁依赖）
          finalValue: 'CERT-001',
          candidates: [],
          sources: [
            {
              sourceId: 'src-pdf',
              fileName: '证书.pdf',
              location: { page: 2 },
              excerpt: '证书编号：CERT-001'
            }
          ],
          userModified: false,
          requiresReview: false
        },
        {
          fieldId: 'f-xlsx',
          label: '联系电话',
          required: true,
          status: 'Conflict',
          reason: '两份材料号码不一致',
          candidates: [
            {
              value: '13800000000',
              sources: [
                {
                  sourceId: 'src-xlsx',
                  fileName: '通讯录.xlsx',
                  location: { sheet: '联系人', range: 'B2:C4' }
                }
              ],
              confidence: 0.9
            },
            {
              value: '13900000000',
              sources: [{ sourceId: 'src-xlsx', fileName: '通讯录.xlsx' }]
            }
          ],
          alternatives: [
            {
              value: '13800000000',
              sources: [{ sourceId: 'src-xlsx', fileName: '通讯录.xlsx' }]
            },
            {
              value: '13900000000',
              sources: [{ sourceId: 'src-xlsx', fileName: '通讯录.xlsx' }]
            }
          ],
          userModified: false,
          requiresReview: true
        },
        {
          fieldId: 'f-docx',
          label: '毕业院校',
          required: true,
          status: 'Inferred',
          proposedValue: '上海第二工业大学',
          reason: '简历教育经历节推断',
          candidates: [],
          sources: [
            {
              sourceId: 'src-docx',
              fileName: '个人简历.docx',
              location: { section: '教育经历', paragraph: 2 }
            }
          ],
          userModified: false,
          requiresReview: true
        },
        {
          fieldId: 'f-txt',
          label: '绩点',
          required: false,
          status: 'Confirmed',
          proposedValue: '3.6',
          finalValue: '3.6',
          reason: '成绩说明原文摘录',
          candidates: [],
          sources: [
            {
              sourceId: 'src-txt',
              fileName: '成绩说明.txt',
              location: { lineStart: 10, lineEnd: 42 }
            }
          ],
          userModified: false,
          requiresReview: false
        },
        {
          fieldId: 'f-img',
          label: '获奖等级',
          required: false,
          status: 'Confirmed',
          proposedValue: '金牌',
          finalValue: '金牌',
          reason: '奖牌图片识别',
          candidates: [],
          sources: [
            {
              sourceId: 'src-img',
              fileName: '奖牌.png',
              location: { bbox: [0.1, 0.2, 0.5, 0.9] }
            }
          ],
          userModified: false,
          requiresReview: false
        },
        {
          fieldId: 'f-missing',
          label: '紧急联系人',
          required: false,
          status: 'Missing',
          reason: '所有来源均未提及',
          candidates: [],
          userModified: false,
          requiresReview: true
        }
      ]
    })
    // txt 行定位改名断言：snake 键不得残留在映射产物上。
    const txtLocation = status.analysisResult?.fields[3]?.sources?.[0]?.location
    expect(Object.keys(txtLocation ?? {})).toEqual(['lineStart', 'lineEnd'])
  })

  it('无 analysis_result：既有形状零破坏，analysisResult 为 undefined', async () => {
    const { client } = stubClient([baseStatus])
    const status = await createTaskApi({ client }).getTaskStatus('task-1')

    expect(status).toEqual({
      taskId: 'remote-uuid-1',
      status: 'analyzed',
      taskType: 'form_fill',
      analysisVersion: 3,
      errorCode: null,
      providerBinding: {
        providerId: 'mock',
        modelId: 'easyfill-direct-mock-v1',
        adapterVersion: '1.0.0',
        capabilityVersion: 'direct-context-v1'
      }
    })
    expect(status.analysisResult).toBeUndefined()
  })

  it('analysis_result 违背冻结契约（fields 为空）：Zod 校验拒绝，不产出半映射结果', async () => {
    const { client } = stubClient([
      {
        ...baseStatus,
        analysis_result: {
          task_id: 'remote-uuid-1',
          status: 'analyzed',
          analysis_version: 3,
          fields: []
        }
      }
    ])
    await expect(createTaskApi({ client }).getTaskStatus('task-1')).rejects.toBeInstanceOf(Error)
  })
})

describe('task-api 阶段 6 analyze 错误码映射', () => {
  it('TARGET_FILE_REQUIRED / SOURCE_FILE_REQUIRED 归一为来源读取失败族（retryable）', () => {
    for (const code of ['TARGET_FILE_REQUIRED', 'SOURCE_FILE_REQUIRED']) {
      expect(mapRemoteTaskError(createEasyFillError(code, 'x', false))).toMatchObject({
        code: 'TASK_FILE_READ_FAILED',
        retryable: true
      })
    }
  })

  it('FORM_SCHEMA_INVALID 不入映射表：原码直传（客户端本地构建产物缺陷，语义清晰）', () => {
    const error = createEasyFillError('FORM_SCHEMA_INVALID', '表单结构非法', false)
    expect(mapRemoteTaskError(error)).toEqual(error)
  })
})

// ===== 风险字段 AI 草稿（triggerFieldDraft 202 受理） ============================
// 断言口径：multipart 双域形状（files 多文件部件 + request 表单域＝冻结 JSON 串、
// 可选约束缺省整体省略）、202 受理载荷经冻结 schema 映射为 camelCase 回执（幂等
// 重复触发回执一致）、违背冻结契约拒绝、失败信封穿透与错误码既有行覆盖、
// 任务 ID 注入守卫。既有用例零改动（仅追加）。

describe('task-api triggerFieldDraft（风险字段 AI 草稿 202 受理）', () => {
  /** 全量声明约束的触发输入工厂（files 由用例注入真实临时文件）。 */
  const buildInput = (files: TriggerFieldDraftRequest['files']): TriggerFieldDraftRequest => ({
    taskId: 'task-1',
    files,
    request: {
      fieldId: 'f-remark',
      maxLength: 300,
      dataType: 'string',
      generative: true
    }
  })

  /** 与后端 FieldDraftAcceptedData 冻结形状一致的 202 受理载荷（同字段幂等口径）。 */
  const acceptedPayload = {
    task_id: 'remote-uuid-1',
    field_id: 'f-remark',
    request_id: 'req-uuid-1',
    stream_path: '/api/tasks/remote-uuid-1/events'
  }

  it('POST /api/tasks/{id}/field-draft，multipart 携带 files 部件 + request JSON 串，202 载荷映射为 camelCase 回执，幂等重复触发回执一致', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'easyfill-task-api-draft-'))
    tempDirs.push(dir)
    const firstPath = join(dir, '个人简历.docx')
    const secondPath = join(dir, '成绩单.pdf')
    await writeFile(firstPath, 'resume-bytes', 'utf8')
    await writeFile(secondPath, 'transcript-bytes', 'utf8')
    const files: TriggerFieldDraftRequest['files'] = [
      {
        fileName: '个人简历.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        absolutePath: firstPath
      },
      { fileName: '成绩单.pdf', mimeType: 'application/pdf', absolutePath: secondPath }
    ]

    // 同字段在跑时服务端幂等返回同一载荷：桩按调用次序回放两份相同响应。
    const { client, request } = stubClient([acceptedPayload, acceptedPayload])
    const api = createTaskApi({ client })

    const accepted = await api.triggerFieldDraft(buildInput(files))

    const [path, init] = request.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/tasks/task-1/field-draft')
    expect(init.method).toBe('POST')
    // multipart 双域断言：files 为多文件部件（真实字节 + 展示文件名），request 为
    // 冻结 JSON 串（snake_case 键、可选约束全就位，键序与实现组装一致）。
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
    expect(form.get('request')).toBe(
      JSON.stringify({
        field_id: 'f-remark',
        max_length: 300,
        data_type: 'string',
        generative: true
      })
    )
    // 202 回执映射：受理载荷不含正文，camelCase 三键即触发侧全部事实
    // （requestId 供草稿泵绑定流防错接，streamPath 直交 openEventStream）。
    expect(accepted).toEqual({
      fieldId: 'f-remark',
      requestId: 'req-uuid-1',
      streamPath: '/api/tasks/remote-uuid-1/events'
    })

    // 幂等重复触发：服务端同载荷 → 客户端回执逐键一致（不做二次加工）。
    await expect(api.triggerFieldDraft(buildInput(files))).resolves.toEqual(accepted)
  })

  it('可选约束缺省时 request 域仅携带 field_id（服务端 extra=forbid，多余键不得上送）', async () => {
    const { client, request } = stubClient([acceptedPayload])
    await createTaskApi({ client }).triggerFieldDraft({
      taskId: 'task-1',
      files: [],
      request: { fieldId: 'f-remark' }
    })

    const init = request.mock.calls[0]?.[1] as RequestInit
    const form = init.body as FormData
    expect(form.getAll('files')).toHaveLength(0)
    // 最小形态锁定：max_length/data_type/generative 缺省时键整体省略。
    expect(form.get('request')).toBe(JSON.stringify({ field_id: 'f-remark' }))
  })

  it('202 载荷违背冻结契约（缺 stream_path / 缺 request_id / 多余 status 键）：Zod 校验拒绝，不产出半映射回执', async () => {
    const missingPath = {
      task_id: 'remote-uuid-1',
      field_id: 'f-remark',
      request_id: 'req-uuid-1'
    }
    const missingRequestId = {
      task_id: 'remote-uuid-1',
      field_id: 'f-remark',
      stream_path: '/api/tasks/remote-uuid-1/events'
    }
    // field-draft 受理载荷无 status 字段（与 generate/analyze 受理不同型），多余键按 strict 拒绝。
    const extraKey = { ...acceptedPayload, status: 'generating' }
    for (const payload of [missingPath, missingRequestId, extraKey]) {
      const { client } = stubClient([payload])
      await expect(
        createTaskApi({ client }).triggerFieldDraft({
          taskId: 'task-1',
          files: [],
          request: { fieldId: 'f-remark' }
        })
      ).rejects.toBeInstanceOf(Error)
    }
  })

  it('失败信封：客户端抛出的 409 仲裁错误原样穿透（码归一在服务层 mapRemoteTaskError）', async () => {
    const request = vi.fn().mockRejectedValue(
      createEasyFillError('TASK_INVALID_STATE', '另一字段草稿生成中，请稍后重试', false, {
        reason: 'field_draft_in_progress'
      })
    )
    await expect(
      createTaskApi({ client: { request } as unknown as BackendClient }).triggerFieldDraft({
        taskId: 'task-1',
        files: [],
        request: { fieldId: 'f-remark' }
      })
    ).rejects.toMatchObject({
      code: 'TASK_INVALID_STATE',
      retryable: false,
      details: { reason: 'field_draft_in_progress' }
    })
  })

  it('任务 ID 含路径注入字符：在发起请求前即被拒绝（与既有方法同一守卫）', async () => {
    const { client, request } = stubClient()
    await expect(
      createTaskApi({ client }).triggerFieldDraft({
        taskId: '../field-draft',
        files: [],
        request: { fieldId: 'f-remark' }
      })
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', retryable: false })
    expect(request).not.toHaveBeenCalled()
  })
})

describe('task-api field-draft 失败信封错误码映射（既有行覆盖确认）', () => {
  it('409 TASK_INVALID_STATE（field_draft_in_progress）：原码与 details 直传（异字段并发仲裁口径）', () => {
    const error = createEasyFillError('TASK_INVALID_STATE', '另一字段草稿生成中', false, {
      reason: 'field_draft_in_progress'
    })
    expect(mapRemoteTaskError(error)).toEqual(error)
  })

  it('FILE_UNSUPPORTED（file_count_exceeded）：命中既有行归一来源读取失败族，服务端文案保留', () => {
    const mapped = mapRemoteTaskError(
      createEasyFillError('FILE_UNSUPPORTED', '来源文件数量超出单次请求上限', false, {
        reason: 'file_count_exceeded',
        max_files: 8,
        file_count: 9
      })
    )
    expect(mapped).toMatchObject({ code: 'TASK_FILE_READ_FAILED', retryable: true })
    expect(mapped.message).toBe('来源文件数量超出单次请求上限')
    expect(mapped.details).toEqual({ reason: 'file_count_exceeded', max_files: 8, file_count: 9 })
  })

  it('PROVIDER_TIMEOUT / PROVIDER_INVALID_OUTPUT：直传原码（草稿执行段错误经 SSE error 事件推送）', () => {
    for (const retryable of [true, false]) {
      const error = createEasyFillError('PROVIDER_TIMEOUT', '模型调用超时', retryable)
      expect(mapRemoteTaskError(error)).toEqual(error)
    }
    const outputInvalid = createEasyFillError('PROVIDER_INVALID_OUTPUT', '模型输出未过校验', true)
    expect(mapRemoteTaskError(outputInvalid)).toEqual(outputInvalid)
  })
})

// ===== 阶段 7 人工审核收口（resumeTask 200 同步受理） ==========================
// 断言口径：请求体 snake_case 冻结键形（fields 最小字段集——不上送 sources/prompt/
// label 等展示事实、final_value 缺省整体省略、output 产物事实上送）、200 载荷经
// 冻结 schema 映射为 camelCase、409/400 失败信封直传（登记口径见 task-api 注释区）。
// 既有用例零改动（仅追加）。

describe('task-api resumeTask（阶段 7 人工审核确认 200 收口）', () => {
  /** 覆盖四值动作枚举的标准上送输入（无终值/带终值/人工修改/留空各一）。 */
  const RESUME_REQUEST: ResumeTaskRequest = {
    analysisVersion: 3,
    fields: [
      { fieldId: 'f-name', action: 'accept', userModified: false },
      {
        fieldId: 'f-phone',
        action: 'select_candidate',
        finalValue: '13800000000',
        userModified: false
      },
      {
        fieldId: 'f-mail',
        action: 'manual_input',
        finalValue: 'zhang@example.com',
        userModified: true
      },
      { fieldId: 'f-remark', action: 'keep_empty', userModified: false }
    ],
    output: { fileName: '申请表_已填写.xlsx', contentHash: HASH_64 }
  }

  it('POST /api/tasks/{id}/resume，请求体按 snake_case 冻结键形组装（fields 最小字段集 + output 事实），200 载荷映射为 camelCase', async () => {
    const { client, request } = stubClient([
      { task_id: 'remote-uuid-1', status: 'completed', analysis_version: 3 }
    ])
    const api = createTaskApi({ client })

    const accepted = await api.resumeTask('task-1', RESUME_REQUEST)

    const [path, init] = request.mock.calls[0] as unknown as [
      string,
      { method?: string; body?: string }
    ]
    expect(path).toBe('/api/tasks/task-1/resume')
    expect(init.method).toBe('POST')
    const body = JSON.parse(init.body as string) as Record<string, unknown>
    // 冻结请求体：analysis_version 顶层复核键 + fields 最小字段集（final_value 缺省
    // 整体省略，keep_empty 不发空串）+ output 产物事实（文件名 + 内容指纹）。
    expect(body).toEqual({
      analysis_version: 3,
      fields: [
        { field_id: 'f-name', action: 'accept', user_modified: false },
        {
          field_id: 'f-phone',
          action: 'select_candidate',
          final_value: '13800000000',
          user_modified: false
        },
        {
          field_id: 'f-mail',
          action: 'manual_input',
          final_value: 'zhang@example.com',
          user_modified: true
        },
        { field_id: 'f-remark', action: 'keep_empty', user_modified: false }
      ],
      output: { file_name: '申请表_已填写.xlsx', content_hash: HASH_64 }
    })
    // 载荷最小化负向断言：不上送展示事实与来源/提示词（服务端从 analyzed 检查点自取）。
    expect(body).not.toHaveProperty('prompt')
    for (const field of body.fields as Record<string, unknown>[]) {
      expect(field).not.toHaveProperty('sources')
      expect(field).not.toHaveProperty('prompt')
      expect(field).not.toHaveProperty('label')
      expect(field).not.toHaveProperty('candidates')
    }
    // 200 收口载荷：status 冻结字面量 completed，三键映射为 camelCase。
    expect(accepted).toEqual({
      taskId: 'remote-uuid-1',
      status: 'completed',
      analysisVersion: 3
    })
  })

  it('200 载荷违背冻结契约（status 非 completed / 缺 analysis_version）：Zod 校验拒绝，不产出半映射结果', async () => {
    const wrongStatus = { task_id: 'remote-uuid-1', status: 'generating', analysis_version: 3 }
    const missingVersion = { task_id: 'remote-uuid-1', status: 'completed' }
    for (const payload of [wrongStatus, missingVersion]) {
      const { client } = stubClient([payload])
      await expect(
        createTaskApi({ client }).resumeTask('task-1', RESUME_REQUEST)
      ).rejects.toBeInstanceOf(Error)
    }
  })

  it('失败信封：409 TASK_INVALID_STATE（版本不一致）原样穿透，服务端 message 与 details 保留（页面直接展示）', async () => {
    const request = vi.fn().mockRejectedValue(
      createEasyFillError('TASK_INVALID_STATE', '分析版本不一致，请重新进入审核', false, {
        current_version: 2
      })
    )
    await expect(
      createTaskApi({ client: { request } as unknown as BackendClient }).resumeTask(
        'task-1',
        RESUME_REQUEST
      )
    ).rejects.toMatchObject({
      code: 'TASK_INVALID_STATE',
      retryable: false,
      message: '分析版本不一致，请重新进入审核',
      details: { current_version: 2 }
    })
  })

  it('失败信封：400 INVALID_REQUEST（fields_mismatch）原样穿透（直传口径，无映射行）', async () => {
    const request = vi.fn().mockRejectedValue(
      createEasyFillError('INVALID_REQUEST', '上送字段与分析检查点不一致', false, {
        reason: 'fields_mismatch'
      })
    )
    await expect(
      createTaskApi({ client: { request } as unknown as BackendClient }).resumeTask(
        'task-1',
        RESUME_REQUEST
      )
    ).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      retryable: false,
      message: '上送字段与分析检查点不一致',
      details: { reason: 'fields_mismatch' }
    })
  })

  it('任务 ID 含路径注入字符：在发起请求前即被拒绝（与既有方法同一守卫）', async () => {
    const { client, request } = stubClient()
    await expect(
      createTaskApi({ client }).resumeTask('../resume', RESUME_REQUEST)
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', retryable: false })
    expect(request).not.toHaveBeenCalled()
  })
})

describe('task-api 阶段 7 resume 失败信封错误码映射（直传口径确认）', () => {
  it('409 TASK_INVALID_STATE / 400 INVALID_REQUEST（fields_mismatch）：未命中映射表，原码与 details 直传', () => {
    const stateError = createEasyFillError('TASK_INVALID_STATE', '任务状态不允许恢复', false)
    expect(mapRemoteTaskError(stateError)).toEqual(stateError)
    const mismatch = createEasyFillError('INVALID_REQUEST', '字段集合不一致', false, {
      reason: 'fields_mismatch'
    })
    expect(mapRemoteTaskError(mismatch)).toEqual(mismatch)
  })
})
