import { z } from 'zod'

// 列表分页契约：页大小选项与 Pagination 组件一致（5/10/20，默认 20）。
// 阶段 2 起由 Main 在 SQL 层执行 LIMIT/OFFSET 与筛选，Renderer 不再本地切片（双轨退役）。
export const PAGE_SIZE_OPTIONS = [5, 10, 20] as const
export const DEFAULT_PAGE_SIZE: (typeof PAGE_SIZE_OPTIONS)[number] = 20

export type PageSize = (typeof PAGE_SIZE_OPTIONS)[number]

// Zod v4 的 z.enum 只接受字符串；数字受控选项用字面量联合表达，三个值与 PAGE_SIZE_OPTIONS 同步维护。
const pageSizeSchema = z.union([z.literal(5), z.literal(10), z.literal(20)])

// page/pageSize 均提供默认值：调用方省略时等价于第 1 页、每页 20 条。
export const pageQuerySchema = z
  .object({
    page: z.number().int().positive().default(1),
    pageSize: pageSizeSchema.default(DEFAULT_PAGE_SIZE)
  })
  .strict()

// 分页结果工厂：total 是筛选后的总条数（非全量），供页码计算与末页删除钳制使用。
export function pagedResultSchema<T extends z.ZodTypeAny>(
  itemSchema: T
): z.ZodType<PagedResult<z.output<T>>> {
  return z
    .object({
      items: z.array(itemSchema),
      total: z.number().int().nonnegative(),
      page: z.number().int().positive(),
      pageSize: pageSizeSchema
    })
    .strict()
}

export type PageQuery = z.input<typeof pageQuerySchema>
export type PagedResult<T> = {
  items: T[]
  total: number
  page: number
  pageSize: PageSize
}
