import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EasyFillError } from '@shared/errors'
import { isEasyFillError } from '@shared/errors'
import { LIBRARY_FILE_WHITELIST, createLibraryFileStore } from './index'

// 每个用例使用独立的临时根目录与源文件目录，绝不触碰真实 userData 或仓库文件。
let rootDir: string
let sourceDir: string

beforeEach(async () => {
  rootDir = await mkdtemp(path.join(tmpdir(), 'easyfill-library-store-'))
  sourceDir = await mkdtemp(path.join(tmpdir(), 'easyfill-library-sources-'))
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

describe('createLibraryFileStore 资料库文件存储', () => {
  describe('copyIntoLibrary', () => {
    it('复制来源文件并返回日期分桶 storageKey、大小与流式 SHA-256', async () => {
      const store = createLibraryFileStore(rootDir)
      const content = Buffer.from('library transcript bytes')
      const sourcePath = await writeSource('本科成绩单.pdf', content)

      const result = await store.copyIntoLibrary(sourcePath)

      // storageKey 布局：<yyyy>/<mm>/<uuid>.<ext>（北京日期分桶 + UUID + 保留扩展名）。
      expect(result.storageKey).toMatch(/^20\d{2}\/(0[1-9]|1[0-2])\/[0-9a-f-]{36}\.pdf$/)
      expect(result.fileName).toBe('本科成绩单.pdf')
      expect(result.extension).toBe('.pdf')
      expect(result.mimeType).toBe(LIBRARY_FILE_WHITELIST['.pdf'])
      expect(result.sizeBytes).toBe(content.byteLength)
      expect(result.contentHash).toBe(createHash('sha256').update(content).digest('hex'))
      // 副本真实存在且字节与源一致。
      expect(await readFile(store.resolve(result.storageKey))).toEqual(content)
    })

    it('分桶日期按北京时间取段：UTC 月末午后归入北京次月', async () => {
      // UTC 2026-08-31 18:30 即北京 2026-09-01 02:30：桶日期必须是北京日期 2026/09，
      // 而非 UTC 日期 2026/08（全库时间口径为北京时间，午夜/月末边界相差 8 小时）。
      // fake timers 只替换 Date 与定时器，真实 fs 异步复制不受影响。
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-08-31T18:30:00.000Z'))
      try {
        const store = createLibraryFileStore(rootDir)
        const sourcePath = await writeSource('时区边界.pdf', Buffer.from('tz-boundary-bytes'))
        const result = await store.copyIntoLibrary(sourcePath)
        expect(result.storageKey.startsWith('2026/09/')).toBe(true)
        // 副本真实落盘在对应北京年月桶内。
        expect(await readFile(store.resolve(result.storageKey))).toEqual(
          Buffer.from('tz-boundary-bytes')
        )
      } finally {
        vi.useRealTimers()
      }
    })

    it('相同内容 Hash 稳定且重复复制使用不同 UUID 文件名', async () => {
      const store = createLibraryFileStore(rootDir)
      const content = Buffer.from('same-library-bytes')
      const first = await store.copyIntoLibrary(await writeSource('a.docx', content))
      const second = await store.copyIntoLibrary(await writeSource('b.docx', content))
      expect(first.storageKey).not.toBe(second.storageKey)
      expect(first.contentHash).toBe(second.contentHash)
    })

    it('不同内容产生不同的 SHA-256', async () => {
      const store = createLibraryFileStore(rootDir)
      const first = await store.copyIntoLibrary(
        await writeSource('a.txt', Buffer.from('content-one'))
      )
      const second = await store.copyIntoLibrary(
        await writeSource('b.txt', Buffer.from('content-two'))
      )
      expect(first.contentHash).not.toBe(second.contentHash)
    })

    it('扩展名大小写归一后按白名单接受', async () => {
      const store = createLibraryFileStore(rootDir)
      const result = await store.copyIntoLibrary(
        await writeSource('证书.PNG', Buffer.from('png-bytes'))
      )
      expect(result.extension).toBe('.png')
      expect(result.mimeType).toBe('image/png')
    })

    it('拒绝白名单外扩展名与无扩展名文件且不创建目录', async () => {
      const store = createLibraryFileStore(rootDir)
      const exe = await writeSource('工具.exe', Buffer.from('exe'))
      const noExt = await writeSource('README', Buffer.from('none'))
      await expect(store.copyIntoLibrary(exe)).rejects.toMatchObject({
        code: 'FILE_UNSUPPORTED'
      })
      await expect(store.copyIntoLibrary(noExt)).rejects.toMatchObject({
        code: 'FILE_UNSUPPORTED'
      })
      expect(existsSync(rootDir)).toBe(true)
      expect(await readdir(rootDir)).toEqual([])
    })

    it('源文件不存在时复制失败且不残留孤儿副本', async () => {
      const store = createLibraryFileStore(rootDir)
      const missing = path.join(sourceDir, '不存在.pdf')
      await expect(store.copyIntoLibrary(missing)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readdir(rootDir)).toEqual([])
    })

    it('空来源路径按非法入参拒绝', async () => {
      const store = createLibraryFileStore(rootDir)
      await expect(store.copyIntoLibrary('')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    })
  })

  describe('resolve 与 removeObject 路径穿越拒绝', () => {
    it('穿越、绝对路径、盘符、反斜杠与非法段统一抛 INVALID_INPUT', async () => {
      const store = createLibraryFileStore(rootDir)
      const attacks = [
        '../outside.pdf',
        '2026/09/../../../outside.pdf',
        '2026/../09/uuid.pdf',
        '/etc/passwd',
        'C:/Users/easyfill/secret',
        'C:\\Users\\easyfill\\secret',
        '\\\\server\\share\\secret',
        '2026\\09\\uuid.pdf',
        '2026//09/uuid.pdf',
        '2026/./09/uuid.pdf',
        ''
      ]
      for (const storageKey of attacks) {
        // resolve 同步拒绝；removeObject 为异步删除，但校验先于任何 I/O 同步完成。
        expectThrownCode(() => store.resolve(storageKey), 'INVALID_INPUT')
        await expect(store.removeObject(storageKey)).rejects.toMatchObject({
          code: 'INVALID_INPUT'
        })
      }
    })

    it('合法 POSIX 相对存储键解析为根目录内的平台路径', () => {
      const store = createLibraryFileStore(rootDir)
      const resolved = store.resolve('2026/09/name.pdf')
      expect(resolved).toBe(path.join(rootDir, '2026', '09', 'name.pdf'))
    })
  })

  describe('removeObject', () => {
    it('删除单个副本且幂等，不影响同桶其他副本', async () => {
      const store = createLibraryFileStore(rootDir)
      const kept = await store.copyIntoLibrary(await writeSource('a.pdf', Buffer.from('a')))
      const removed = await store.copyIntoLibrary(await writeSource('b.pdf', Buffer.from('b')))

      await store.removeObject(removed.storageKey)

      expect(existsSync(store.resolve(removed.storageKey))).toBe(false)
      expect(existsSync(store.resolve(kept.storageKey))).toBe(true)
      // 再次删除不抛错（幂等），清理路径无需区分"从未存在"。
      await expect(store.removeObject(removed.storageKey)).resolves.toBeUndefined()
    })

    it('拒绝非法 storageKey，防止删除越出根目录', async () => {
      const store = createLibraryFileStore(rootDir)
      await expect(store.removeObject('../escape.pdf')).rejects.toMatchObject({
        code: 'INVALID_INPUT'
      })
      await expect(store.removeObject('/absolute/path.pdf')).rejects.toMatchObject({
        code: 'INVALID_INPUT'
      })
    })
  })
})

// 递归列出目录下全部文件相对路径（含 .trash 暂存文件），供清理与暂存断言。
async function listAllFiles(dir: string, base = dir): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const files: string[] = []
  for (const entry of entries) {
    const child = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...(await listAllFiles(child, base)))
    else files.push(path.relative(base, child))
  }
  return files.sort()
}

describe('library-file-store 边界：空文件与暂存删除', () => {
  it('0 字节文件复制前即拒绝 FILE_EMPTY，且不在存储根留下任何痕迹', async () => {
    const store = createLibraryFileStore(rootDir)
    const emptyPath = await writeSource('空文件.txt', '')
    await expect(store.copyIntoLibrary(emptyPath)).rejects.toMatchObject({
      code: 'FILE_EMPTY'
    })
    expect(await listAllFiles(rootDir)).toEqual([])
  })

  it('stageForRemoval：暂存后原键失联；restore 改回原名；unlink 后彻底清理', async () => {
    const store = createLibraryFileStore(rootDir)
    const sourcePath = await writeSource('暂存测试.pdf', 'staged-bytes')
    const stored = await store.copyIntoLibrary(sourcePath)

    const staged = await store.stageForRemoval(stored.storageKey)
    const filesAfterStage = await listAllFiles(rootDir)
    expect(filesAfterStage).toHaveLength(1)
    expect(filesAfterStage[0]).toContain('.trash-')

    await staged.restore()
    expect(existsSync(store.resolve(stored.storageKey))).toBe(true)
    expect(await listAllFiles(rootDir)).toHaveLength(1)

    const stagedAgain = await store.stageForRemoval(stored.storageKey)
    await stagedAgain.unlink()
    expect(await listAllFiles(rootDir)).toEqual([])
  })
})
