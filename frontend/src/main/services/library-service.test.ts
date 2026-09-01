import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Session } from '@shared/contracts/auth'
import { libraryEntrySchema } from '@shared/contracts/library'
import { createEasyFillError, isEasyFillError } from '@shared/errors'
import { createLibraryFileStore } from './library-file-store'
import type { LibraryFileStore } from './library-file-store'
import { LibraryService } from './library-service'
import type { LibraryDialogs, LibrarySessionHost } from './library-service'

// LibraryService 集成测试：真实 SQLite（临时目录文件库）+ 真实文件副本 + 对话框桩。
// 重点覆盖（计划步骤 7 要求）：真实复制与 Hash、同 owner 重复提示（added/duplicates
// 并存）、标签唯一/数量/字符约束、owner 隔离、删除成功路径、删除失败注入（回滚 +
// LIBRARY_FILE_CLEANUP_FAILED）、上传中途失败无孤儿行、DTO 无 storageKey/路径。

function makeSession(userId: string): Session {
  return {
    user: { id: userId, account: `${userId}@easyfill.local`, displayName: `用户-${userId}` },
    authenticatedAt: '2026-09-02T00:00:00.000Z',
    expiresAt: '2026-09-03T00:00:00.000Z'
  }
}

/** 会话宿主桩：可控登录态，验证资料库方法复用宿主断言（AUTH_REQUIRED）。 */
function createHost(userId: string): { host: LibrarySessionHost; logout: () => void } {
  const session = makeSession(userId)
  let loggedIn = true
  return {
    host: {
      assertSession: () => {
        if (!loggedIn) throw createEasyFillError('AUTH_REQUIRED', '请先登录后继续操作', false)
        return session
      }
    },
    logout: () => {
      loggedIn = false
    }
  }
}

/** 对话框桩：批次依次消费（耗尽后视为取消）。 */
function pickFiles(...batches: string[][]): LibraryDialogs {
  let index = 0
  return {
    showOpenDialog: async () => {
      const batch = batches[index] ?? []
      index += 1
      return { canceled: batch.length === 0, filePaths: batch }
    }
  }
}

const cancelledDialogs: LibraryDialogs = {
  showOpenDialog: async () => ({ canceled: true, filePaths: [] })
}

interface Workspace {
  rootDir: string
  libraryDir: string
  userFiles: string
  service: LibraryService
}

const activeWorkspaces: Workspace[] = []

async function createFile(dir: string, name: string, content: string): Promise<string> {
  const filePath = join(dir, name)
  await writeFile(filePath, content, 'utf8')
  return filePath
}

/**
 * 在同一工作区重建服务并注入新对话框脚本：覆盖"多次上传"场景的桩切换
 * （生产环境对话框由用户反复操作，桩需要按调用批次演进）。
 */
async function reopenWithDialogs(
  workspace: Workspace,
  dialogs: LibraryDialogs
): Promise<LibraryService> {
  const service = new LibraryService({
    dbPath: join(workspace.rootDir, 'easyfill.db'),
    libraryRootDir: workspace.libraryDir,
    sessionHost: createHost('user-a').host,
    dialogs
  })
  activeWorkspaces.push({ ...workspace, service })
  return service
}

/** 建立临时工作区与已登录服务；dialogs 必须显式注入（不注入则走 electron 惰性导入）。 */
async function setup(
  options: {
    userId?: string
    dialogs?: LibraryDialogs
    store?: LibraryFileStore
    dbPath?: string
    libraryDir?: string
  } = {}
): Promise<Workspace> {
  const rootDir = await mkdtemp(join(tmpdir(), 'easyfill-library-service-'))
  const userFiles = join(rootDir, 'user-files')
  await mkdir(userFiles, { recursive: true })
  const workspace: Workspace = {
    rootDir,
    libraryDir: options.libraryDir ?? join(rootDir, 'library'),
    userFiles,
    service: new LibraryService({
      dbPath: options.dbPath ?? join(rootDir, 'easyfill.db'),
      libraryRootDir: options.libraryDir ?? join(rootDir, 'library'),
      sessionHost: createHost(options.userId ?? 'user-a').host,
      dialogs: options.dialogs ?? cancelledDialogs,
      ...(options.store ? { store: options.store } : {})
    })
  }
  activeWorkspaces.push(workspace)
  return workspace
}

