import { z } from 'zod'
import { pageQuerySchema } from './pagination'

// 资料库（仅元数据）契约：条目只携带名称、描述、标签和只读文件信息；
// 副本存储位置（storageKey/路径）只存在于 Main 内部模型，永不进入 Renderer。
// 长度常量同时供表单组件的 maxLength 复用，避免边界双写（对齐 REVIEW_INPUT_MAX_LENGTH 模式）。
export const LIBRARY_NAME_MAX_LENGTH = 80
export const LIBRARY_DESCRIPTION_MAX_LENGTH = 500
export const LIBRARY_TAG_MAX_LENGTH = 24
export const LIBRARY_TAG_MAX_COUNT = 20
export const LIBRARY_KEYWORD_MAX_LENGTH = 80

// 标签禁止空白与控制字符，保证筛选键稳定且可安全展示（连字符等常规符号允许）。
const hasControlCharacter = (value: string): boolean =>
  Array.from(value).some((char) => {
    const code = char.charCodeAt(0)
    return code < 32 || code === 127
  })

export const libraryTagSchema = z
  .string()
  .min(1, '标签不能为空')
  .max(LIBRARY_TAG_MAX_LENGTH, `标签最长 ${LIBRARY_TAG_MAX_LENGTH} 个字符`)
  .refine((value) => value === value.trim() && !/\s/.test(value) && !hasControlCharacter(value), {
    message: '标签不能包含空格或控制字符'
  })

export const libraryEntrySchema = z
  .object({
    entryId: z.string().min(1),
    name: z.string().trim().min(1).max(LIBRARY_NAME_MAX_LENGTH),
    description: z.string().max(LIBRARY_DESCRIPTION_MAX_LENGTH).optional(),
    tags: z.array(libraryTagSchema).max(LIBRARY_TAG_MAX_COUNT),
    fileName: z.string().min(1),
    extension: z.string().min(1),
    mimeType: z.string().min(1),
    sizeBytes: z.number().int().positive(),
    contentHash: z.string().min(1),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true })
  })
  .strict()

// 上传输入无 Renderer 字段：文件选择由 Main 掌控（阶段 1.5 为确定性 Mock，阶段 2 接真实对话框）。
export const libraryAddInputSchema = z.undefined()

export const libraryConflictSchema = z
  .object({
    added: z.array(libraryEntrySchema),
    duplicates: z.array(libraryEntrySchema)
  })
  .strict()

// library.list 入参（步骤 8 服务端分页切换）：tag/keyword 筛选 + 分页字段，
// page/pageSize 复用分页契约的规则与默认值（省略时等价于第 1 页、每页 20 条）。
// 筛选与分页全部由 Main 执行，Renderer 不再本地过滤切片；严格对象拒绝额外字段。
export const libraryQuerySchema = pageQuerySchema
  .extend({
    tag: libraryTagSchema.optional(),
    keyword: z.string().trim().max(LIBRARY_KEYWORD_MAX_LENGTH).optional()
  })
  .strict()

export const libraryUpdateInputSchema = z
  .object({
    entryId: z.string().min(1),
    name: z.string().trim().min(1).max(LIBRARY_NAME_MAX_LENGTH).optional(),
    description: z.string().max(LIBRARY_DESCRIPTION_MAX_LENGTH).optional(),
    tags: z.array(libraryTagSchema).max(LIBRARY_TAG_MAX_COUNT).optional()
  })
  .strict()

export const libraryEntryIdInputSchema = z.object({ entryId: z.string().min(1) }).strict()

export type LibraryEntry = z.infer<typeof libraryEntrySchema>
export type LibraryAddInput = z.infer<typeof libraryAddInputSchema>
export type LibraryConflict = z.infer<typeof libraryConflictSchema>
// 入参类型取 z.input：page/pageSize 有默认值，调用方可以省略（省略即契约默认页）。
export type LibraryQuery = z.input<typeof libraryQuerySchema>
export type LibraryUpdateInput = z.infer<typeof libraryUpdateInputSchema>
export type LibraryEntryIdInput = z.infer<typeof libraryEntryIdInputSchema>
