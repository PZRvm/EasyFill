import type Database from 'better-sqlite3'
import type { Session } from '@shared/contracts/auth'
import type {
  LibraryConflict,
  LibraryEntry,
  LibraryQuery,
  LibraryUpdateInput
} from '@shared/contracts/library'
import {
  LIBRARY_NAME_MAX_LENGTH,
  LIBRARY_TAG_MAX_COUNT,
  LIBRARY_TAG_MAX_LENGTH,
  libraryQuerySchema,
  libraryTagSchema
} from '@shared/contracts/library'
import type { PagedResult } from '@shared/contracts/pagination'
import { createEasyFillError, type EasyFillError } from '@shared/errors'
import { closeDatabase, openDatabase, withTransaction } from '../database'
import {
  deleteLibraryEntry,
  findByOwnerAndHash,
  getLibraryEntryById,
  insertLibraryEntry,
  listLibraryEntries as queryStoredLibraryEntries,
  updateLibraryEntryMetadata
} from '../database/repositories/library-repository'
import type {
  LibraryEntryInsertInput,
  StoredLibraryEntry
} from '../database/repositories/library-repository'
import { LIBRARY_FILE_WHITELIST, createLibraryFileStore } from './library-file-store'
import type { LibraryFileStore } from './library-file-store'

// 资料库域服务（阶段 2 步骤 7）：SQLite 三表仓储 + 真实文件对话框 + 副本文件存储。
//
// 数据边界：SQLite 是资料库唯一事实来源，本类不持有任何条目内存态；storageKey
// 只存在于仓储返回的 Main 内部超集类型，出参统一剥离为冻结契约的 LibraryEntry
// （无 storageKey/路径字段）。除完整性 SHA-256 外全程不读取文件内容。
//
// IPC 边界零变化：五个方法名与出参形状与过渡实现完全一致；仅文件 I/O 相关的
// addLibraryFiles/removeLibraryEntry 因真实对话框与副本清理改为 async
// （IPC Handler 本就 await action，Renderer 无感知）。
//
// 生命周期：默认按 dbPath 打开/迁移并持有独立连接（与 EasyFillService 指向同一
// 库文件，WAL + busy_timeout 支持同进程双连接）；close() 幂等，仅关闭自开的连接。

/** 会话宿主：由 EasyFillService 提供（assertSession 公开方法），未登录统一 AUTH_REQUIRED。 */
export interface LibrarySessionHost {
  assertSession(): Session
}

/** 打开对话框选项（与 electron OpenDialogOptions 的交集，只取打开语义）。 */
export interface LibraryOpenDialogOptions {
  title?: string
  filters?: Array<{ name: string; extensions: string[] }>
  properties?: Array<'openFile' | 'multiSelections'>
}

/** 对话框适配器：生产使用 electron.dialog，单测注入桩以覆盖取消与选中路径。 */
export interface LibraryDialogs {
  showOpenDialog(
    options: LibraryOpenDialogOptions
  ): Promise<{ canceled: boolean; filePaths: string[] }>
}

export interface LibraryServiceOptions {
  /** 会话宿主：与 EasyFillService 共享登录态断言，避免双源会话真相。 */
  sessionHost: LibrarySessionHost
  /** SQLite 数据库文件绝对路径（服务自开连接并执行迁移）；与 db 二选一。 */
  dbPath?: string
  /** 已打开的共享连接（测试或未来与核心服务共用连接时注入）；与 dbPath 二选一。 */
  db?: Database.Database
  /** 资料库副本根目录（目录布局 <libraryRootDir>/<yyyy>/<mm>/<uuid><ext>）。 */
  libraryRootDir?: string
  /** 可注入的文件存储（测试注入删除失败等场景）；缺省按 libraryRootDir 创建。 */
  store?: LibraryFileStore
  dialogs?: LibraryDialogs
}