afterEach(async () => {
  let workspace = activeWorkspaces.pop()
  while (workspace) {
    workspace.service.close()
    await rm(workspace.rootDir, { recursive: true, force: true })
    workspace = activeWorkspaces.pop()
  }
})

/** 递归列出资料库目录下的全部副本相对路径（yyyy/mm/file），用于物理清理断言。 */
async function listLibraryFiles(libraryDir: string): Promise<string[]> {
  const found: string[] = []
  const years = await readdir(libraryDir, { withFileTypes: true }).catch(() => [])
  for (const year of years) {
    if (!year.isDirectory()) continue
    const months = await readdir(join(libraryDir, year.name), {
      withFileTypes: true
    }).catch(() => [])
    for (const month of months) {
      if (!month.isDirectory()) continue
      const files = await readdir(join(libraryDir, year.name, month.name)).catch(() => [])
      found.push(...files.map((file) => `${year.name}/${month.name}/${file}`))
    }
  }
  return found
}

function expectError(thrown: unknown): void {
  expect(isEasyFillError(thrown)).toBe(true)
}

/** 执行并捕获（同步或 Promise），便于对抛出的错误对象做统一断言。 */
async function tryCall(action: () => unknown): Promise<unknown> {
  try {
    return await action()
  } catch (error) {
    return error
  }
}

describe('LibraryService 上传：真实复制与 Hash', () => {
  it('多选上传逐个复制入库，条目带真实 Hash 且通过契约 Schema', async () => {
    const workspace = await setup()
    const transcript = await createFile(workspace.userFiles, '本科成绩单.pdf', 'transcript-bytes')
    const resume = await createFile(workspace.userFiles, '个人简历.docx', 'resume-bytes')
    const service = await reopenWithDialogs(workspace, pickFiles([transcript, resume]))
    const result = await service.addLibraryFiles()

    expect(result.added).toHaveLength(2)
    expect(result.duplicates).toEqual([])
    const transcriptEntry = result.added.find((entry) => entry.fileName === '本科成绩单.pdf')!
    // 默认条目名去掉扩展名；Hash 为内容 SHA-256；大小为真实字节数。
    expect(transcriptEntry.name).toBe('本科成绩单')
    expect(transcriptEntry.extension).toBe('.pdf')
    expect(transcriptEntry.mimeType).toBe('application/pdf')
    expect(transcriptEntry.sizeBytes).toBe('transcript-bytes'.length)
    expect(transcriptEntry.contentHash).toBe(
      createHash('sha256').update('transcript-bytes', 'utf8').digest('hex')
    )
    expect(transcriptEntry.tags).toEqual([])
    // 出参形状必须通过契约 Schema（IPC 输出边界的等价保证）。
    for (const entry of [...result.added, ...result.duplicates]) {
      expect(libraryEntrySchema.safeParse(entry).success).toBe(true)
    }
    // 两份物理副本真实落在资料库目录（日期分桶）。
    expect(await listLibraryFiles(workspace.libraryDir)).toHaveLength(2)
  })

  it('同 owner 二次上传相同内容：duplicates 非空且 added/duplicates 可并存', async () => {
    const workspace = await setup()
    const transcript = await createFile(workspace.userFiles, '本科成绩单.pdf', 'transcript-bytes')
    const certificate = await createFile(workspace.userFiles, '获奖证书.png', 'cert-bytes')

    let service = await reopenWithDialogs(workspace, pickFiles([transcript]))
    const first = await service.addLibraryFiles()
    expect(first.added).toHaveLength(1)
    const existing = first.added[0]!

    // 再次上传同一文件：只提示重复，不写新行。
    service = await reopenWithDialogs(workspace, pickFiles([transcript]))
    const second = await service.addLibraryFiles()
    expect(second.added).toEqual([])
    expect(second.duplicates).toHaveLength(1)
    expect(second.duplicates[0]!.entryId).toBe(existing.entryId)
    // 冗余副本立即回收：物理文件数保持 1。
    expect(await listLibraryFiles(workspace.libraryDir)).toHaveLength(1)

    // 混合批次：新文件进 added、重复内容进 duplicates。
    service = await reopenWithDialogs(workspace, pickFiles([transcript, certificate]))
    const mixed = await service.addLibraryFiles()
    expect(mixed.added.map((entry) => entry.fileName)).toEqual(['获奖证书.png'])
    expect(mixed.duplicates.map((entry) => entry.entryId)).toEqual([existing.entryId])
    expect(await listLibraryFiles(workspace.libraryDir)).toHaveLength(2)
  })

  it('同一次多选中的重复内容只入库一次，第二次进 duplicates', async () => {
    const workspace = await setup()
    const file = await createFile(workspace.userFiles, '身份证.pdf', 'id-bytes')
    const service = await reopenWithDialogs(workspace, pickFiles([file, file]))
    const result = await service.addLibraryFiles()
    expect(result.added).toHaveLength(1)
    expect(result.duplicates.map((entry) => entry.contentHash)).toEqual([
      result.added[0]!.contentHash
    ])
    expect(await listLibraryFiles(workspace.libraryDir)).toHaveLength(1)
  })

  it('用户取消返回 FILE_SELECTION_CANCELLED 且不产生行与副本', async () => {
    const workspace = await setup({ dialogs: cancelledDialogs })
    const thrown = await tryCall(() => workspace.service.addLibraryFiles())
    expectError(thrown)
    expect(thrown).toMatchObject({ code: 'FILE_SELECTION_CANCELLED', retryable: false })
    expect(workspace.service.listLibraryEntries().items).toEqual([])
    expect(await listLibraryFiles(workspace.libraryDir)).toEqual([])
  })

  it('上传中途复制失败：整体失败且无孤儿行与孤儿副本', async () => {
    const workspace = await setup()
    const good = await createFile(workspace.userFiles, '成绩单.pdf', 'good-bytes')
    const missing = join(workspace.userFiles, '不存在.docx')
    const service = await reopenWithDialogs(workspace, pickFiles([good, missing]))

    const thrown = await tryCall(() => service.addLibraryFiles())
    expect(thrown).toBeDefined()
    // 已复制的第一个副本被回收；数据库没有半写行。
    expect(await listLibraryFiles(workspace.libraryDir)).toEqual([])
    expect(service.listLibraryEntries().items).toEqual([])
  })
})

