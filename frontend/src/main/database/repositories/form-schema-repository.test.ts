import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { nowStoredTime } from '../index'
import { initialSchemaMigration } from '../migrations/001-initial-schema'
import { taskTypePromptMigration } from '../migrations/002-task-type-prompt'
import { appMetaMigration } from '../migrations/003-app-meta'
import { versionReasonMigration } from '../migrations/004-version-reason'
import { runMigrations } from '../migrations/migrator'
import { insertAnalysisVersion } from './analysis-version-repository'
import { getFormSchema, saveFormSchema } from './form-schema-repository'
import type { NewAnalysisVersion } from './analysis-version-repository'
import type { FormSchema } from './form-schema-repository'
import { isEasyFillError } from '@shared/errors'

// form_schema + form_field 仓储测试：内存库 + 外键开启。
// 覆盖整体保存/读取 round-trip、可选字段 null 语义、快照不可变与 JSON 列容错。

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

function makeRichSchema(taskId: string): FormSchema {
  return {
    taskId,
    workbookName: '报销单.xlsx',
    fields: [
      {
        id: 'field-1',
        label: '姓名',
        semanticType: 'person.name',
        sheet: 'Sheet1',
        targetRange: 'B2',
        dataType: 'string',
        required: true,
        maxLength: 20,
        format: 'text',
        existingValue: '张三',
        generative: false
      },
      {
        id: 'field-2',
        label: '金额',
        sheet: 'Sheet1',
        targetRange: 'B3',
        dataType: 'number',
        required: true,
        generative: false
      }
    ],
    unrecognizedRegions: [
      { sheet: 'Sheet2', range: 'A1:C3', reason: '无法识别的合并单元格区域' },
      { sheet: 'Sheet2', range: 'E5', reason: '游离批注' }
    ]
  }
}

