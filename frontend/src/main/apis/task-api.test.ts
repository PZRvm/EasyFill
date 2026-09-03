import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTaskApi } from './task-api'
import type { BackendClient } from '../services/backend-client/client'

// task-api 单元测试：六个生成链路端点的方法/路径映射、创建请求体的 snake_case 幂等键、
// multipart 上传的 FormData 组装与任务 ID 注入防御。BackendClient 用桩替换。

/** 记录请求参数的客户端桩（返回类型显式声明以通过 lint 边界检查）。 */
function stubClient(): { client: BackendClient; request: ReturnType<typeof vi.fn> } {
  const request = vi.fn().mockResolvedValue({ ok: true })
  return { client: { request } as unknown as BackendClient, request }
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
  it('createTask：POST /api/tasks，请求体携带 snake_case 幂等键与可选 prompt', async () => {
    const { client, request } = stubClient()
    const api = createTaskApi({ client })

    await api.createTask({
      clientTaskId: 'task-direct-1',
      taskType: 'generate',
      fileSetHash: 'sha256-fileset-1',
      prompt: '请生成项目摘要'
    })
    expect(request).toHaveBeenCalledWith('/api/tasks', {
      method: 'POST',
      body: JSON.stringify({
        client_task_id: 'task-direct-1',
        task_type: 'generate',
        file_set_hash: 'sha256-fileset-1',
        prompt: '请生成项目摘要'
      })
    })

    // prompt 缺省（填表任务）时键整体省略，不发空字符串。
    await api.createTask({
      clientTaskId: 'task-direct-2',
      taskType: 'form_fill',
      fileSetHash: 'sha256-fileset-2'
    })
    const body = JSON.parse(request.mock.calls[1]?.[1]?.body as string) as Record<string, unknown>
    expect(body).not.toHaveProperty('prompt')
    expect(body).toEqual({
      client_task_id: 'task-direct-2',
      task_type: 'form_fill',
      file_set_hash: 'sha256-fileset-2'
    })
  })

  it('capacity-check / generate / status / cancel：方法与路径一一对应', async () => {
    const { client, request } = stubClient()
    const api = createTaskApi({ client })

    await api.checkCapacity('task-1')
    await api.generate('task-1')
    await api.getTaskStatus('task-1')
    await api.cancelTask('task-1')

    expect(request.mock.calls.map(([path, init]) => [path, init?.method])).toEqual([
      ['/api/tasks/task-1/capacity-check', 'POST'],
      ['/api/tasks/task-1/generate', 'POST'],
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

describe('task-api multipart 上传', () => {
  it('uploadTaskFiles：POST /api/tasks/{id}/files，FormData 按文件名组装 files 字段', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'easyfill-task-api-'))
    tempDirs.push(dir)
    const firstPath = join(dir, '个人简历.docx')
    const secondPath = join(dir, '成绩单.pdf')
    await writeFile(firstPath, 'resume-bytes', 'utf8')
    await writeFile(secondPath, 'transcript-bytes', 'utf8')

    const { client, request } = stubClient()
    await createTaskApi({ client }).uploadTaskFiles({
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