describe('LibraryService 元数据与标签约束', () => {
  it('编辑名称/描述/标签即时生效，updatedAt 刷新', async () => {
    const workspace = await setup()
    const file = await createFile(workspace.userFiles, '本科成绩单.pdf', 'bytes')
    const service = await reopenWithDialogs(workspace, pickFiles([file]))
    const entry = (await service.addLibraryFiles()).added[0]!

    const updated = service.updateLibraryEntry({
      entryId: entry.entryId,
      name: '本科成绩单（最新）',
      description: '大三学年成绩单',
      tags: ['成绩', '个人信息']
    })
    expect(updated.name).toBe('本科成绩单（最新）')
    expect(updated.description).toBe('大三学年成绩单')
    expect(updated.tags).toEqual(['成绩', '个人信息'])
    expect(updated.updatedAt >= entry.updatedAt).toBe(true)
    expect(service.getLibraryEntry(entry.entryId).tags).toEqual(['成绩', '个人信息'])
  })

  it('标签数量、字符与唯一约束：非法集合整体拒绝且不产生部分写入', async () => {
    const workspace = await setup()
    const file = await createFile(workspace.userFiles, '本科成绩单.pdf', 'bytes')
    const service = await reopenWithDialogs(workspace, pickFiles([file]))
    const entry = (await service.addLibraryFiles()).added[0]!
    service.updateLibraryEntry({ entryId: entry.entryId, tags: ['成绩'] })

    const tooMany = Array.from({ length: 21 }, (_, index) => `标签${index}`)
    const invalidSets = [tooMany, ['含 空格'], [''], ['x'.repeat(25)], ['成绩', '成绩']]
    for (const tags of invalidSets) {
      const thrown = await tryCall(() =>
        service.updateLibraryEntry({ entryId: entry.entryId, tags })
      )
      expectError(thrown)
      expect(thrown).toMatchObject({ code: 'LIBRARY_TAG_INVALID', retryable: false })
    }
    // 全部失败尝试后，标签保持首次合法写入的值。
    expect(service.getLibraryEntry(entry.entryId).tags).toEqual(['成绩'])
  })

  it('不存在的条目读取/编辑/删除统一 LIBRARY_ENTRY_NOT_FOUND', async () => {
    const workspace = await setup({ dialogs: pickFiles([]) })
    const missing = 'library-entry-missing'
    for (const action of [
      () => workspace.service.getLibraryEntry(missing),
      () => workspace.service.updateLibraryEntry({ entryId: missing, name: '新名' }),
      () => workspace.service.removeLibraryEntry(missing)
    ]) {
      const thrown = await tryCall(action)
      expectError(thrown)
      expect(thrown).toMatchObject({ code: 'LIBRARY_ENTRY_NOT_FOUND', retryable: false })
    }
  })

  it('未登录统一 AUTH_REQUIRED', async () => {
    const { host, logout } = createHost('user-a')
    const rootDir = await mkdtemp(join(tmpdir(), 'easyfill-library-service-'))
    const service = new LibraryService({
      dbPath: join(rootDir, 'easyfill.db'),
      libraryRootDir: join(rootDir, 'library'),
      sessionHost: host,
      dialogs: cancelledDialogs
    })
    activeWorkspaces.push({
      rootDir,
      libraryDir: join(rootDir, 'library'),
      userFiles: rootDir,
      service
    })
    logout()
    for (const action of [
      () => service.listLibraryEntries(),
      () => service.getLibraryEntry('any'),
      () => service.addLibraryFiles()
    ]) {
      const thrown = await tryCall(action)
      expect(thrown).toMatchObject({ code: 'AUTH_REQUIRED', retryable: false })
    }
  })
})