function libraryError(code: string, message: string, retryable = false): EasyFillError {
  return createEasyFillError(code, message, retryable)
}

/**
 * Main 内部条目超集 → 冻结契约 DTO：剥离 storageKey 后返回。
 * 该剥离是"Renderer 永不接收路径"的最后一道程序性保证（负向断言见服务测试）。
 */
function toEntryDto(stored: StoredLibraryEntry): LibraryEntry {
  const { storageKey, ...entry } = stored
  // 显式消费被剥离的键：storageKey 只允许留在 Main 内部模型。
  void storageKey
  return entry
}

/** 上传条目默认名：去扩展名的原始文件名，并钳制到契约 name 长度上限。 */
function defaultEntryName(fileName: string, extension: string): string {
  const stripped = fileName.endsWith(extension) ? fileName.slice(0, -extension.length) : fileName
  const base = stripped.length > 0 ? stripped : fileName
  return base.length > LIBRARY_NAME_MAX_LENGTH ? base.slice(0, LIBRARY_NAME_MAX_LENGTH) : base
}

function whitelistFilter(
  name: string,
  whitelist: Readonly<Record<string, string>>
): {
  name: string
  extensions: string[]
} {
  return { name, extensions: Object.keys(whitelist).map((ext) => ext.replace(/^\./, '')) }
}

export class LibraryService {
  private readonly host: LibrarySessionHost
  private readonly db: Database.Database
  /** 是否由本服务拥有连接（dbPath 自开）：close 时只关闭自开连接。 */
  private readonly ownsDb: boolean
  private readonly store: LibraryFileStore
  private readonly injectedDialogs?: LibraryDialogs
  private closed = false

  constructor(options: LibraryServiceOptions) {
    this.host = options.sessionHost
    if (options.db) {
      this.db = options.db
      this.ownsDb = false
    } else if (options.dbPath) {
      this.db = openDatabase(options.dbPath)
      this.ownsDb = true
    } else {
      throw libraryError('INTERNAL_ERROR', 'LibraryService 需要提供 dbPath 或共享 db 连接')
    }
    if (options.store) {
      this.store = options.store
    } else if (options.libraryRootDir) {
      this.store = createLibraryFileStore(options.libraryRootDir)
    } else {
      throw libraryError('INTERNAL_ERROR', 'LibraryService 需要提供 libraryRootDir 或文件存储')
    }
    this.injectedDialogs = options.dialogs
  }

