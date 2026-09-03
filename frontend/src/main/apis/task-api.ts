import { readFile } from 'node:fs/promises'
import { createEasyFillError } from '@shared/errors'
import type { BackendClient } from '../services/backend-client/client'

// 任务域客户端封装【阶段 5 步骤 9】：六个生成链路端点（创建 / 整批上传 / 容量复核 /
// 生成触发 / 状态查询 / 取消）的传输封装。本步只交付封装函数——easyfill-service 的
// 调用点接入（mock|real 分叉推进生成链路）属步骤 10。
//
// 请求契约按计划步骤 4 冻结口径：创建请求体携带 client_task_id / task_type /
// file_set_hash 与可选 prompt 原文（服务端 SHA-256 后只落 prompt_hash，不存原文）；
// 上传走 multipart/form-data（files 字段），由 Main 读取任务目录内受控副本字节组装。
//
// 响应载荷：端点 DTO 由后端任务波次（步骤 4/8）冻结，本封装返回信封 data 的
// unknown——传输与信封语义在本步测试锁定，具体 DTO 的 Zod 解析随步骤 10 接线补齐。

/** 远端任务类型（对齐 remote_task.task_type：填表 / 生成）。 */
export type RemoteTaskType = 'form_fill' | 'generate'

/** 创建远程任务输入（客户端字段名；发送时映射为服务端 snake_case）。 */
export interface CreateRemoteTaskInput {
  /** 客户端任务 ID（幂等键之一，填 task-direct-N 本地任务 ID）。 */
  clientTaskId: string
  taskType: RemoteTaskType
  /** 文件集合指纹（幂等键之一：相同指纹重试命中同一 Analysis Version）。 */
  fileSetHash: string
  /** 任务提示词原文（仅生成任务必填；原文不落服务端任何表/日志）。 */
  prompt?: string
}

/** 上传文件条目：绝对路径只在 Main 进程内解析，Renderer 永不提供路径。 */
export interface TaskFileUploadEntry {
  fileName: string
  mimeType: string
  absolutePath: string
}

/** 任务域 API 对外形状。 */
export interface TaskApi {
  /** POST /api/tasks：创建远程任务并固定 Provider Binding。 */
  createTask(input: CreateRemoteTaskInput): Promise<unknown>
  /** POST /api/tasks/{id}/files：整批上传任务来源文件（multipart，任一失败整批拒绝）。 */
  uploadTaskFiles(request: { taskId: string; files: TaskFileUploadEntry[] }): Promise<unknown>
  /** POST /api/tasks/{id}/capacity-check：服务端基于适配后内容的容量复核。 */
  checkCapacity(taskId: string): Promise<unknown>
  /** POST /api/tasks/{id}/generate：触发生成（Markdown 产物经响应返回）。 */
  generate(taskId: string): Promise<unknown>
  /** GET /api/tasks/{id}：查询远端任务状态（进度页轮询消费）。 */
  getTaskStatus(taskId: string): Promise<unknown>
  /** POST /api/tasks/{id}/cancel：取消远端调用并触发临时文件清理。 */
  cancelTask(taskId: string): Promise<unknown>
}

export interface TaskApiOptions {
  client: BackendClient
}

/** 任务 ID 与路径拼接：仅接受任务域 ID 字符形态，杜绝路径注入。 */
function taskPath(taskId: string, suffix: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(taskId)) {
    throw createEasyFillError('INVALID_INPUT', '任务 ID 含非法字符', false)
  }
  return `/api/tasks/${taskId}${suffix}`
}

export function createTaskApi(options: TaskApiOptions): TaskApi {
  const { client } = options
  return {
    async createTask(input: CreateRemoteTaskInput): Promise<unknown> {
      return client.request('/api/tasks', {
        method: 'POST',
        body: JSON.stringify({
          client_task_id: input.clientTaskId,
          task_type: input.taskType,
          file_set_hash: input.fileSetHash,
          ...(input.prompt !== undefined ? { prompt: input.prompt } : {})
        })
      })
    },

    async uploadTaskFiles(request: {
      taskId: string
      files: TaskFileUploadEntry[]
    }): Promise<unknown> {
      // multipart 组装：由 Main 读取受控副本字节流；Content-Type 交由 fetch 生成
      // （含随机 boundary），手工设置会破坏分片格式。
      const form = new FormData()
      for (const file of request.files) {
        const bytes = await readFile(file.absolutePath)
        form.append(
          'files',
          new Blob([new Uint8Array(bytes)], { type: file.mimeType }),
          file.fileName
        )
      }
      return client.request(taskPath(request.taskId, '/files'), {
        method: 'POST',
        body: form
      })
    },

    async checkCapacity(taskId: string): Promise<unknown> {
      return client.request(taskPath(taskId, '/capacity-check'), { method: 'POST' })
    },

    async generate(taskId: string): Promise<unknown> {
      return client.request(taskPath(taskId, '/generate'), { method: 'POST' })
    },

    async getTaskStatus(taskId: string): Promise<unknown> {
      return client.request(taskPath(taskId, ''))
    },

    async cancelTask(taskId: string): Promise<unknown> {
      return client.request(taskPath(taskId, '/cancel'), { method: 'POST' })
    }
  }
}