describe('LibraryService 删除：副本清理成功才提交', () => {
  it('删除成功后行与物理副本都消失', async () => {
    const workspace = await setup()
    const file = await createFile(workspace.userFiles, '本科成绩单.pdf', 'bytes')
    const service = await reopenWithDialogs(workspace, pickFiles([file]))
    const entry = (await service.addLibraryFiles()).added[0]!
    expect(await listLibraryFiles(workspace.libraryDir)).toHaveLength(1)

    await service.removeLibraryEntry(entry.entryId)

    expect(await listLibraryFiles(workspace.libraryDir)).toEqual([])
    expect(service.listLibraryEntries().items).toEqual([])
    const thrown = await tryCall(() => service.getLibraryEntry(entry.entryId))
    expect(thrown).toMatchObject({ code: 'LIBRARY_ENTRY_NOT_FOUND' })
  })

  it('注入删除失败：回滚保持条目并抛 LIBRARY_FILE_CLEANUP_FAILED（retryable）', async () => {
    const workspace = await setup()
    const file = await createFile(workspace.userFiles, '本科成绩单.pdf', 'bytes')
    // 真实复制 + 注入暂存删除失败：模拟磁盘占用等清理故障。
    // 新删除流程为"事务外物化清理"：改名暂存成功但 unlink 失败 → 恢复原名保留条目。
    const realStore = createLibraryFileStore(workspace.libraryDir)
    const failingStore: LibraryFileStore = {
      ...realStore,
      stageForRemoval: async (storageKey) => {
        const staged = await realStore.stageForRemoval(storageKey)
        return {
          unlink: async () => {
            await staged.restore()
            throw new Error('injected unlink failure')
          },
          restore: staged.restore
        }
      }
    }
    const rootDir = workspace.rootDir
    const service = new LibraryService({
      dbPath: join(rootDir, 'easyfill.db'),
      libraryRootDir: workspace.libraryDir,
      sessionHost: createHost('user-a').host,
      store: failingStore,
      dialogs: pickFiles([file])
    })
    activeWorkspaces.push({ ...workspace, service })

    const entry = (await service.addLibraryFiles()).added[0]!
    expect(await listLibraryFiles(workspace.libraryDir)).toHaveLength(1)

    const thrown = await tryCall(() => service.removeLibraryEntry(entry.entryId))
    expectError(thrown)
    expect(thrown).toMatchObject({
      code: 'LIBRARY_FILE_CLEANUP_FAILED',
      retryable: true
    })
    // 事务回滚：条目行仍在、物理副本仍在，用户可重试删除。
    expect(service.getLibraryEntry(entry.entryId).entryId).toBe(entry.entryId)
    expect(await listLibraryFiles(workspace.libraryDir)).toHaveLength(1)
  })
})

