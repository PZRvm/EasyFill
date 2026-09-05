import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, rm, stat } from 'node:fs/promises'
import { extname, join, posix, resolve, sep, win32 } from 'node:path'
import type { TaskFileRole } from '@shared/contracts/task'
import { createEasyFillError } from '@shared/errors'

// 模块职责：任务受控副本的文件系统存储。只负责任务目录、副本复制、SHA-256、
// 相对引用解析与递归清理，不理解业务状态，也不依赖任何持久层与 UI 代码；
// 所有返回值都是可序列化纯对象。
//
// 目录布局：<root>/tasks/<taskId>/files/<uuid><ext>。
// pathRef 是唯一存储形态，一律为 POSIX 相对引用（tasks/<taskId>/files/<uuid><ext>）；
// 平台路径转换只通过 node:path 的 posix/win32 API 完成，禁止手写分隔符。
// 根目录由工厂参数注入：测试注入临时目录，生产注入 userData 派生目录。

// MIME 口径来源：src/main/mocks/mock-fixtures.ts 的 mockProvider.capabilities
// .supportedMimeTypes，以及任务/资料库夹具中实际出现的 extension/mime 组合，逐项一致。
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

// 目标工作簿白名单：仅 .xlsx（docs/steps/02 规定目标表对话框 filters 只暴露 xlsx）。
export const TARGET_WORKBOOK_WHITELIST: Readonly<Record<string, string>> = Object.freeze({
  '.xlsx': XLSX_MIME
})

// 来源文件白名单：与 Mock Provider 声明的六种 supportedMimeTypes 一一对应。
// .xlsx/.docx/.pdf/.png 在任务与资料库夹具中均有实例；.txt 与 .jpg/.jpeg 仅出现在
// Provider MIME 列表（text/plain、image/jpeg），一并纳入以保持口径完整。
// .md【2026-09 追加】：Markdown 本质是纯文本，按 text/plain 提交（后端 MarkItDown
// 适配已实测可完整提取内容），不引入新 MIME 语义。
// .markdown【2026-09 追加】：与 .md 同口径的别名扩展名（两种写法在实践中混用），
// 同样按 text/plain 提交，避免同一格式因扩展名差异被拒。
export const SOURCE_FILE_WHITELIST: Readonly<Record<string, string>> = Object.freeze({
  '.xlsx': XLSX_MIME,
  '.docx': DOCX_MIME,
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/plain',
  '.markdown': 'text/plain',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg'
})

// 错误码口径（选定后固定，不引入清单外语义）：
// - INVALID_INPUT：taskId/pathRef/sourcePath/role 形态非法，或 pathRef 构成路径穿越
//   （`../` 前缀、中间段 `..`、绝对路径、Windows 盘符、反斜杠混入），统一不可重试；
// - FILE_UNSUPPORTED：扩展名不在对应角色的白名单内。
// 真实 I/O 失败（源缺失、无权限、被占用等）不做二次包装，原样抛给服务层统一收敛。

// 安全段白名单：字母或数字开头，仅允许字母数字、点、下划线、连字符。
// 天然排除空段、`.`、`..`、两种路径分隔符、盘符冒号与控制字符。
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

// 复制结果：pathRef 供入库存储；extension/mimeType 已按角色白名单归一，可直接写 DTO。
export interface StoredTaskFileCopy {
  pathRef: string
  sizeBytes: number
  contentHash: string
  extension: string
  mimeType: string
}

