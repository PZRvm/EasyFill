import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { nowStoredTime } from '../index'
import { initialSchemaMigration } from '../migrations/001-initial-schema'
import { taskTypePromptMigration } from '../migrations/002-task-type-prompt'
import { appMetaMigration } from '../migrations/003-app-meta'
import { versionReasonMigration } from '../migrations/004-version-reason'
import { runMigrations } from '../migrations/migrator'
import {
  getActiveAnalysisVersion,
  getAnalysisVersionByNumber,
  insertAnalysisVersion,
  listAnalysisVersions
} from './analysis-version-repository'
import type { NewAnalysisVersion } from './analysis-version-repository'

// analysis_version 仓储测试：内存库 + 外键开启。重点覆盖版本不可变语义——
// 文件集合变化只能新增版本行，旧行原样保留；prompt 列（002）的空值与携带读写。

let db: Database.Database

beforeEach(() => {
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  // prompt 列自 002 起存在，测试库必须迁移到现行最新 Schema。
  runMigrations(db, [
    initialSchemaMigration,
    taskTypePromptMigration,
    appMetaMigration,
    versionReasonMigration
  ])
})

afterEach(() => {
  db.close()
})

function insertTaskRow(taskId: string): void {
  const now = nowStoredTime()
  db.prepare(
    `INSERT INTO fill_task (id, owner_local_id, name, status, active_analysis_version,
       created_at, updated_at)
     VALUES (?, ?, ?, 'draft', NULL, ?, ?)`
  ).run(taskId, 'user-mock-001', '测试任务', now, now)
}

/** 测试把 fill_task.active_analysis_version 指向指定版本（模拟任务仓储的职责）。 */
function setActiveVersion(taskId: string, version: number | null): void {
  db.prepare('UPDATE fill_task SET active_analysis_version = ? WHERE id = ?').run(version, taskId)
}

function makeVersionInput(
  taskId: string,
  version: number,
  id: string,
  fileSetHash: string
): NewAnalysisVersion {
  return {
    id,
    taskId,
    version,
    fileSetHash,
    providerId: 'provider-mock',
    modelId: 'model-mock',
    adapterVersion: '1.0.0',
    capabilityVersion: '1.0.0',
    contextLimit: 128000,
    estimatedInput: 24000,
    reservedOutput: 8000,
    safetyMargin: 2000,
    budgetStatus: 'fits',
    outputSchemaVersion: 'schema-1',
    status: 'prepared'
  }
}

describe('insertAnalysisVersion / listAnalysisVersions', () => {
  it('写入后读回：必填字段一致，可选列缺省读回为 null，created_at 为打点时间', () => {
    insertTaskRow('task-1')
    const input = makeVersionInput('task-1', 1, 'version-1', 'fileset-aaa')
    insertAnalysisVersion(db, input)

    expect(listAnalysisVersions(db, 'task-1')).toEqual([
      {
        ...input,
        prompt: null,
        reason: null,
        requestId: null,
        startedAt: null,
        finishedAt: null,
        createdAt: expect.any(String)
      }
    ])
  })

  it('reason 可空列（004）：携带时原样读回，未携带读回 null', () => {
    insertTaskRow('task-1')
    insertAnalysisVersion(db, makeVersionInput('task-1', 1, 'version-1', 'fileset-aaa'))

    insertAnalysisVersion(db, {
      ...makeVersionInput('task-1', 2, 'version-2', 'fileset-bbb'),
      reason: '添加来源材料（2 份）'
    })

    const versions = listAnalysisVersions(db, 'task-1')
    expect(versions[0].reason).toBeNull()
    expect(versions[1].reason).toBe('添加来源材料（2 份）')
  })

  it('prompt 可空列：携带时原样读回，未携带读回 null（§2.4 修改即新版本）', () => {
    insertTaskRow('task-1')
    insertAnalysisVersion(db, makeVersionInput('task-1', 1, 'version-1', 'fileset-aaa'))

    insertAnalysisVersion(db, {
      ...makeVersionInput('task-1', 2, 'version-2', 'fileset-bbb'),
      prompt: '请汇总这些材料中的获奖情况。'
    })

    const versions = listAnalysisVersions(db, 'task-1')
    expect(versions[0].prompt).toBeNull()
    expect(versions[1].prompt).toBe('请汇总这些材料中的获奖情况。')
  })

  it('可选列显式传入时读回为 UTC ISO 字符串', () => {
    insertTaskRow('task-1')
    const input: NewAnalysisVersion = {
      ...makeVersionInput('task-1', 2, 'version-2', 'fileset-bbb'),
      status: 'succeeded',
      requestId: 'req-42',
      startedAt: '2026-09-02T11:00:00.000+08:00',
      finishedAt: '2026-09-02T11:05:00.000+08:00'
    }
    insertAnalysisVersion(db, input)

    const [record] = listAnalysisVersions(db, 'task-1')
    expect(record.status).toBe('succeeded')
    expect(record.requestId).toBe('req-42')
    expect(record.startedAt).toBe('2026-09-02T11:00:00.000+08:00')
    expect(record.finishedAt).toBe('2026-09-02T11:05:00.000+08:00')
  })

  it('文件集合变化产生新版本，旧版本行原样保留（时间序返回）', () => {
    insertTaskRow('task-1')
    insertAnalysisVersion(db, makeVersionInput('task-1', 1, 'version-1', 'fileset-aaa'))

    // 旧版本快照：新版本写入后必须逐字段一致。
    const [v1Before] = listAnalysisVersions(db, 'task-1')

    insertAnalysisVersion(db, {
      ...makeVersionInput('task-1', 2, 'version-2', 'fileset-bbb'),
      fileSetHash: 'fileset-bbb',
      status: 'analyzing'
    })

    const versions = listAnalysisVersions(db, 'task-1')
    expect(versions).toHaveLength(2)
    expect(versions.map((record) => record.version)).toEqual([1, 2])
    expect(versions[0]).toEqual(v1Before)
    expect(versions[1].fileSetHash).toBe('fileset-bbb')
  })

  it('同任务重复版本号被 UNIQUE 约束拒绝', () => {
    insertTaskRow('task-1')
    insertAnalysisVersion(db, makeVersionInput('task-1', 1, 'version-1', 'fileset-aaa'))

    expect(() =>
      insertAnalysisVersion(db, makeVersionInput('task-1', 1, 'version-1b', 'fileset-bbb'))
    ).toThrow(/UNIQUE constraint failed/)
    expect(listAnalysisVersions(db, 'task-1')).toHaveLength(1)
  })

  it('非法版本号与非法状态被 CHECK 约束拒绝', () => {
    insertTaskRow('task-1')
    expect(() =>
      insertAnalysisVersion(db, makeVersionInput('task-1', 0, 'version-0', 'fileset-aaa'))
    ).toThrow(/CHECK constraint failed/)

    const badStatus = {
      ...makeVersionInput('task-1', 1, 'version-1', 'fileset-aaa'),
      status: 'not-a-status' as NewAnalysisVersion['status']
    }
    expect(() => insertAnalysisVersion(db, badStatus)).toThrow(/CHECK constraint failed/)
  })

  it('为不存在的任务创建版本触发外键约束错误', () => {
    expect(() =>
      insertAnalysisVersion(db, makeVersionInput('task-404', 1, 'version-1', 'fileset-aaa'))
    ).toThrow(/FOREIGN KEY constraint failed/)
  })

  it('不同任务的相同版本号互不冲突', () => {
    insertTaskRow('task-1')
    insertTaskRow('task-2')
    insertAnalysisVersion(db, makeVersionInput('task-1', 1, 'version-t1', 'fileset-aaa'))
    expect(() =>
      insertAnalysisVersion(db, makeVersionInput('task-2', 1, 'version-t2', 'fileset-aaa'))
    ).not.toThrow()
    expect(listAnalysisVersions(db, 'task-1')).toHaveLength(1)
    expect(listAnalysisVersions(db, 'task-2')).toHaveLength(1)
  })
})

