import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TaskFileRole } from '@shared/contracts/task'
import type { EasyFillError } from '@shared/errors'
import { isEasyFillError } from '@shared/errors'
import { SOURCE_FILE_WHITELIST, TARGET_WORKBOOK_WHITELIST, createTaskFileStore } from './index'

// 每个用例使用独立的临时根目录与源文件目录，绝不触碰真实 userData 或仓库文件。
let rootDir: string
let sourceDir: string

beforeEach(async () => {
  rootDir = await mkdtemp(path.join(tmpdir(), 'easyfill-task-store-'))
  sourceDir = await mkdtemp(path.join(tmpdir(), 'easyfill-task-sources-'))
})

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true })
  await rm(sourceDir, { recursive: true, force: true })
})

async function writeSource(fileName: string, content: string | Buffer): Promise<string> {
  const sourcePath = path.join(sourceDir, fileName)
  await writeFile(sourcePath, content)
  return sourcePath
}

// 捕获同步抛出的错误对象并断言其错误码，保证同类拒绝统一为同一错误信封。
function expectThrownCode(action: () => unknown, code: string): void {
  let captured: unknown
  try {
    action()
  } catch (error) {
    captured = error
  }
  expect(captured).toBeDefined()
  expect(isEasyFillError(captured)).toBe(true)
  expect((captured as EasyFillError).code).toBe(code)
}

function filesDirOf(taskId: string): string {
  return path.join(rootDir, 'tasks', taskId, 'files')
}