export interface TaskFileStore {
  // 确保任务目录与 files/ 子目录存在，返回任务目录的平台绝对路径。
  ensureTaskDir(taskId: string): Promise<string>
  // 把源文件复制进任务目录，流式计算 SHA-256，返回纯对象副本描述。
  copyIntoTask(taskId: string, sourcePath: string, role: TaskFileRole): Promise<StoredTaskFileCopy>
  // 把 POSIX 相对引用解析为根目录内的平台绝对路径；只做路径与安全校验，
  // 不检查文件存在性。任何穿越形态统一抛 INVALID_INPUT。
  resolve(pathRef: string): string
  // 删除单个已登记副本（按相对引用），幂等：文件不存在时静默成功。
  removeFile(pathRef: string): Promise<void>
  // 递归删除整个任务目录（含全部副本），幂等：目录不存在时静默成功。
  removeTaskDir(taskId: string): Promise<void>
}

// 角色对应白名单：目标工作簿仅 .xlsx；来源为 Provider MIME 口径全集；未知角色按入参错误处理。
export function fileWhitelistForRole(role: string): Readonly<Record<string, string>> | null {
  if (role === 'target_workbook') return TARGET_WORKBOOK_WHITELIST
  if (role === 'source') return SOURCE_FILE_WHITELIST
  return null
}

// 流式计算 SHA-256：分块读取逐块喂给 hash 实例，任意大小的文件都不整文件载入内存。
async function sha256File(absolutePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(absolutePath)) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

// taskId 会被拼进目录路径，必须先于任何文件系统操作拒绝分隔符与 `..`。
function assertSafeTaskId(taskId: string): void {
  if (typeof taskId !== 'string' || !SAFE_SEGMENT_PATTERN.test(taskId)) {
    throw createEasyFillError(
      'INVALID_INPUT',
      '任务 ID 不能为空且不得包含路径分隔符、.. 或其他特殊字符'
    )
  }
}

// pathRef 安全校验：非空、仅 POSIX 分隔符、非绝对路径、逐段通过白名单。
function assertSafePathRef(pathRef: string): void {
  if (typeof pathRef !== 'string' || pathRef.length === 0) {
    throw createEasyFillError('INVALID_INPUT', '路径引用必须是非空字符串')
  }
  if (pathRef.includes('\\')) {
    // 存储约定 pathRef 只用 POSIX `/`；反斜杠意味着 Windows 路径或穿越攻击混入，直接拒绝。
    throw createEasyFillError('INVALID_INPUT', '路径引用包含非法的反斜杠分隔符')
  }
  if (posix.isAbsolute(pathRef) || win32.isAbsolute(pathRef)) {
    // 同时按 POSIX 与 Windows 口径识别绝对路径：后者覆盖 `C:\x`、`C:/x` 与 UNC 形式。
    throw createEasyFillError('INVALID_INPUT', '路径引用必须是相对引用，不接受绝对路径')
  }
  for (const segment of pathRef.split('/')) {
    // 逐段白名单校验：空段（`a//b`）、`.`、`..` 与任何非法字符都拒绝，让穿越没有立足点。
    if (!SAFE_SEGMENT_PATTERN.test(segment)) {
      throw createEasyFillError(
        'INVALID_INPUT',
        `路径引用包含非法路径段：${segment === '' ? '(空段)' : segment}`
      )
    }
  }
}