describe('getActiveAnalysisVersion', () => {
  it('未设置活动版本、任务不存在或版本行缺失时返回 null', () => {
    insertTaskRow('task-1')
    insertAnalysisVersion(db, makeVersionInput('task-1', 1, 'version-1', 'fileset-aaa'))

    expect(getActiveAnalysisVersion(db, 'task-1')).toBeNull()
    expect(getActiveAnalysisVersion(db, 'task-404')).toBeNull()

    // 防御路径：活动版本号指向不存在的版本行（该列无外键约束）。
    setActiveVersion('task-1', 99)
    expect(getActiveAnalysisVersion(db, 'task-1')).toBeNull()
  })

  it('按 fill_task.active_analysis_version 定位当前版本行', () => {
    insertTaskRow('task-1')
    insertAnalysisVersion(db, makeVersionInput('task-1', 1, 'version-1', 'fileset-aaa'))
    insertAnalysisVersion(db, {
      ...makeVersionInput('task-1', 2, 'version-2', 'fileset-bbb'),
      status: 'succeeded'
    })

    setActiveVersion('task-1', 1)
    expect(getActiveAnalysisVersion(db, 'task-1')?.id).toBe('version-1')

    setActiveVersion('task-1', 2)
    expect(getActiveAnalysisVersion(db, 'task-1')?.id).toBe('version-2')
  })
})

// ===== 阶段 8 步骤 6：按版本号定位历史版本行（只读，版本详情查询的入口）=====
describe('getAnalysisVersionByNumber', () => {
  it('按 (task_id, version) 直接定位任意历史版本行，不依赖活动版本指向', () => {
    insertTaskRow('task-1')
    insertTaskRow('task-2')
    insertAnalysisVersion(db, makeVersionInput('task-1', 1, 'version-1', 'fileset-aaa'))
    insertAnalysisVersion(db, makeVersionInput('task-1', 2, 'version-2', 'fileset-bbb'))
    // task-2 有同名版本号 1：跨任务版本号互不串扰。
    insertAnalysisVersion(db, makeVersionInput('task-2', 1, 'version-other', 'fileset-ccc'))

    // 活动版本未设置（仍为 NULL）也能按版本号取到历史行——与 getActive 的关键差异。
    const historical = getAnalysisVersionByNumber(db, 'task-1', 1)
    expect(historical).not.toBeNull()
    expect(historical?.id).toBe('version-1')
    expect(getAnalysisVersionByNumber(db, 'task-1', 2)?.id).toBe('version-2')
    expect(getAnalysisVersionByNumber(db, 'task-2', 1)?.id).toBe('version-other')
  })

  it('任务不存在或没有该版本号时返回 null（错误语义由调用方决定）', () => {
    insertTaskRow('task-1')
    insertAnalysisVersion(db, makeVersionInput('task-1', 1, 'version-1', 'fileset-aaa'))

    expect(getAnalysisVersionByNumber(db, 'task-404', 1)).toBeNull()
    expect(getAnalysisVersionByNumber(db, 'task-1', 99)).toBeNull()
  })
})
