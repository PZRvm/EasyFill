import { z } from 'zod'

// 文件类型与 MVP 支持范围保持一致，不允许页面临时创造其他类型值。
export const localFileTypeSchema = z.enum(['word', 'excel', 'pdf', 'text', 'image'])
export const parseStatusSchema = z.enum(['queued', 'parsing', 'parsed', 'empty', 'failed'])

export const localFileSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    fileType: localFileTypeSchema,
    sizeBytes: z.number().int().nonnegative(),
    parseStatus: parseStatusSchema,
    parseProgress: z.number().min(0).max(100),
    factCount: z.number().int().nonnegative(),
    groupName: z.string().min(1).optional(),
    hash: z.string().min(1),
    parseVersion: z.string().min(1),
    updatedAt: z.string().datetime(),
    errorMessage: z.string().min(1).optional()
  })
  .strict()

export const sourceLocationSchema = z
  .object({
    sheet: z.string().optional(),
    range: z.string().optional(),
    page: z.number().int().positive().optional(),
    bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
    section: z.string().optional(),
    paragraph: z.number().int().nonnegative().optional(),
    table: z.number().int().nonnegative().optional(),
    block: z.number().int().nonnegative().optional()
  })
  .strict()

export const documentUnitSchema = z
  .object({
    id: z.string().min(1),
    fileId: z.string().min(1),
    unitType: z.enum([
      'section',
      'paragraph',
      'list_item',
      'key_value',
      'table',
      'table_row',
      'text_block',
      'semantic_chunk'
    ]),
    title: z.string().optional(),
    content: z.string(),
    source: sourceLocationSchema,
    metadata: z.record(z.string(), z.unknown()),
    embeddingId: z.string().min(1).optional()
  })
  .strict()

export const factSchema = z
  .object({
    id: z.string().min(1),
    factType: z.string().min(1),
    value: z.string(),
    normalizedValue: z.string().optional(),
    status: z.enum(['Extracted', 'Confirmed']),
    sourceUnitId: z.string().min(1).optional(),
    sourceTaskId: z.string().min(1).optional(),
    sourceKind: z.enum(['document_unit', 'user_confirmed']),
    confirmedByUser: z.boolean(),
    updatedAt: z.string().datetime()
  })
  .strict()

export const fileDetailSchema = localFileSchema
  .extend({
    units: z.array(documentUnitSchema),
    facts: z.array(factSchema),
    indexStatus: z.enum(['not_started', 'indexing', 'ready', 'failed'])
  })
  .strict()

export const libraryListInputSchema = z
  .object({
    query: z.string().trim().max(100).optional(),
    fileType: localFileTypeSchema.optional(),
    parseStatus: parseStatusSchema.optional(),
    groupName: z.string().trim().min(1).optional()
  })
  .strict()

export const importFilesInputSchema = z
  .object({
    groupName: z.string().trim().min(1).optional()
  })
  .strict()

export const importFileResultSchema = z
  .object({
    file: localFileSchema,
    outcome: z.enum(['added', 'reused']),
    message: z.string().min(1)
  })
  .strict()

export const entityIdInputSchema = z.object({ id: z.string().min(1) }).strict()

export type LocalFileType = z.infer<typeof localFileTypeSchema>
export type ParseStatus = z.infer<typeof parseStatusSchema>
export type LocalFile = z.infer<typeof localFileSchema>
export type SourceLocation = z.infer<typeof sourceLocationSchema>
export type DocumentUnit = z.infer<typeof documentUnitSchema>
export type Fact = z.infer<typeof factSchema>
export type FileDetail = z.infer<typeof fileDetailSchema>
export type LibraryListInput = z.infer<typeof libraryListInputSchema>
export type ImportFilesInput = z.infer<typeof importFilesInputSchema>
export type ImportFileResult = z.infer<typeof importFileResultSchema>
export type EntityIdInput = z.infer<typeof entityIdInputSchema>
