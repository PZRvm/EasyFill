import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, rename, rm, rmdir, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, posix, resolve, sep, win32 } from 'node:path'
import { createEasyFillError } from '@shared/errors'
import { SOURCE_FILE_WHITELIST } from '../task-file-store'

// 模块职责：资料库受控副本的文件系统存储。只负责 storage_key 生成、副本复制、
// SHA-256 完整性记录、相对键解析与单对象删除，不理解业务状态、不依赖持久层与 UI；
// 除 Hash 外不读取文件内容（Hash 是唯一例外，仅作完整性记录）。
//
// storage_key 布局：<yyyy>/<mm>/<uuid><ext>（按北京时间日期分桶 + UUID 文件名保留扩展名），
// 一律为 POSIX 相对引用；根目录由工厂参数注入（测试注入临时目录，生产注入
// userData/library），与架构文档（§2.12）"userData/library/<storage_key>"约定一致。
// 平台路径转换只通过 node:path 的 posix/win32 API 完成，禁止手写分隔符。

// 资料库白名单与任务来源文件口径一致（单一事实来源：task-file-store 的
// SOURCE_FILE_WHITELIST，其 MIME 口径来源见该文件头部注释——Mock Provider 的
// supportedMimeTypes 与既有夹具逐项一致）。这里仅做命名别名，保持资料库域有
// 独立的策略入口：未来两域白名单如需分叉，改这里即可，不影响任务域。
export const LIBRARY_FILE_WHITELIST: Readonly<Record<string, string>> = SOURCE_FILE_WHITELIST

// 错误码口径（与 task-file-store 对齐，不引入清单外语义）：
// - INVALID_INPUT：storageKey/sourcePath 形态非法，或 storageKey 构成路径穿越
//   （`../` 前缀、中间段 `..`、绝对路径、Windows 盘符、反斜杠混入），统一不可重试；
// - FILE_UNSUPPORTED：扩展名不在资料库白名单内。
// 真实 I/O 失败（源缺失、无权限、被占用等）不做二次包装，原样抛给服务层统一收敛。

// 安全段白名单：与 task-file-store 的 SAFE_SEGMENT_PATTERN 完全一致（该模块未导出
// 校验器且已冻结，此处按同一规则复刻，两处必须保持同步）。字母或数字开头，仅允许
// 字母数字、点、下划线、连字符；天然排除空段、`.`、`..`、分隔符、盘符冒号与控制字符。
// 日期分桶段（2026、09）与 UUID 文件名均满足该模式。
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

// 复制结果：storageKey 供入库存储；fileName 为原始文件名（默认条目名由服务层派生）。
export interface StoredLibraryObject {
  storageKey: string
  fileName: string
  sizeBytes: number
  contentHash: string
  extension: string
  mimeType: string
}

// 删除暂存：把副本改名为 .trash-<ts> 同目录暂存文件后的操作句柄。
// 供服务层实现"事务外物化清理"：rename（原子且快）→ unlink 暂存文件 → 提交行删除；
// unlink 失败时 restore 改回原名，条目保留。全程不触碰数据库。
export interface StagedLibraryRemoval {
  unlink(): Promise<void>
  restore(): Promise<void>
}

export interface LibraryFileStore {
  // 把源文件复制进资料库（流式计算 SHA-256），返回纯对象副本描述。
  // 0 字节文件统一拒绝（FILE_EMPTY）：空文件没有可归档内容，避免入库后才被
  // 数据库 CHECK 或出参契约的 positive 校验以原始错误炸出。
  copyIntoLibrary(sourcePath: string): Promise<StoredLibraryObject>
  // 把 POSIX 相对 storageKey 解析为根目录内的平台绝对路径；只做路径与安全校验，
  // 不检查文件存在性。任何穿越形态统一抛 INVALID_INPUT。
  resolve(storageKey: string): string
  // 删除单个已登记副本，幂等：文件不存在时静默成功。
  removeObject(storageKey: string): Promise<void>
  // 把副本改名暂存，返回 unlink/restore 句柄（见 StagedLibraryRemoval）。
  stageForRemoval(storageKey: string): Promise<StagedLibraryRemoval>
}

// 流式计算 SHA-256：分块读取逐块喂给 hash 实例，任意大小的文件都不整文件载入内存。
// 这是本模块唯一"读取"文件内容的路径，仅用于完整性记录与重复提示。
async function sha256File(absolutePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(absolutePath)) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

// storageKey 安全校验：与 task-file-store 的 assertSafePathRef 同一规则
// （非空、仅 POSIX 分隔符、非绝对路径、逐段白名单），穿越形态统一拒绝。
function assertSafeStorageKey(storageKey: string): void {
  if (typeof storageKey !== 'string' || storageKey.length === 0) {
    throw createEasyFillError('INVALID_INPUT', '存储键必须是非空字符串')
  }
  if (storageKey.includes('\\')) {
    // 存储约定 storageKey 只用 POSIX `/`；反斜杠意味着 Windows 路径或穿越攻击混入。
    throw createEasyFillError('INVALID_INPUT', '存储键包含非法的反斜杠分隔符')
  }
  if (posix.isAbsolute(storageKey) || win32.isAbsolute(storageKey)) {
    // 同时按 POSIX 与 Windows 口径识别绝对路径：后者覆盖 `C:\x`、`C:/x` 与 UNC 形式。
    throw createEasyFillError('INVALID_INPUT', '存储键必须是相对引用，不接受绝对路径')
  }
  for (const segment of storageKey.split('/')) {
    // 逐段白名单校验：空段（`a//b`）、`.`、`..` 与任何非法字符都拒绝。
    if (!SAFE_SEGMENT_PATTERN.test(segment)) {
      throw createEasyFillError(
        'INVALID_INPUT',
        `存储键包含非法路径段：${segment === '' ? '(空段)' : segment}`
      )
    }
  }
}

