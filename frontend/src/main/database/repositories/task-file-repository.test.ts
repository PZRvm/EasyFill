import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { nowStoredTime } from '../index'
import { initialSchemaMigration } from '../migrations/001-initial-schema'
import { runMigrations } from '../migrations/migrator'
import {
  deleteTaskFile,
  getTaskFiles,
  getTaskFilePathRef,
  insertTaskFile,
  listSourceFileIds,
  updateTaskFile
} from './task-file-repository'
import type { TaskFile } from '@shared/contracts/task'

// task_file 仓储测试：内存库 + 外键开启，绝不触碰真实用户数据目录。
// fill_task 行由测试直接写入（任务聚合仓储属于其他模块，此处只满足外键）。

let db: Database.Database

beforeEach(() => {
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db, [initialSchemaMigration])
})

afterEach(() => {
  db.close()
})

/** 写入最小 fill_task 行以满足 task_file 的外键约束。 */
function insertTaskRow(taskId: string): void {
  const now = nowStoredTime()
  db.prepare(
    `INSERT INTO fill_task (id, owner_local_id, name, status, active_analysis_version,
       created_at, updated_at)
     VALUES (?, ?, ?, 'draft', NULL, ?, ?)`
  ).run(taskId, 'user-mock-001', '测试任务', now, now)
}

const TARGET_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

function makeTarget(taskId: string): TaskFile {
  return {
    id: 'file-target-1',
    taskId,
    role: 'target_workbook',
    fileName: '目标表.xlsx',
    extension: 'xlsx',
    mimeType: TARGET_MIME,
    sizeBytes: 1024,
    contentHash: 'hash-target',
    status: 'ready'
  }
}

function makeSource(taskId: string, sourceId: string): TaskFile {
  return {
    id: `file-${sourceId}`,
    taskId,
    role: 'source',
    sourceId,
    fileName: `来源${sourceId}.pdf`,
    extension: 'pdf',
    mimeType: 'application/pdf',
    sizeBytes: 2048,
    contentHash: `hash-${sourceId}`,
    status: 'ready'
  }
}

describe('insertTaskFile / getTaskFiles', () => {
  it('目标表与来源写入后按创建顺序读回且深度相等', () => {
    const taskId = 'task-1'
    insertTaskRow(taskId)

    const target = makeTarget(taskId)
    const sourceOne = {
      ...makeSource(taskId, 'S-01'),
      adapterId: 'adapter-pdf',
      adapterVersion: '1.1.0',
      estimatedInputUnits: 3200
    }
    const sourceTwo = makeSource(taskId, 'S-02')

    insertTaskFile(db, target, 'tasks/task-1/files/file-target-1.xlsx')
    insertTaskFile(db, sourceOne, 'tasks/task-1/files/file-S-01.pdf')
    insertTaskFile(db, sourceTwo, 'tasks/task-1/files/file-S-02.pdf')

    expect(getTaskFiles(db, taskId)).toEqual([target, sourceOne, sourceTwo])
    expect(listSourceFileIds(db, taskId)).toEqual(['S-01', 'S-02'])
  })

  it('可选字段 null 语义：目标表读回不含 sourceId/adapter/error 键', () => {
    const taskId = 'task-1'
    insertTaskRow(taskId)
    insertTaskFile(db, makeTarget(taskId), 'tasks/task-1/files/file-target-1.xlsx')

    const [file] = getTaskFiles(db, taskId)
    expect(file).toEqual(makeTarget(taskId))
    expect('sourceId' in file).toBe(false)
    expect('adapterId' in file).toBe(false)
    expect('error' in file).toBe(false)
  })

  it('读取失败状态：error 列与错误对象互转，code/message 保留、retryable 读回为 false', () => {
    const taskId = 'task-1'
    insertTaskRow(taskId)
    const failed: TaskFile = {
      ...makeSource(taskId, 'S-01'),
      status: 'failed',
      error: { code: 'FILE_READ_FAILED', message: '文件已损坏', retryable: false }
    }
    insertTaskFile(db, failed, 'tasks/task-1/files/file-S-01.pdf')

    expect(getTaskFiles(db, taskId)).toEqual([failed])

    // 有意保真度取舍：DDL 只有 error_code/error_message 两列，
    // retryable=true、requestId、details 无法还原（映射决策见仓储模块头注释）。
    const degraded: TaskFile = {
      ...makeSource(taskId, 'S-02'),
      id: 'file-S-02',
      status: 'failed',
      error: {
        code: 'PROVIDER_ERROR',
        message: '供应商超时',
        retryable: true,
        requestId: 'req-1',
        details: { elapsed: 3000 }
      }
    }
    insertTaskFile(db, degraded, 'tasks/task-1/files/file-S-02.pdf')
    const [readBack] = getTaskFiles(db, taskId).filter((file) => file.id === 'file-S-02')
    expect(readBack.error).toEqual({
      code: 'PROVIDER_ERROR',
      message: '供应商超时',
      retryable: false
    })
  })

  it('同任务第二个目标表被部分唯一索引拒绝', () => {
    const taskId = 'task-1'
    insertTaskRow(taskId)
    insertTaskFile(db, makeTarget(taskId), 'tasks/task-1/files/a.xlsx')

    const second = { ...makeTarget(taskId), id: 'file-target-2' }
    expect(() => insertTaskFile(db, second, 'tasks/task-1/files/b.xlsx')).toThrow(
      /UNIQUE constraint failed/
    )
    expect(getTaskFiles(db, taskId)).toHaveLength(1)
  })

  it('同任务重复 source_id 被唯一索引拒绝', () => {
    const taskId = 'task-1'
    insertTaskRow(taskId)
    insertTaskFile(db, makeSource(taskId, 'S-01'), 'tasks/task-1/files/a.pdf')

    const duplicate = { ...makeSource(taskId, 'S-01'), id: 'file-dup' }
    expect(() => insertTaskFile(db, duplicate, 'tasks/task-1/files/b.pdf')).toThrow(
      /UNIQUE constraint failed/
    )
  })

  it('角色与 source_id 一致性违反 CHECK 约束被数据库拒绝', () => {
    const taskId = 'task-1'
    insertTaskRow(taskId)

    // 来源文件缺 source_id。
    const sourceWithoutId = { ...makeSource(taskId, 'S-01') } as TaskFile
    delete sourceWithoutId.sourceId
    expect(() => insertTaskFile(db, sourceWithoutId, 'tasks/task-1/files/a.pdf')).toThrow(
      /CHECK constraint failed/
    )

    // 目标表携带 source_id。
    const targetWithId = { ...makeTarget(taskId), sourceId: 'S-01' } as TaskFile
    expect(() => insertTaskFile(db, targetWithId, 'tasks/task-1/files/b.xlsx')).toThrow(
      /CHECK constraint failed/
    )
  })

  it('为不存在的任务写文件触发外键约束错误', () => {
    expect(() =>
      insertTaskFile(db, makeSource('task-404', 'S-01'), 'tasks/task-404/files/a.pdf')
    ).toThrow(/FOREIGN KEY constraint failed/)
  })
})