export function createTaskFileStore(rootDir: string): TaskFileStore {
  // 根目录在工厂创建时解析为绝对路径并作为唯一锚点，后续所有拼接都以它为边界。
  const rootAbsolute = resolve(rootDir)

  // 任务目录的平台绝对路径；调用方必须先用 assertSafeTaskId 校验 taskId。
  function taskDir(taskId: string): string {
    return join(rootAbsolute, 'tasks', taskId)
  }

  // 已校验的 POSIX 相对引用 → 平台绝对路径：用 node:path 显式转换分隔符，
  // 并做纵深防御复核，确保解析结果始终落在根目录内。
  function absolutePathOf(validatedPathRef: string): string {
    const absolutePath = join(rootAbsolute, ...validatedPathRef.split('/'))
    if (absolutePath !== rootAbsolute && !absolutePath.startsWith(rootAbsolute + sep)) {
      throw createEasyFillError('INVALID_INPUT', '路径引用解析后越过了存储根目录')
    }
    return absolutePath
  }

  return {
    async ensureTaskDir(taskId) {
      assertSafeTaskId(taskId)
      const dirPath = taskDir(taskId)
      // 副本统一放在任务目录的 files/ 子目录；recursive 同时补齐缺失的父目录。
      await mkdir(join(dirPath, 'files'), { recursive: true })
      return dirPath
    },

    async copyIntoTask(taskId, sourcePath, role) {
      // 先完成全部入参校验，失败时不在磁盘留下任何痕迹。
      assertSafeTaskId(taskId)
      if (typeof sourcePath !== 'string' || sourcePath.length === 0) {
        throw createEasyFillError('INVALID_INPUT', '来源文件路径必须是非空字符串')
      }
      const whitelist = fileWhitelistForRole(role)
      if (!whitelist) {
        throw createEasyFillError('INVALID_INPUT', `未知的任务文件角色：${String(role)}`)
      }
      // 扩展名统一小写后查白名单，避免 `.XLSX` 这类大小写差异绕过限制。
      const extension = extname(sourcePath).toLowerCase()
      const mimeType = whitelist[extension]
      if (!mimeType) {
        const allowed = Object.keys(whitelist).join(' / ')
        // 点名具体文件【2026-09】：消息带文件名（basename），details 同步携带，
        // 调用方（Renderer 错误面板/文件行）都能定位到是哪一份不符合格式。
        const fileName = sourcePath.split(/[\\/]/).pop() ?? sourcePath
        throw createEasyFillError(
          'FILE_UNSUPPORTED',
          `「${fileName}」不支持的文件扩展名 ${extension || '(无扩展名)'}，该角色仅允许：${allowed}`,
          false,
          { fileName }
        )
      }

      // 前置拒绝 0 字节文件（与资料库域统一口径）：空目标表/来源没有可分析内容，
      // 阶段 3 的完整读取也必然失败；复制前拒绝可避免空文件进入任务目录。
      if ((await stat(sourcePath).catch(() => null))?.size === 0) {
        throw createEasyFillError('FILE_EMPTY', '文件为空，无法加入任务', false)
      }

      await mkdir(join(taskDir(taskId), 'files'), { recursive: true })
      // 同任务多次复制用 UUID 文件名避免覆盖既有副本；保留扩展名供后续阶段识别类型。
      const pathRef = posix.join('tasks', taskId, 'files', `${randomUUID()}${extension}`)
      const destination = absolutePathOf(pathRef)
      try {
        await copyFile(sourcePath, destination)
        const { size } = await stat(destination)
        if (size === 0) {
          // 竞态兜底：源在检查后被截断为空。走 catch 清理半成品后抛同一错误码。
          throw createEasyFillError('FILE_EMPTY', '文件为空，无法加入任务', false)
        }
        const contentHash = await sha256File(destination)
        return { pathRef, sizeBytes: size, contentHash, extension, mimeType }
      } catch (error) {
        // 复制或校验失败时清理半成品，避免任务目录留下孤儿副本；清理失败不掩盖原始错误。
        await rm(destination, { force: true }).catch(() => undefined)
        throw error
      }
    },

    resolve(pathRef: string): string {
      assertSafePathRef(pathRef)
      return absolutePathOf(pathRef)
    },

    async removeFile(pathRef: string) {
      // 先通过完整安全校验（拒绝穿越与绝对路径），再按解析结果删除单个副本；
      // force 保证幂等：引用指向的文件已被清理时静默成功，不向服务层抛错。
      assertSafePathRef(pathRef)
      await rm(absolutePathOf(pathRef), { force: true })
    },

    async removeTaskDir(taskId) {
      assertSafeTaskId(taskId)
      // force + recursive：任务目录不存在时静默成功，删除清理路径保持幂等。
      await rm(taskDir(taskId), { recursive: true, force: true })
    }
  }
}