// 中国标准时间偏移（UTC+8）：与 database/index.ts 的 CN_TZ_OFFSET_MS 同一口径
// （全库时间口径为北京时间，2026-09-03 裁决；文件存储模块不依赖持久层，
// 无法直接复用该常量，两处需保持同步）。
const CN_TZ_OFFSET_MS = 8 * 60 * 60 * 1000

// 生成新副本的 POSIX 相对存储键：<yyyy>/<mm>/<uuid><ext>。
// 分桶日期按北京时间取段：对当前时刻平移 +8h 后再取 ISO 日期，保证午夜前后
// 桶归属与北京日期一致（此前按 UTC 分段，与全库北京口径相差 8 小时）；
// 仍不依赖运行环境本地时区，桶边界跨机器确定。
function nextStorageKey(extension: string, now: Date): string {
  const [year, month] = new Date(now.getTime() + CN_TZ_OFFSET_MS)
    .toISOString()
    .split('T')[0]!
    .split('-')
  return posix.join(year!, month!, `${randomUUID()}${extension}`)
}

export function createLibraryFileStore(rootDir: string): LibraryFileStore {
  // 根目录在工厂创建时解析为绝对路径并作为唯一锚点，后续所有拼接都以它为边界。
  const rootAbsolute = resolve(rootDir)

  // 已校验的 POSIX 相对存储键 → 平台绝对路径：用 node:path 显式转换分隔符，
  // 并做纵深防御复核，确保解析结果始终落在根目录内。
  function absolutePathOf(validatedStorageKey: string): string {
    const absolutePath = join(rootAbsolute, ...validatedStorageKey.split('/'))
    if (absolutePath !== rootAbsolute && !absolutePath.startsWith(rootAbsolute + sep)) {
      throw createEasyFillError('INVALID_INPUT', '存储键解析后越过了存储根目录')
    }
    return absolutePath
  }

  return {
    async copyIntoLibrary(sourcePath) {
      // 先完成全部入参校验，失败时不在磁盘留下任何痕迹。
      if (typeof sourcePath !== 'string' || sourcePath.length === 0) {
        throw createEasyFillError('INVALID_INPUT', '来源文件路径必须是非空字符串')
      }
      // 扩展名统一小写后查白名单，避免 `.PDF` 这类大小写差异绕过限制。
      const extension = extname(sourcePath).toLowerCase()
      const mimeType = LIBRARY_FILE_WHITELIST[extension]
      if (!mimeType) {
        const allowed = Object.keys(LIBRARY_FILE_WHITELIST).join(' / ')
        throw createEasyFillError(
          'FILE_UNSUPPORTED',
          `不支持的文件扩展名 ${extension || '(无扩展名)'}，资料库仅允许：${allowed}`
        )
      }

      const storageKey = nextStorageKey(extension, new Date())
      const destination = absolutePathOf(storageKey)
      try {
        // 分桶目录随副本一并创建（recursive 补齐缺失父目录），失败时不留半成品。
        await mkdir(dirname(destination), { recursive: true })
        await copyFile(sourcePath, destination)
        const { size } = await stat(destination)
        if (size === 0) {
          // 竞态兜底：源在检查后被截断为空。走 catch 清理半成品后抛同一错误码。
          throw createEasyFillError('FILE_EMPTY', '文件为空，无法保存到资料库', false)
        }
        const contentHash = await sha256File(destination)
        return {
          storageKey,
          fileName: basename(sourcePath),
          sizeBytes: size,
          contentHash,
          extension,
          mimeType
        }
      } catch (error) {
        // 复制或校验失败时清理半成品，避免资料库留下孤儿副本；清理失败不掩盖原始错误。
        await rm(destination, { force: true }).catch(() => undefined)
        // 顺带尽力移除空分桶目录（rmdir 只删空目录，天然不会误删同桶其他副本）；
        // 从月桶到年桶逐层尝试，目录非空或删除失败都静默放过，属纯外观清理。
        const monthDir = dirname(destination)
        const yearDir = dirname(monthDir)
        await rmdir(monthDir).catch(() => undefined)
        if (yearDir !== rootAbsolute) await rmdir(yearDir).catch(() => undefined)
        throw error
      }
    },

    resolve(storageKey: string): string {
      assertSafeStorageKey(storageKey)
      return absolutePathOf(storageKey)
    },

    async removeObject(storageKey) {
      // 先通过完整安全校验（拒绝穿越与绝对路径），再按解析结果删除单个副本；
      // force 保证幂等：键指向的文件已被清理时静默成功，不向服务层抛错。
      assertSafeStorageKey(storageKey)
      await rm(absolutePathOf(storageKey), { force: true })
    },

    async stageForRemoval(storageKey) {
      assertSafeStorageKey(storageKey)
      const originalPath = absolutePathOf(storageKey)
      const stagedPath = `${originalPath}.trash-${Date.now()}`
      // 同目录 rename 原子且快：把"副本仍存在"的窗口压缩到文件系统单操作内。
      await rename(originalPath, stagedPath)
      return {
        unlink: () => rm(stagedPath, { force: true }),
        restore: () => rename(stagedPath, originalPath)
      }
    }
  }
}