describe('updateTaskFile', () => {
  it('更新读取状态、适配器信息与失败错误', () => {
    const taskId = 'task-1'
    insertTaskRow(taskId)
    const pending = { ...makeSource(taskId, 'S-01'), status: 'pending' as const }
    insertTaskFile(db, pending, 'tasks/task-1/files/file-S-01.pdf')

    const ready: TaskFile = {
      ...pending,
      status: 'ready',
      adapterId: 'adapter-pdf',
      adapterVersion: '1.1.0',
      estimatedInputUnits: 3200
    }
    updateTaskFile(db, ready)
    expect(getTaskFiles(db, taskId)).toEqual([ready])

    const failed: TaskFile = {
      ...ready,
      status: 'failed',
      adapterId: undefined,
      adapterVersion: undefined,
      estimatedInputUnits: undefined,
      error: { code: 'FILE_READ_FAILED', message: '解析中断', retryable: false }
    }
    updateTaskFile(db, failed)
    expect(getTaskFiles(db, taskId)).toEqual([failed])
  })

  it('更新不存在的文件抛错且不产生任何写入', () => {
    insertTaskRow('task-1')
    expect(() => updateTaskFile(db, makeSource('task-1', 'S-01'))).toThrow(
      /任务文件不存在或归属不符/
    )
    expect(getTaskFiles(db, 'task-1')).toEqual([])
  })
})

describe('deleteTaskFile', () => {
  it('删除指定来源后不再读回，重复删除返回 false', () => {
    const taskId = 'task-1'
    insertTaskRow(taskId)
    insertTaskFile(db, makeSource(taskId, 'S-01'), 'tasks/task-1/files/file-S-01.pdf')

    expect(deleteTaskFile(db, taskId, 'file-S-01')).toBe(true)
    expect(getTaskFiles(db, taskId)).toEqual([])
    expect(deleteTaskFile(db, taskId, 'file-S-01')).toBe(false)

    // 其他任务的文件不受作用域外删除影响。
    insertTaskRow('task-2')
    insertTaskFile(db, makeSource('task-2', 'S-01'), 'tasks/task-2/files/file-S-01.pdf')
    expect(deleteTaskFile(db, 'task-1', 'file-S-01')).toBe(false)
    expect(getTaskFiles(db, 'task-2')).toHaveLength(1)
  })
})

describe('getTaskFilePathRef', () => {
  it('按文件行回查 path_ref；不存在或已删除返回 null', () => {
    insertTaskRow('task-pathref')
    insertTaskFile(db, makeTarget('task-pathref'), 'tasks/task-pathref/files/copy-1.xlsx')

    expect(getTaskFilePathRef(db, 'task-pathref', 'file-target-1')).toBe(
      'tasks/task-pathref/files/copy-1.xlsx'
    )
    // 跨任务作用域隔离：其他任务的同 ID 文件不可见。
    expect(getTaskFilePathRef(db, 'task-other', 'file-target-1')).toBeNull()
    // 行删除后引用无从回查（服务层必须在删除行前捕获）。
    deleteTaskFile(db, 'task-pathref', 'file-target-1')
    expect(getTaskFilePathRef(db, 'task-pathref', 'file-target-1')).toBeNull()
  })
})
