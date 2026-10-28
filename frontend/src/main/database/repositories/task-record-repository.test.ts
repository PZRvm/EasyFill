import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { nowStoredTime, toStoredTime } from '../index'
import { initialSchemaMigration } from '../migrations/001-initial-schema'
import { taskTypePromptMigration } from '../migrations/002-task-type-prompt'
import { appMetaMigration } from '../migrations/003-app-meta'
import { versionReasonMigration } from '../migrations/004-version-reason'
import { runMigrations } from '../migrations/migrator'
import { insertAnalysisVersion } from './analysis-version-repository'
import {
  USER_ACTION_COLUMN_WHITELIST,
  appendAuditAction,
  appendTaskActivity,
  appendTaskEvent,
  appendValidationIssue,
  getArtifactPathRef,
  insertTaskArtifact,
  listTaskActivities,
  listTaskArtifacts,
  listTaskEvents,
  listValidationIssues
} from './task-record-repository'
import type { StoredTaskArtifact, TaskArtifactType } from './task-record-repository'
import type { TaskActivity } from '@shared/contracts/task'

// task-record 仓储测试：内存库 + 外键开启。覆盖四张记录表的 round-trip、
// user_action 列白名单、产物不可变（唯一约束拒绝替换）、事件时间序与
// markdown 产物类型（002 起的生成任务产物枚举）。

let db: Database.Database