describe('saveFormSchema / getFormSchema', () => {
  it('完整快照写入后读回深度相等（taskId 由版本行回填）', () => {
    insertTaskRow('task-1')
    insertAnalysisVersion(db, makeVersionInput('task-1', 'version-1'))

    const schema = makeRichSchema('task-1')
    saveFormSchema(db, 'task-1', 'version-1', schema)

    expect(getFormSchema(db, 'version-1')).toEqual(schema)
  })

  it('两个任务使用同一目标表（逻辑字段 id 相同）互不冲突，读回均还原逻辑 id【阶段 7 冒烟修复】', () => {
    // form_field.id 是全局主键，而逻辑字段 id 由标签+单元格确定性派生——同一
    // 客户端库内两个任务分析同一张目标表时逻辑 id 必然相同。修复前第二个任务
    // 的分析落库会撞唯一键（真实百炼冒烟实测 INTERNAL_ERROR）；修复后存储行 id
    // 带 schema 前缀、读回剥离，两个任务的快照各自完整、逻辑 id 保持原样。
    insertTaskRow('task-a')
    insertTaskRow('task-b')
    insertAnalysisVersion(db, makeVersionInput('task-a', 'version-a'))
    insertAnalysisVersion(db, makeVersionInput('task-b', 'version-b'))

    const schemaA = makeRichSchema('task-a')
    const schemaB: FormSchema = {
      ...makeRichSchema('task-b'),
      fields: schemaA.fields.map((field) => ({ ...field }))
    }
    saveFormSchema(db, 'task-a', 'version-a', schemaA)
    expect(() => saveFormSchema(db, 'task-b', 'version-b', schemaB)).not.toThrow()

    expect(getFormSchema(db, 'version-a')).toEqual(schemaA)
    expect(getFormSchema(db, 'version-b')).toEqual(schemaB)
    // 存储层确证：两行物理 id 不同（前缀化），逻辑 id 相同。
    const storedIds = db.prepare('SELECT id FROM form_field ORDER BY id').all() as Array<{
      id: string
    }>
    expect(storedIds).toHaveLength(schemaA.fields.length * 2)
    expect(new Set(storedIds.map((row) => row.id)).size).toBe(storedIds.length)
  })

  it('字段 id 含 "::"（存储前缀分隔符）时写入侧拒绝【审查 L2：显式化前缀契约】', () => {
    insertTaskRow('task-c')
    insertAnalysisVersion(db, makeVersionInput('task-c', 'version-c'))

    const schema: FormSchema = {
      taskId: 'task-c',
      workbookName: '构造表.xlsx',
      fields: [
        {
          id: 'field-weird::id',
          label: '姓名',
          sheet: 'Sheet1',
          targetRange: 'B2',
          dataType: 'string',
          required: true,
          generative: false
        }
      ],
      unrecognizedRegions: []
    }
    expect(() => saveFormSchema(db, 'task-c', 'version-c', schema)).toThrowError(/不允许包含 '::'/)
  })

  it('可选字段 null 语义：无 semanticType/maxLength/format/existingValue 的字段读回不含键', () => {
    insertTaskRow('task-1')
    insertAnalysisVersion(db, makeVersionInput('task-1', 'version-1'))

    const schema: FormSchema = {
      taskId: 'task-1',
      workbookName: '空表.xlsx',
      fields: [
        {
          id: 'field-1',
          label: '备注',
          sheet: 'Sheet1',
          targetRange: 'B9',
          dataType: 'string',
          required: false,
          generative: true
        }
      ],
      unrecognizedRegions: []
    }
    saveFormSchema(db, 'task-1', 'version-1', schema)

    const readBack = getFormSchema(db, 'version-1')
    expect(readBack).toEqual(schema)
    const field = readBack?.fields[0]
    expect(field).toBeDefined()
    expect(field && 'semanticType' in field).toBe(false)
    expect(readBack?.unrecognizedRegions).toEqual([])
  })

  it('同一版本重复保存被唯一约束拒绝且首次快照原样保留', () => {
    insertTaskRow('task-1')
    insertAnalysisVersion(db, makeVersionInput('task-1', 'version-1'))

    const schema = makeRichSchema('task-1')
    saveFormSchema(db, 'task-1', 'version-1', schema)

    const updated: FormSchema = { ...schema, workbookName: '改名后的表.xlsx' }
    expect(() => saveFormSchema(db, 'task-1', 'version-1', updated)).toThrow(
      /UNIQUE constraint failed/
    )
    expect(getFormSchema(db, 'version-1')).toEqual(schema)
  })

  it('分析版本归属不符或 schema.taskId 不一致时抛稳定 INVALID_INPUT', () => {
    insertTaskRow('task-1')
    insertTaskRow('task-2')
    insertAnalysisVersion(db, makeVersionInput('task-1', 'version-1'))

    // 版本属于 task-1，却按 task-2 保存。
    let thrown: unknown
    try {
      saveFormSchema(db, 'task-2', 'version-1', makeRichSchema('task-2'))
    } catch (error) {
      thrown = error
    }
    expect(isEasyFillError(thrown)).toBe(true)
    expect((thrown as { code: string }).code).toBe('INVALID_INPUT')

    // DTO 携带的 taskId 与目标任务不一致。
    expect(() => saveFormSchema(db, 'task-2', 'version-1', makeRichSchema('task-1'))).toThrow(
      /不一致/
    )
    expect(getFormSchema(db, 'version-1')).toBeNull()
  })

  it('版本不存在或无快照时返回 null', () => {
    insertTaskRow('task-1')
    insertAnalysisVersion(db, makeVersionInput('task-1', 'version-1'))
    expect(getFormSchema(db, 'version-404')).toBeNull()
    expect(getFormSchema(db, 'version-1')).toBeNull()
  })

  it('unrecognized_regions_json 损坏时容错降级为空数组，字段仍可读', () => {
    insertTaskRow('task-1')
    insertAnalysisVersion(db, makeVersionInput('task-1', 'version-1'))

    const schema = makeRichSchema('task-1')
    saveFormSchema(db, 'task-1', 'version-1', schema)
    db.prepare(
      "UPDATE form_schema SET unrecognized_regions_json = '{not-json' WHERE analysis_version_id = ?"
    ).run('version-1')

    const readBack = getFormSchema(db, 'version-1')
    expect(readBack?.unrecognizedRegions).toEqual([])
    expect(readBack?.fields).toEqual(schema.fields)
  })

  it('字段顺序按写入顺序稳定读回', () => {
    insertTaskRow('task-1')
    insertAnalysisVersion(db, makeVersionInput('task-1', 'version-1'))

    const schema = makeRichSchema('task-1')
    const reversed: FormSchema = {
      ...schema,
      fields: [...schema.fields].reverse()
    }
    saveFormSchema(db, 'task-1', 'version-1', reversed)

    expect(getFormSchema(db, 'version-1')?.fields.map((field) => field.id)).toEqual([
      'field-2',
      'field-1'
    ])
  })
})