describe('LibraryService owner 隔离与筛选', () => {
  it('两个 owner 互不可见、互不触发重复提示', async () => {
    const workspace = await setup()
    const file = await createFile(workspace.userFiles, '本科成绩单.pdf', 'shared-bytes')
    const dbPath = join(workspace.rootDir, 'shared.db')
    const libraryDir = join(workspace.rootDir, 'shared-library')

    // owner A 上传同一份内容。
    const serviceA = new LibraryService({
      dbPath,
      libraryRootDir: libraryDir,
      sessionHost: createHost('user-a').host,
      dialogs: pickFiles([file])
    })
    activeWorkspaces.push({ ...workspace, libraryDir, service: serviceA })
    const added = (await serviceA.addLibraryFiles()).added
    expect(added).toHaveLength(1)

    // owner B（独立连接、同一库文件）：列表不可见、按 ID 读不到、同内容不算重复。
    const serviceB = new LibraryService({
      dbPath,
      libraryRootDir: libraryDir,
      sessionHost: createHost('user-b').host,
      dialogs: pickFiles([file])
    })
    activeWorkspaces.push({ ...workspace, libraryDir, service: serviceB })
    expect(serviceB.listLibraryEntries().items).toEqual([])
    const denied = await tryCall(() => serviceB.getLibraryEntry(added[0]!.entryId))
    expect(denied).toMatchObject({ code: 'LIBRARY_ENTRY_NOT_FOUND' })
    const uploadB = await serviceB.addLibraryFiles()
    expect(uploadB.duplicates).toEqual([])
    expect(uploadB.added).toHaveLength(1)

    // A 删除自己的条目对 B 无影响（B 的行与副本仍在）。
    await serviceA.removeLibraryEntry(added[0]!.entryId)
    expect(serviceB.listLibraryEntries().items).toHaveLength(1)
  })

  it('tag 精确筛选与 keyword 名称搜索透传仓储', async () => {
    const workspace = await setup()
    const transcript = await createFile(workspace.userFiles, '本科成绩单.pdf', 'a')
    const resume = await createFile(workspace.userFiles, '个人简历.docx', 'b')
    const service = await reopenWithDialogs(workspace, pickFiles([transcript, resume]))
    const result = await service.addLibraryFiles()
    service.updateLibraryEntry({
      entryId: result.added.find((entry) => entry.fileName === '本科成绩单.pdf')!.entryId,
      tags: ['个人信息']
    })

    const tagged = service.listLibraryEntries({ tag: '个人信息' })
    expect(tagged.items.map((entry) => entry.name)).toEqual(['本科成绩单'])
    const searched = service.listLibraryEntries({ keyword: '简历' })
    expect(searched.items.map((entry) => entry.name)).toEqual(['个人简历'])
    expect(service.listLibraryEntries({ tag: '证件' }).items).toEqual([])

    // 步骤 8 分页参数透传仓储：缺省入参等价于第 1 页、每页 20 条（契约默认值）；
    // 显式分页参数按页大小闭集取值并原样回显在分页信封中。
    expect(service.listLibraryEntries()).toMatchObject({ total: 2, page: 1, pageSize: 20 })
    const paged = service.listLibraryEntries({ page: 1, pageSize: 5 })
    expect(paged).toMatchObject({ total: 2, page: 1, pageSize: 5 })
    expect(paged.items).toHaveLength(2)
  })
})

describe('LibraryService 契约负向断言', () => {
  it('出参条目不携带 storageKey 或任何路径形态字段', async () => {
    const workspace = await setup()
    const file = await createFile(workspace.userFiles, '本科成绩单.pdf', 'bytes')
    const service = await reopenWithDialogs(workspace, pickFiles([file]))
    const entry = (await service.addLibraryFiles()).added[0]!
    service.updateLibraryEntry({ entryId: entry.entryId, tags: ['个人信息'] })

    const outputs = [
      entry,
      service.getLibraryEntry(entry.entryId),
      ...service.listLibraryEntries().items
    ]
    for (const output of outputs) {
      expect(Object.keys(output).includes('storageKey')).toBe(false)
      expect(libraryEntrySchema.safeParse(output).success).toBe(true)
    }
    // 序列化结果不含本地路径（契约无路径字段的传输级保证）。
    const serialized = JSON.stringify(service.listLibraryEntries().items)
    expect(serialized.includes(workspace.rootDir)).toBe(false)
    expect(serialized.includes(workspace.libraryDir)).toBe(false)
    expect(serialized.includes('storageKey')).toBe(false)
  })
})