beforeEach(() => {
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  // 版本行经 insertAnalysisVersion 写入（002 起含 prompt 列），测试库迁移到最新 Schema。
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

/** 产物与 user_action 的外键需要版本行，这里建任务 + 版本一并完成。 */
function insertTaskWithVersion(taskId: string, versionId: string): void {
  insertTaskRow(taskId)
  insertAnalysisVersion(db, {
    id: versionId,
    taskId,
    version: 1,
    fileSetHash: 'fileset-aaa',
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
    status: 'succeeded'
  })
}

function makeArtifact(
  artifactType: TaskArtifactType,
  version: number,
  artifactId: string
): StoredTaskArtifact {
  return {
    artifactId,
    version,
    fileName: `${artifactType}-v${version}.xlsx`,
    createdAt: '2026-09-02T12:00:00.000+08:00',
    pathRef: `tasks/task-1/artifacts/${artifactId}`,
    artifactType,
    analysisVersionId: 'version-1',
    contentHash: `hash-${artifactId}`
  }
}

describe('user_action ↔ TaskActivity', () => {
  it('活动写入后按时间序读回且深度相等（含可选 fieldId）', () => {
    insertTaskRow('task-1')
    const activities: TaskActivity[] = [
      {
        activityId: 'activity-1',
        action: 'result_generated',
        summary: '生成填充结果 v1',
        createdAt: '2026-09-02T12:00:00.000+08:00'
      },
      {
        activityId: 'activity-2',
        action: 'review_saved',
        summary: '确认字段 姓名',
        fieldId: 'field-1',
        createdAt: '2026-09-02T12:05:00.000+08:00'
      },
      {
        activityId: 'activity-3',
        action: 'exported',
        summary: '导出产物 output.xlsx',
        createdAt: '2026-09-02T12:10:00.000+08:00'
      }
    ]
    activities.forEach((activity) => appendTaskActivity(db, 'task-1', activity))

    expect(listTaskActivities(db, 'task-1')).toEqual(activities)

    // 任务作用域隔离：其他任务读不到。
    insertTaskRow('task-2')
    expect(listTaskActivities(db, 'task-2')).toEqual([])
  })

  it('同毫秒写入按插入顺序稳定读回', () => {
    insertTaskRow('task-1')
    const createdAt = '2026-09-02T12:00:00.000+08:00'
    appendTaskActivity(db, 'task-1', {
      activityId: 'activity-first',
      action: 'review_saved',
      summary: '第一条',
      createdAt
    })
    appendTaskActivity(db, 'task-1', {
      activityId: 'activity-second',
      action: 'review_reopened',
      summary: '第二条',
      createdAt
    })

    expect(listTaskActivities(db, 'task-1').map((activity) => activity.activityId)).toEqual([
      'activity-first',
      'activity-second'
    ])
  })

  it('user_action 列白名单固定且不含任何凭据类字段', () => {
    const columns = (db.pragma('table_info(user_action)') as { name: string }[]).map(
      (column) => column.name
    )

    // 白名单即表结构：新增列若未同步白名单与写入语句，此处立即失败。
    expect(columns).toEqual([...USER_ACTION_COLUMN_WHITELIST])
    expect(columns.some((name) => /token|secret|password|credential|api_?key/i.test(name))).toBe(
      false
    )
  })

  it('detail_json 损坏时 summary 降级为空串而非抛错', () => {
    insertTaskRow('task-1')
    appendTaskActivity(db, 'task-1', {
      activityId: 'activity-1',
      action: 'exported',
      summary: '导出产物',
      createdAt: '2026-09-02T12:00:00.000+08:00'
    })
    db.prepare("UPDATE user_action SET detail_json = 'not-json' WHERE id = ?").run('activity-1')

    expect(listTaskActivities(db, 'task-1')).toEqual([
      {
        activityId: 'activity-1',
        action: 'exported',
        summary: '',
        createdAt: '2026-09-02T12:00:00.000+08:00'
      }
    ])
  })
})

describe('appendAuditAction：契约外审计行', () => {
  /** 直查 user_action 表取该任务首行（绕过 listTaskActivities 的读侧映射过滤）。 */
  function readRawUserAction(taskId: string): Record<string, unknown> {
    return db
      .prepare('SELECT * FROM user_action WHERE task_id = ? ORDER BY rowid ASC')
      .get(taskId) as Record<string, unknown>
  }

  it('写入后直查表 round-trip：列集合即白名单、值逐项还原（UUID id + detail 形态）', () => {
    insertTaskWithVersion('task-1', 'version-1')
    appendAuditAction(db, 'task-1', {
      analysisVersionId: 'version-1',
      action: 'overwrite_confirmed',
      fieldId: 'field-申请表-B6',
      detailJson: { fields: ['field-申请表-B6'] },
      createdAt: '2026-09-02T12:00:00.000+08:00'
    })

    const row = readRawUserAction('task-1')
    // 白名单即实际写入列（含顺序）：仓储外不可能出现白名单外的列被写入
    expect(Object.keys(row)).toEqual([...USER_ACTION_COLUMN_WHITELIST])
    // id 由仓储生成 UUID：避开契约活动的 "-activity-N" 序号空间
    expect(row.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(row.task_id).toBe('task-1')
    expect(row.analysis_version_id).toBe('version-1')
    expect(row.field_id).toBe('field-申请表-B6')
    expect(row.action).toBe('overwrite_confirmed')
    // detailJson 由仓储统一 JSON 序列化，形态由调用方定义（如覆盖确认的 fields 清单）
    expect(row.detail_json).toBe(JSON.stringify({ fields: ['field-申请表-B6'] }))
    expect(row.created_at).toBe(toStoredTime('2026-09-02T12:00:00.000+08:00'))
  })

  it('无版本关联与缺省 fieldId：analysis_version_id/field_id 落 NULL', () => {
    insertTaskRow('task-1')
    appendAuditAction(db, 'task-1', {
      analysisVersionId: null,
      action: 'overwrite_confirmed',
      detailJson: { fields: [] },
      createdAt: '2026-09-02T12:00:00.000+08:00'
    })

    const row = readRawUserAction('task-1')
    expect(row.analysis_version_id).toBeNull()
    expect(row.field_id).toBeNull()
  })

  it('动作混入契约四值字面量时 append 即拒绝（修复轮 B2：防伪契约活动行）', () => {
    insertTaskRow('task-1')
    expect(() =>
      appendAuditAction(db, 'task-1', {
        analysisVersionId: null,
        action: 'exported',
        detailJson: { fields: [] },
        createdAt: '2026-09-02T12:00:00.000+08:00'
      })
    ).toThrowError(/不得使用契约活动字面量/)
    // 零写入：防御在 INSERT 之前拒绝
    expect(readRawUserAction('task-1')).toBeUndefined()
  })

  it('契约外动作经 listTaskActivities 读侧被排除，原始审计行仍保留在表内', () => {
    insertTaskRow('task-1')
    appendTaskActivity(db, 'task-1', {
      activityId: 'task-1-activity-1',
      action: 'result_generated',
      summary: '已生成结果文件 v1',
      createdAt: '2026-09-02T12:00:00.000+08:00'
    })
    appendAuditAction(db, 'task-1', {
      analysisVersionId: null,
      action: 'overwrite_confirmed',
      detailJson: { fields: ['field-1'] },
      createdAt: '2026-09-02T12:01:00.000+08:00'
    })

    // 读侧映射只保留契约动作闭集：审计行不进入 TaskActivity 形状
    expect(listTaskActivities(db, 'task-1').map((activity) => activity.activityId)).toEqual([
      'task-1-activity-1'
    ])
    // 原始行仍完整保留在 user_action 表（审计事实不丢，按任务直查仍可见）
    const rawRows = db
      .prepare('SELECT id, action FROM user_action WHERE task_id = ? ORDER BY rowid ASC')
      .all('task-1') as Array<{ id: string; action: string }>
    expect(rawRows.map((row) => row.action)).toEqual(['result_generated', 'overwrite_confirmed'])
    // 审计行 id 是 UUID，不占用契约活动的序号空间（后续 appendActivity 序号不漂移）
    expect(rawRows[1]!.id).not.toMatch(/-activity-\d+$/)
  })
})

describe('validation_issue ↔ ValidationIssue', () => {
  it('校验问题写入后按时间序读回且深度相等（含可选 fieldId）', () => {
    insertTaskRow('task-1')
    appendValidationIssue(db, 'task-1', {
      type: 'required',
      severity: 'error',
      message: '姓名 不能为空'
    })
    appendValidationIssue(db, 'task-1', {
      fieldId: 'field-2',
      type: 'format',
      severity: 'warning',
      message: '金额 格式与目标单元格不一致'
    })

    expect(listValidationIssues(db, 'task-1')).toEqual([
      {
        type: 'required',
        severity: 'error',
        message: '姓名 不能为空'
      },
      {
        fieldId: 'field-2',
        type: 'format',
        severity: 'warning',
        message: '金额 格式与目标单元格不一致'
      }
    ])
  })

  it('非法类型与严重级别被 CHECK 约束拒绝', () => {
    insertTaskRow('task-1')
    expect(() =>
      appendValidationIssue(db, 'task-1', {
        type: 'not-a-type' as 'required',
        severity: 'error',
        message: 'x'
      })
    ).toThrow(/CHECK constraint failed/)
    expect(() =>
      appendValidationIssue(db, 'task-1', {
        type: 'required',
        severity: 'fatal' as 'error',
        message: 'x'
      })
    ).toThrow(/CHECK constraint failed/)
    expect(listValidationIssues(db, 'task-1')).toEqual([])
  })
})

describe('task_artifact ↔ StoredTaskArtifact', () => {
  it('产物写入后读回 Main 内部超集形状，原始与输出产物并存', () => {
    insertTaskWithVersion('task-1', 'version-1')
    const original = makeArtifact('original_excel', 1, 'artifact-original-1')
    const output = makeArtifact('output_excel', 1, 'artifact-output-1')
    insertTaskArtifact(db, 'task-1', original)
    insertTaskArtifact(db, 'task-1', output)

    expect(listTaskArtifacts(db, 'task-1')).toEqual([original, output])
    expect(getArtifactPathRef(db, 'task-1', 'artifact-original-1')).toBe(
      'tasks/task-1/artifacts/artifact-original-1'
    )
  })

  it('getArtifactPathRef：产物不存在或跨任务作用域时返回 null', () => {
    insertTaskWithVersion('task-1', 'version-1')
    insertTaskArtifact(db, 'task-1', makeArtifact('report', 1, 'artifact-report-1'))

    expect(getArtifactPathRef(db, 'task-1', 'artifact-404')).toBeNull()
    expect(getArtifactPathRef(db, 'task-2', 'artifact-report-1')).toBeNull()
  })

  it('原始产物不可被替换：同 (task, type, version) 冲突插入被数据库拒绝且原行不变', () => {
    insertTaskWithVersion('task-1', 'version-1')
    const original = makeArtifact('original_excel', 1, 'artifact-original-1')
    insertTaskArtifact(db, 'task-1', original)

    // 尝试以新 id 顶替原始产物的存储位置（输出流程误写场景）。
    const hijack: StoredTaskArtifact = {
      ...original,
      artifactId: 'artifact-hijack',
      pathRef: 'tasks/task-1/artifacts/overwritten.xlsx',
      contentHash: 'hash-overwritten'
    }
    expect(() => insertTaskArtifact(db, 'task-1', hijack)).toThrow(/UNIQUE constraint failed/)

    const artifacts = listTaskArtifacts(db, 'task-1')
    expect(artifacts).toHaveLength(1)
    expect(artifacts[0]).toEqual(original)
    expect(getArtifactPathRef(db, 'task-1', 'artifact-original-1')).toBe(original.pathRef)
  })

  it('同类型递增版本允许追加（artifact_version 唯一性只在同版本内）', () => {
    insertTaskWithVersion('task-1', 'version-1')
    insertTaskArtifact(db, 'task-1', makeArtifact('output_excel', 1, 'artifact-output-1'))
    expect(() =>
      insertTaskArtifact(db, 'task-1', makeArtifact('output_excel', 2, 'artifact-output-2'))
    ).not.toThrow()
    expect(listTaskArtifacts(db, 'task-1')).toHaveLength(2)
  })

  it('markdown 产物（002）：CHECK 接受并按既有链路读回，同位重复仍被唯一约束拒绝', () => {
    insertTaskWithVersion('task-1', 'version-1')
    const markdown = makeArtifact('markdown', 1, 'artifact-markdown-1')
    markdown.fileName = '生成结果.md'
    insertTaskArtifact(db, 'task-1', markdown)
    expect(listTaskArtifacts(db, 'task-1')).toEqual([markdown])

    // 枚举闭集仍由数据库强制：清单外的非法值被 CHECK 拒绝。
    expect(() =>
      insertTaskArtifact(db, 'task-1', makeArtifact('pdf' as TaskArtifactType, 1, 'artifact-bad'))
    ).toThrow(/CHECK constraint failed/)
    // 同 (task, markdown, version) 重复登记被 UNIQUE 拒绝，与既有产物一致。
    expect(() =>
      insertTaskArtifact(db, 'task-1', makeArtifact('markdown', 1, 'artifact-markdown-2'))
    ).toThrow(/UNIQUE constraint failed/)
  })

  it('版本行不存在时产物写入被外键约束拒绝', () => {
    insertTaskRow('task-1')
    expect(() =>
      insertTaskArtifact(db, 'task-1', makeArtifact('report', 1, 'artifact-report-1'))
    ).toThrow(/FOREIGN KEY constraint failed/)
  })
})

describe('task_event', () => {
  it('事件追加返回完整记录，写入后按时间序读回且深度相等', () => {
    insertTaskRow('task-1')

    const first = appendTaskEvent(db, {
      taskId: 'task-1',
      eventType: 'analysis_started',
      status: 'analyzing',
      durationMs: 1200,
      usage: { inputTokens: 24000, outputTokens: 1800 }
    })
    expect(first.id).toBeTruthy()
    expect(first.createdAt).toEqual(expect.any(String))

    appendTaskEvent(db, {
      taskId: 'task-1',
      eventType: 'analysis_finished',
      status: 'succeeded',
      errorCode: undefined,
      detail: { fields: 12 }
    })

    const events = listTaskEvents(db, 'task-1')
    expect(events.map((event) => event.eventType)).toEqual([
      'analysis_started',
      'analysis_finished'
    ])
    expect(events[0].usage).toEqual({ inputTokens: 24000, outputTokens: 1800 })
    expect(events[0].detail).toBeNull()
    expect(events[1].errorCode).toBeNull()
    expect(events[1].detail).toEqual({ fields: 12 })
    expect(events[0]).toEqual(first)
  })

  it('可选字段 null 语义与 JSON 列损坏降级', () => {
    insertTaskRow('task-1')
    const minimal = appendTaskEvent(db, { taskId: 'task-1', eventType: 'task_created' })
    expect(minimal.status).toBeNull()
    expect(minimal.usage).toBeNull()
    expect(minimal.detail).toBeNull()

    appendTaskEvent(db, {
      taskId: 'task-1',
      eventType: 'analysis_failed',
      status: 'failed',
      errorCode: 'PROVIDER_ERROR',
      usage: { inputTokens: 100 }
    })
    db.prepare("UPDATE task_event SET usage_json = '{broken' WHERE event_type = ?").run(
      'analysis_failed'
    )

    const events = listTaskEvents(db, 'task-1')
    expect(events[1].usage).toBeNull()
    expect(events[1].errorCode).toBe('PROVIDER_ERROR')
  })
})