  /** 幂等关闭（自开连接时关闭数据库；共享连接由提供方负责关闭）。 */
  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.ownsDb) closeDatabase(this.db)
  }

  // ===== 上传：真实多选对话框 → 逐个复制入库 → 查重提示 → 单事务写行 =====

  async addLibraryFiles(): Promise<LibraryConflict> {
    const ownerLocalId = this.assertSession().user.id

    const picked = await (
      await this.resolveDialogs()
    ).showOpenDialog({
      title: '上传资料文件',
      filters: [whitelistFilter('资料文件', LIBRARY_FILE_WHITELIST)],
      properties: ['openFile', 'multiSelections']
    })
    if (picked.canceled || picked.filePaths.length === 0) {
      // 用户取消：不复制任何文件、不写任何行（契约约定的静默错误）。
      throw libraryError('FILE_SELECTION_CANCELLED', '已取消文件选择', false)
    }

    const added: LibraryEntry[] = []
    const duplicates: LibraryEntry[] = []
    // 本批次产生的全部副本键：中途失败时统一回收，保证"无孤儿副本"；
    // 数据库行要么尚未写入（复制期失败）要么已随事务回滚，不会产生孤儿行。
    const batchCopies: string[] = []
    // 批内查重：同一内容在一次多选里出现两次时，第二次同样进 duplicates。
    const batchHashes = new Set<string>()
    const inBatchDuplicateHashes = new Set<string>()
    const pendingInserts: LibraryEntryInsertInput[] = []

    try {
      for (const sourcePath of picked.filePaths) {
        const copy = await this.store.copyIntoLibrary(sourcePath)
        // 同 owner 同内容 Hash 判重：重复内容只提示不落库，冗余副本立即回收。
        const existing = findByOwnerAndHash(this.db, ownerLocalId, copy.contentHash)[0]
        if (existing) {
          duplicates.push(toEntryDto(existing))
          await this.store.removeObject(copy.storageKey)
          continue
        }
        if (batchHashes.has(copy.contentHash)) {
          inBatchDuplicateHashes.add(copy.contentHash)
          await this.store.removeObject(copy.storageKey)
          continue
        }
        batchHashes.add(copy.contentHash)
        batchCopies.push(copy.storageKey)
        pendingInserts.push({
          ownerLocalId,
          name: defaultEntryName(copy.fileName, copy.extension),
          fileName: copy.fileName,
          extension: copy.extension,
          mimeType: copy.mimeType,
          sizeBytes: copy.sizeBytes,
          contentHash: copy.contentHash,
          storageKey: copy.storageKey
        })
      }
      // 单事务批量写入：任一行失败整体回滚，副本由外层 catch 统一回收。
      withTransaction(this.db, () => {
        for (const input of pendingInserts) {
          added.push(toEntryDto(insertLibraryEntry(this.db, input)))
        }
      })
    } catch (error) {
      await this.cleanupCopies(batchCopies)
      throw error
    }

    // 批内重复内容指向本批次首个入库条目（其行与副本均已落定）。
    for (const contentHash of inBatchDuplicateHashes) {
      const twin = added.find((entry) => entry.contentHash === contentHash)
      if (twin) duplicates.push(twin)
    }
    return { added, duplicates }
  }

  // ===== 列表 / 详情 / 编辑：仓储真实读写（步骤 8 起为服务端筛选 + 分页）=====

  /**
   * 资料列表（步骤 8 服务端分页与筛选）：tag/keyword/page/pageSize 透传仓储
   * （tag join 精确匹配、keyword LIKE 转义、LIMIT/OFFSET + COUNT 均在 SQL 执行）。
   * 入参在此重新过一遍契约 Schema——绕过 IPC 直接调用（单测）时同样收敛默认值
   * （第 1 页、每页 20 条）。
   */
  listLibraryEntries(query?: LibraryQuery): PagedResult<LibraryEntry> {
    const ownerLocalId = this.assertSession().user.id
    const { tag, keyword, page, pageSize } = libraryQuerySchema.parse(query ?? {})
    const { items, total } = queryStoredLibraryEntries(this.db, ownerLocalId, {
      ...(tag !== undefined ? { tag } : {}),
      ...(keyword !== undefined ? { keyword } : {}),
      page,
      pageSize
    })
    return { items: items.map(toEntryDto), total, page, pageSize }
  }

  getLibraryEntry(entryId: string): LibraryEntry {
    const ownerLocalId = this.assertSession().user.id
    const stored = getLibraryEntryById(this.db, ownerLocalId, entryId)
    if (!stored) throw libraryError('LIBRARY_ENTRY_NOT_FOUND', '未找到指定资料条目')
    return toEntryDto(stored)
  }

  updateLibraryEntry(input: LibraryUpdateInput): LibraryEntry {
    const ownerLocalId = this.assertSession().user.id
    // 标签先整体校验再写入：任一非法标签都拒绝本次更新，不产生部分写入。
    this.assertLibraryTagsValid(input.tags)
    const updated = updateLibraryEntryMetadata(this.db, ownerLocalId, input.entryId, {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.tags !== undefined ? { tags: input.tags } : {})
    })
    if (!updated) throw libraryError('LIBRARY_ENTRY_NOT_FOUND', '未找到指定资料条目')
    return toEntryDto(updated)
  }

  // ===== 删除：副本清理成功才提交（事务外物化清理，事务内只做同步 SQL）=====

  async removeLibraryEntry(entryId: string): Promise<void> {
    const ownerLocalId = this.assertSession().user.id
    const existing = getLibraryEntryById(this.db, ownerLocalId, entryId)
    if (!existing) throw libraryError('LIBRARY_ENTRY_NOT_FOUND', '未找到指定资料条目')

    // 第一阶段（事务外，文件系统）：改名暂存 → 删除暂存文件。任何文件系统操作都不
    // 夹在 BEGIN/COMMIT 之间，避免 await 期间同连接其他写被卷进未提交事务、
    // 写锁跨 IO 持有。清理失败时恢复原名并保留条目（对外语义与架构文档一致）。
    const staged = await this.store.stageForRemoval(existing.storageKey)
    try {
      await staged.unlink()
    } catch (error) {
      // 恢复失败仅残留 .trash 暂存文件（内容仍在磁盘），不影响条目正确性。
      await staged.restore().catch(() => undefined)
      const reason = error instanceof Error ? error.message : String(error)
      // 契约规定该错误可重试；details 携带 entryId 便于排查（不含任何路径）。
      throw createEasyFillError(
        'LIBRARY_FILE_CLEANUP_FAILED',
        `资料文件清理失败，条目已保留，请重试：${reason}`,
        true,
        { entryId }
      )
    }

    // 第二阶段（同步事务）：物理副本已不存在，删除条目行（entry_tag 级联清理）。
    deleteLibraryEntry(this.db, ownerLocalId, entryId)
  }

  // ===== 内部：会话、对话框、标签校验与副本回收 =====

  private assertOpen(): void {
    if (this.closed) {
      throw libraryError('INTERNAL_ERROR', '服务已关闭，不能再处理请求', false)
    }
  }

  /** 会话断言：登录态由宿主（EasyFillService）统一判断，本类不复制会话真相。 */
  private assertSession(): Session {
    this.assertOpen()
    return this.host.assertSession()
  }

  private async resolveDialogs(): Promise<LibraryDialogs> {
    if (this.injectedDialogs) return this.injectedDialogs
    // 生产路径：延迟加载 electron，避免单测环境（node）解析原生模块；
    // electron 返回值的 filePaths 为可选字段，这里归一为非空数组语义。
    const { dialog } = await import('electron')
    return {
      showOpenDialog: async (options) => {
        const result = await dialog.showOpenDialog(options)
        return { canceled: result.canceled, filePaths: result.filePaths ?? [] }
      }
    }
  }

  // 直接调用 Service（绕过 IPC Zod 边界）时的纵深防御：标签集合必须整体合法。
  private assertLibraryTagsValid(tags: string[] | undefined): void {
    if (!tags) return
    if (tags.length > LIBRARY_TAG_MAX_COUNT) {
      throw libraryError('LIBRARY_TAG_INVALID', `标签最多 ${LIBRARY_TAG_MAX_COUNT} 个`, false)
    }
    const seen = new Set<string>()
    for (const tag of tags) {
      if (seen.has(tag)) {
        throw libraryError('LIBRARY_TAG_INVALID', `标签“${tag}”重复`, false)
      }
      seen.add(tag)
      if (!libraryTagSchema.safeParse(tag).success) {
        throw libraryError(
          'LIBRARY_TAG_INVALID',
          `标签“${tag}”不合法：不能为空、含空格或超过 ${LIBRARY_TAG_MAX_LENGTH} 个字符`,
          false
        )
      }
    }
  }

  /** 尽力回收本批次已产生的副本；失败仅记录日志（此时数据库行已回滚，残留文件无主）。 */
  private async cleanupCopies(storageKeys: string[]): Promise<void> {
    for (const storageKey of storageKeys) {
      try {
        await this.store.removeObject(storageKey)
      } catch (error) {
        console.error(`[LibraryService] 上传中止后的副本回收失败：${storageKey}`, error)
      }
    }
  }
}