describe('createTaskFileStore 任务文件存储', () => {
  describe('ensureTaskDir', () => {
    it('创建 tasks/<taskId>/files 结构并返回任务目录绝对路径', async () => {
      const store = createTaskFileStore(rootDir)
      const dirPath = await store.ensureTaskDir('task-a1')
      expect(dirPath).toBe(path.join(rootDir, 'tasks', 'task-a1'))
      expect(existsSync(path.join(dirPath, 'files'))).toBe(true)
    })

    it.each(['', '.', '..', 'a/b', 'a\\b', '../escape', 'C:evil', 'task id'])(
      '拒绝非法 taskId（%s）且不产生目录副作用',
      async (taskId) => {
        const store = createTaskFileStore(rootDir)
        await expect(store.ensureTaskDir(taskId)).rejects.toMatchObject({
          code: 'INVALID_INPUT'
        })
        expect(existsSync(path.join(rootDir, 'tasks'))).toBe(false)
      }
    )
  })

  describe('copyIntoTask', () => {
    it('复制来源文件并返回 pathRef、sizeBytes 与流式 SHA-256', async () => {
      const store = createTaskFileStore(rootDir)
      const content = Buffer.from('easyfill source content')
      const sourcePath = await writeSource('个人信息.xlsx', content)

      const result = await store.copyIntoTask('task-a1', sourcePath, 'source')

      expect(result.pathRef).toMatch(/^tasks\/task-a1\/files\/[0-9a-f-]{36}\.xlsx$/)
      expect(result.sizeBytes).toBe(content.byteLength)
      expect(result.contentHash).toBe(createHash('sha256').update(content).digest('hex'))
      expect(result.extension).toBe('.xlsx')
      expect(result.mimeType).toBe(SOURCE_FILE_WHITELIST['.xlsx'])
      // 副本真实存在且字节与源一致
      expect(await readFile(store.resolve(result.pathRef))).toEqual(content)
    })

    it('目标工作簿角色接受 .xlsx 并返回白名单口径的 MIME', async () => {
      const store = createTaskFileStore(rootDir)
      const sourcePath = await writeSource('奖学金申请.xlsx', Buffer.from('target'))
      const result = await store.copyIntoTask('task-a1', sourcePath, 'target_workbook')
      expect(result.mimeType).toBe(TARGET_WORKBOOK_WHITELIST['.xlsx'])
      expect(store.resolve(result.pathRef)).toBe(
        path.join(rootDir, 'tasks', 'task-a1', 'files', path.basename(result.pathRef))
      )
    })

    it('扩展名大小写归一后按白名单接受', async () => {
      const store = createTaskFileStore(rootDir)
      const sourcePath = await writeSource('奖学金申请.XLSX', Buffer.from('target'))
      const result = await store.copyIntoTask('task-a1', sourcePath, 'target_workbook')
      expect(result.extension).toBe('.xlsx')
    })

    it('同任务重复复制使用不同 UUID 文件名且相同内容 Hash 稳定', async () => {
      const store = createTaskFileStore(rootDir)
      const content = Buffer.from('same-bytes')
      const first = await store.copyIntoTask(
        'task-a1',
        await writeSource('a.xlsx', content),
        'source'
      )
      const second = await store.copyIntoTask(
        'task-a1',
        await writeSource('b.xlsx', content),
        'source'
      )
      expect(first.pathRef).not.toBe(second.pathRef)
      expect(first.contentHash).toBe(second.contentHash)
      expect(existsSync(store.resolve(first.pathRef))).toBe(true)
      expect(existsSync(store.resolve(second.pathRef))).toBe(true)
    })

    it('不同内容产生不同的 SHA-256', async () => {
      const store = createTaskFileStore(rootDir)
      const first = await store.copyIntoTask(
        'task-a1',
        await writeSource('a.txt', Buffer.from('content-one')),
        'source'
      )
      const second = await store.copyIntoTask(
        'task-a1',
        await writeSource('b.txt', Buffer.from('content-two')),
        'source'
      )
      expect(first.contentHash).not.toBe(second.contentHash)
    })

    it('源文件不存在时复制失败且不残留孤儿副本', async () => {
      const store = createTaskFileStore(rootDir)
      const missing = path.join(sourceDir, '不存在.xlsx')
      await expect(store.copyIntoTask('task-a1', missing, 'source')).rejects.toMatchObject({
        code: 'ENOENT'
      })
      expect(await readdir(filesDirOf('task-a1'))).toEqual([])
    })

    it('源被占用或不可读取（目录充当源）时复制失败且不残留副本', async () => {
      const store = createTaskFileStore(rootDir)
      // macOS/Linux 对目录充当源分别报 EPERM/EISDIR，统一断言失败与清理结果。
      // fs/promises 的 mkdir 非 recursive 时返回 undefined，这里显式拼路径再创建。
      const occupied = path.join(sourceDir, 'occupied.xlsx')
      await mkdir(occupied)
      await expect(store.copyIntoTask('task-a1', occupied, 'source')).rejects.toThrow()
      expect(await readdir(filesDirOf('task-a1'))).toEqual([])
    })

    it('目标工作簿角色拒绝白名单外扩展名且不创建目录', async () => {
      const store = createTaskFileStore(rootDir)
      const pdf = await writeSource('说明.pdf', Buffer.from('pdf'))
      const txt = await writeSource('说明.txt', Buffer.from('txt'))
      await expect(store.copyIntoTask('task-a1', pdf, 'target_workbook')).rejects.toMatchObject({
        code: 'FILE_UNSUPPORTED'
      })
      await expect(store.copyIntoTask('task-a1', txt, 'target_workbook')).rejects.toMatchObject({
        code: 'FILE_UNSUPPORTED'
      })
      expect(existsSync(path.join(rootDir, 'tasks'))).toBe(false)
    })

    it('来源角色拒绝白名单外扩展名与无扩展名文件，错误点名具体文件', async () => {
      const store = createTaskFileStore(rootDir)
      const exe = await writeSource('工具.exe', Buffer.from('exe'))
      const noExt = await writeSource('README', Buffer.from('none'))
      await expect(store.copyIntoTask('task-a1', exe, 'source')).rejects.toMatchObject({
        code: 'FILE_UNSUPPORTED',
        // 点名【2026-09】：消息与 details 都携带文件名，调用方直接定位元凶
        message: expect.stringContaining('工具.exe'),
        details: { fileName: '工具.exe' }
      })
      await expect(store.copyIntoTask('task-a1', noExt, 'source')).rejects.toMatchObject({
        code: 'FILE_UNSUPPORTED'
      })
    })

    it('Markdown 来源按 text/plain 纳入白名单【2026-09】', async () => {
      const store = createTaskFileStore(rootDir)
      // 白名单映射：.md 与别名扩展名 .markdown 同为 text/plain
      // （Markdown 本质纯文本，后端适配同口径）
      expect(SOURCE_FILE_WHITELIST['.md']).toBe('text/plain')
      expect(SOURCE_FILE_WHITELIST['.markdown']).toBe('text/plain')
      const md = await writeSource('生成简历.md', Buffer.from('# 个人简历\n\n正文', 'utf8'))
      const result = await store.copyIntoTask('task-a1', md, 'source')
      expect(result.mimeType).toBe('text/plain')
      expect(result.extension).toBe('.md')
      // 别名扩展名走同一口径：MIME 归一为 text/plain，扩展名保留原样
      const markdown = await writeSource('生成简历.markdown', Buffer.from('# 个人简历', 'utf8'))
      const aliasResult = await store.copyIntoTask('task-a1', markdown, 'source')
      expect(aliasResult.mimeType).toBe('text/plain')
      expect(aliasResult.extension).toBe('.markdown')
    })

    it('空来源路径与未知角色按非法入参拒绝', async () => {
      const store = createTaskFileStore(rootDir)
      const sourcePath = await writeSource('a.xlsx', Buffer.from('x'))
      await expect(store.copyIntoTask('task-a1', '', 'source')).rejects.toMatchObject({
        code: 'INVALID_INPUT'
      })
      await expect(
        store.copyIntoTask('task-a1', sourcePath, 'other' as TaskFileRole)
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    })
  })

  describe('resolve 路径穿越拒绝', () => {
    it('穿越、绝对路径、盘符、反斜杠与非法段统一抛 INVALID_INPUT', () => {
      const store = createTaskFileStore(rootDir)
      const attacks = [
        '../outside.txt',
        'tasks/../tasks/t1/files/a.xlsx',
        '/etc/passwd',
        'C:/Users/easyfill/secret',
        'C:\\Users\\easyfill\\secret',
        '\\\\server\\share\\secret',
        'tasks\\t1\\files\\a.xlsx',
        '..\\..\\etc\\passwd',
        'tasks//t1/files/a.xlsx',
        'tasks/./t1/files/a.xlsx',
        ''
      ]
      for (const pathRef of attacks) {
        expectThrownCode(() => store.resolve(pathRef), 'INVALID_INPUT')
      }
    })

    it('合法 POSIX 相对引用解析为根目录内的平台路径', () => {
      const store = createTaskFileStore(rootDir)
      const resolved = store.resolve('tasks/task-a1/files/name.xlsx')
      expect(resolved).toBe(path.join(rootDir, 'tasks', 'task-a1', 'files', 'name.xlsx'))
    })
  })

  describe('removeTaskDir', () => {
    it('递归删除整个任务目录且幂等', async () => {
      const store = createTaskFileStore(rootDir)
      const result = await store.copyIntoTask(
        'task-a1',
        await writeSource('a.xlsx', Buffer.from('x')),
        'source'
      )
      const taskDir = path.join(rootDir, 'tasks', 'task-a1')
      expect(existsSync(taskDir)).toBe(true)

      await store.removeTaskDir('task-a1')

      expect(existsSync(taskDir)).toBe(false)
      expect(existsSync(store.resolve(result.pathRef))).toBe(false)
      // 再次删除不抛错（幂等），清理路径无需区分“从未创建”
      await expect(store.removeTaskDir('task-a1')).resolves.toBeUndefined()
    })

    it('只删除目标任务目录，兄弟任务不受影响', async () => {
      const store = createTaskFileStore(rootDir)
      const a = await store.copyIntoTask(
        'task-a',
        await writeSource('a.txt', Buffer.from('a')),
        'source'
      )
      const b = await store.copyIntoTask(
        'task-b',
        await writeSource('b.txt', Buffer.from('b')),
        'source'
      )
      await store.removeTaskDir('task-a')
      expect(existsSync(store.resolve(a.pathRef))).toBe(false)
      expect(existsSync(store.resolve(b.pathRef))).toBe(true)
    })

    it('拒绝非法 taskId，防止删除越出根目录', async () => {
      const store = createTaskFileStore(rootDir)
      await expect(store.removeTaskDir('../escape')).rejects.toMatchObject({
        code: 'INVALID_INPUT'
      })
      await expect(store.removeTaskDir('')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    })
  })
})
