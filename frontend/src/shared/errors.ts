import { z, ZodError } from 'zod'

export const easyFillErrorSchema = z
  .object({
    code: z.string().min(1),
    message: z.string().min(1),
    retryable: z.boolean(),
    requestId: z.string().min(1).optional(),
    details: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional()
  })
  .strict()

export type EasyFillError = z.infer<typeof easyFillErrorSchema>

// 阶段 2 新增错误码语义登记（沿用字符串模式，不建集中枚举表；使用点在服务层落地）：
// - FILE_SELECTION_CANCELLED：用户取消系统文件/保存对话框，不可重试，UI 静默不报错面板；
// - LIBRARY_FILE_CLEANUP_FAILED：资料库删除时物理副本清理失败，事务回滚条目保留（spec 规定 retryable）；
// - DB_INIT_FAILED：应用启动时 SQLite 打开或迁移失败，startup 检查置 failed 且 canContinue=false。
// - LIBRARY_ENTRY_NOT_FOUND（阶段 2.5）：资料库条目不存在或已失效（含"从资料库加入来源材料"时），
//   不可重试；跨 owner 与不存在同口径返回，不泄露条目存在性。

// 阶段 5 步骤 10 登记（real 模式服务端错误码映射，映射实现收敛在 main/apis/task-api.ts
// 的 mapRemoteTaskError，本注释是唯一登记处；未列出的服务端码原样直传）：
// - PROVIDER_INVALID_OUTPUT 直传（2026-09-06 用户实测反馈：旧映射 GENERATION_OUTPUT_INVALID
//   属生成语境，分析失败共用该码后显示生成码误导；retryable 随服务端信封）；
// - FILE_UNSUPPORTED / FILE_UNREADABLE / CONTEXT_CHECK_FAILED → TASK_FILE_READ_FAILED
//   （retryable，来源文件读取/适配失败既有码；重试语义=重新准备并整批重传）；
// - CONTEXT_CAPACITY_EXCEEDED（容量阶段之外意外出现）→ PROVIDER_CONTEXT_REJECTED
//   （retryable；容量超限错误码已随容量门禁移除，2026-09）；
// - TOKEN_EXPIRED → AUTH_TOKEN_EXPIRED（客户端会话过期历史码，retryable=false）；
// - PROVIDER_TIMEOUT / AUTH_REQUIRED / TASK_INVALID_STATE / TASK_NOT_FOUND / FORBIDDEN /
//   INVALID_REQUEST / REQUEST_FAILED / INTERNAL_ERROR 与传输层 BACKEND_* 直传不映射。

// 阶段 7 步骤 6 退役登记：阶段 6 为 real 模式填表确认引入的过渡拦断码（Excel 写入
// 接入前的诚实占位，不在 spec §4.13 清单）已随本阶段真实写入链路接线一并移除——
// confirmTask 的 real 分支现执行 写入 → resume 上送 → 产物登记 → completed 全链路，
// 拦截分支、审核页过渡信息条与对应组件用例同步退役，此处仅留简注备忘。

// 阶段 7 步骤 1 登记（人工审核与 Excel 写入）：启用 spec §4.13 既有清单中的
// 两枚客户端写入错误码（服务端不写 Excel，两码不出现在后端错误注册表）：
// - EXCEL_WRITE_FAILED：Excel 写入失败统一码（文件占用/磁盘失败/原件副本缺失/
//   加密损坏），retryable=true——写入失败保留任务与用户输入可重试（OUT-002/PRD §5.9）；
//   mock write_failure 场景的自造旧码已于步骤 6 收敛至此码
//   （场景语义、文案与 retryable 不变，仅码字符串对齐 spec 清单）；
// - WRITE_RANGE_FORBIDDEN：写入目标位置在 Form Schema 白名单之外（OUT-001/FRM-004
//   不变量破坏），retryable=false，写入器拒绝整次写入零部分写入。

// 阶段 8 步骤 1 登记（校验、报告、历史与清理）——错误码零新增，复用既有清单：
// - FILE_UNREADABLE：客户端侧追加"输出产物读回失败"场景（Excel 预览读输出文件、
//   write_consistency 校验读回输出字节失败），retryable=false，文案按场景区分；
//   与既有服务端映射（FILE_UNREADABLE → TASK_FILE_READ_FAILED，来源文件读取语境）
//   不冲突——映射只作用于 task-api 的远端错误转换，客户端直发码不经映射。

// 创建可结构化克隆的纯错误对象，禁止把 Error 实例或供应商原始响应跨 IPC 返回。
export function createEasyFillError(
  code: string,
  message: string,
  retryable = false,
  details?: EasyFillError['details']
): EasyFillError {
  return easyFillErrorSchema.parse({ code, message, retryable, details })
}

// 将任意异常收敛为统一错误；Zod 校验失败固定映射为边界入参错误。
export function normalizeEasyFillError(error: unknown): EasyFillError {
  const parsedError = easyFillErrorSchema.safeParse(error)
  if (parsedError.success) return parsedError.data

  if (error instanceof ZodError) {
    return createEasyFillError('INVALID_INPUT', '提交的数据格式不正确，请检查后重试', false)
  }

  if (error instanceof Error) {
    return createEasyFillError('INTERNAL_ERROR', error.message || '发生未知错误', false)
  }

  return createEasyFillError('INTERNAL_ERROR', '发生未知错误', false)
}

export function isEasyFillError(error: unknown): error is EasyFillError {
  return easyFillErrorSchema.safeParse(error).success
}
