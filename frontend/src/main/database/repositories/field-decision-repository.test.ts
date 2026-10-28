import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { nowStoredTime } from '../index'
import { initialSchemaMigration } from '../migrations/001-initial-schema'
import { taskTypePromptMigration } from '../migrations/002-task-type-prompt'
import { appMetaMigration } from '../migrations/003-app-meta'
import { versionReasonMigration } from '../migrations/004-version-reason'
import { runMigrations } from '../migrations/migrator'
import { insertAnalysisVersion } from './analysis-version-repository'
import { insertTaskFile } from './task-file-repository'
import { getFieldDecisions, saveFieldDecisions } from './field-decision-repository'
import type { NewAnalysisVersion } from './analysis-version-repository'
import type { FieldDecision } from '@shared/contracts/task'
import { isEasyFillError } from '@shared/errors'

// field_decision + field_candidate + source_reference 三表仓储测试：内存库 + 外键开启。
// 重点覆盖：完整嵌套 round-trip、source_id 越界拒绝、版本内字段唯一冲突、JSON 列容错。

let db: Database.Database

beforeEach(() => {
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  // 版本仓储自 002 起读写 prompt 列，测试库必须迁移到现行最新 Schema。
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

function makeVersionInput(taskId: string, id: string): NewAnalysisVersion {
  return {
    id,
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
    status: 'prepared'
  }
}

/** 建立带两份来源文件的任务与版本，返回版本 id。 */
function setupTaskWithSources(taskId: string, versionId: string): void {
  insertTaskRow(taskId)
  insertAnalysisVersion(db, makeVersionInput(taskId, versionId))
  insertTaskFile(
    db,
    {
      id: `file-${taskId}-S-01`,
      taskId,
      role: 'source',
      sourceId: 'S-01',
      fileName: '来源S-01.pdf',
      extension: 'pdf',
      mimeType: 'application/pdf',
      sizeBytes: 2048,
      contentHash: 'hash-S-01',
      status: 'ready'
    },
    `tasks/${taskId}/files/S-01.pdf`
  )
  insertTaskFile(
    db,
    {
      id: `file-${taskId}-S-02`,
      taskId,
      role: 'source',
      sourceId: 'S-02',
      fileName: '来源S-02.pdf',
      extension: 'pdf',
      mimeType: 'application/pdf',
      sizeBytes: 4096,
      contentHash: 'hash-S-02',
      status: 'ready'
    },
    `tasks/${taskId}/files/S-02.pdf`
  )
}

/** 冗余夹具：直接来源、候选来源、备选来源、模型输出字段全覆盖。 */
const richDecision: FieldDecision = {
  fieldId: 'field-1',
  label: '姓名',
  required: true,
  status: 'Confirmed',
  candidates: [
    {
      value: '张三',
      sources: [
        {
          sourceId: 'S-01',
          fileName: '来源S-01.pdf',
          location: { sheet: '人员', range: 'B2' },
          excerpt: '姓名：张三'
        }
      ],
      confidence: 0.92
    },
    { value: '张三丰', sources: [] }
  ],
  proposedValue: '张三',
  sources: [
    {
      sourceId: 'S-02',
      fileName: '来源S-02.pdf',
      location: { page: 3, lineStart: 10, lineEnd: 12 }
    }
  ],
  alternatives: [{ value: '张三丰', sources: [{ sourceId: 'S-01', fileName: '来源S-01.pdf' }] }],
  reason: '两份来源指向一致',
  finalValue: '张三',
  selectedCandidateIndex: 0,
  selectedAlternativeIndex: 0,
  userModified: true,
  requiresReview: false,
  inferenceReason: '模型对齐两份来源后确认'
}

/** 最小夹具：无任何可选字段、无候选，覆盖 null 语义与空集合规范化。 */
const minimalDecision: FieldDecision = {
  fieldId: 'field-2',
  label: '备注',
  required: false,
  status: 'Missing',
  candidates: [],
  userModified: false,
  requiresReview: true
}

describe('saveFieldDecisions / getFieldDecisions', () => {
  it('决策、候选、来源、备选完整嵌套 round-trip 且顺序稳定', () => {
    setupTaskWithSources('task-1', 'version-1')

    saveFieldDecisions(db, 'task-1', 'version-1', [richDecision, minimalDecision])

    const readBack = getFieldDecisions(db, 'version-1')
    expect(readBack).toEqual([richDecision, minimalDecision])
    // 空集合规范化：最小决策读回不含可选键（与契约缺省形状一致）。
    expect('proposedValue' in readBack[1]).toBe(false)
    expect('sources' in readBack[1]).toBe(false)
    expect('alternatives' in readBack[1]).toBe(false)
  })

  it('来源引用指向不属于当前任务的 source_id 被拒（直接/候选/备选三层均校验）', () => {
    setupTaskWithSources('task-1', 'version-1')

    const decisions: FieldDecision[] = [
      {
        ...minimalDecision,
        fieldId: 'field-1',
        sources: [{ sourceId: 'S-404', fileName: '越界来源.pdf' }]
      },
      {
        ...minimalDecision,
        fieldId: 'field-2',
        candidates: [
          { value: '候选', sources: [{ sourceId: 'OTHER-9', fileName: '越界来源.docx' }] }
        ]
      },
      {
        ...minimalDecision,
        fieldId: 'field-3',
        alternatives: [
          { value: '备选', sources: [{ sourceId: 'S-999', fileName: '越界来源.xlsx' }] }
        ]
      }
    ]

    let thrown: unknown
    try {
      saveFieldDecisions(db, 'task-1', 'version-1', decisions)
    } catch (error) {
      thrown = error
    }

    // 稳定错误：统一错误对象 + INVALID_INPUT；断言发生在事务开始前，无任何半写。
    expect(isEasyFillError(thrown)).toBe(true)
    expect((thrown as { code: string }).code).toBe('INVALID_INPUT')
    expect((thrown as { message: string }).message).toContain('S-404')
    expect(getFieldDecisions(db, 'version-1')).toEqual([])
    expect(db.prepare('SELECT COUNT(*) AS count FROM source_reference').get()).toEqual({
      count: 0
    })
  })

  it('同版本重复字段决策被 UNIQUE 约束拒绝且首次写入原样保留', () => {
    setupTaskWithSources('task-1', 'version-1')
    saveFieldDecisions(db, 'task-1', 'version-1', [richDecision])

    const conflicting: FieldDecision[] = [
      { ...minimalDecision, fieldId: 'field-1', label: '重名字段' }
    ]
    expect(() => saveFieldDecisions(db, 'task-1', 'version-1', conflicting)).toThrow(
      /UNIQUE constraint failed/
    )

    // 第二批整体回滚：field-2 不应残留。
    const readBack = getFieldDecisions(db, 'version-1')
    expect(readBack.map((decision) => decision.fieldId)).toEqual(['field-1'])
    expect(readBack[0]).toEqual(richDecision)
  })

  it('版本不存在时被外键约束拒绝', () => {
    setupTaskWithSources('task-1', 'version-1')
    expect(() => saveFieldDecisions(db, 'task-1', 'version-404', [minimalDecision])).toThrow(
      /FOREIGN KEY constraint failed/
    )
  })

  it('model_output_json 损坏时备选/索引/推断原因按缺失处理，其余字段正常读回', () => {
    setupTaskWithSources('task-1', 'version-1')
    saveFieldDecisions(db, 'task-1', 'version-1', [richDecision])

    db.prepare("UPDATE field_decision SET model_output_json = '{broken' WHERE field_id = ?").run(
      'field-1'
    )

    const [decision] = getFieldDecisions(db, 'version-1')
    expect(decision.fieldId).toBe('field-1')
    expect(decision.finalValue).toBe('张三')
    expect('alternatives' in decision).toBe(false)
    expect('selectedAlternativeIndex' in decision).toBe(false)
    expect('inferenceReason' in decision).toBe(false)
  })

  it('location_json 损坏时来源引用仍读回，仅缺 location 键', () => {
    setupTaskWithSources('task-1', 'version-1')
    saveFieldDecisions(db, 'task-1', 'version-1', [richDecision])

    db.prepare("UPDATE source_reference SET location_json = 'not-json'").run()

    const [decision] = getFieldDecisions(db, 'version-1')
    const directSource = decision.sources?.[0]
    expect(directSource).toBeDefined()
    expect(directSource && 'location' in directSource).toBe(false)
    expect(directSource?.sourceId).toBe('S-02')
  })

  it('空数组的 sources/alternatives 写入后读回不含对应键（空集合规范化）', () => {
    setupTaskWithSources('task-1', 'version-1')
    const withEmptyCollections: FieldDecision = {
      ...minimalDecision,
      sources: [],
      alternatives: []
    }
    saveFieldDecisions(db, 'task-1', 'version-1', [withEmptyCollections])

    const [decision] = getFieldDecisions(db, 'version-1')
    expect('sources' in decision).toBe(false)
    expect('alternatives' in decision).toBe(false)
  })
})
