import type { Session } from '@shared/contracts/auth'
import type {
  LibraryConflict,
  LibraryEntry,
  LibraryQuery,
  LibraryUpdateInput
} from '@shared/contracts/library'
import {
  LIBRARY_TAG_MAX_COUNT,
  LIBRARY_TAG_MAX_LENGTH,
  libraryTagSchema
} from '@shared/contracts/library'
import { createEasyFillError, type EasyFillError } from '@shared/errors'
import { MOCK_TIME } from '../mocks/mock-fixtures'

// 资料库过渡服务（阶段 2 步骤 7 将替换为真实存储，此处为过渡实现）。
//
// 本类把退役前内存 Mock 服务的资料库五方法与内存状态原样搬入：夹具同源、
// 行为等价（tag 精确匹配、keyword 名称包含匹配、上传批次号递增、重复内容进入
// duplicates 提示不静默去重、条目 ID 单调递增删除不回收）。真实文件对话框、
// library-file-store 副本与三表仓储都在步骤 7 落地，届时整体替换本文件。
//
// 会话边界：资料库方法要求已登录（AUTH_REQUIRED）。会话真身仍在 EasyFillService，
// 本类通过构造注入的会话宿主接口取登录态，避免两份内存会话产生双源真相。

/** 会话宿主：由 EasyFillService 提供，未登录时统一抛 AUTH_REQUIRED。 */
export interface LibrarySessionHost {
  assertSession(): Session
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

function taskError(code: string, message: string, retryable: boolean): EasyFillError {
  return createEasyFillError(code, message, retryable)
}

// ---------- 资料库夹具（自 mock-fixtures 原样迁入，供过渡实现与测试复用） ----------

// 供重复上传提示复用的固定内容 Hash：夹具条目 1 与 Mock 上传的第 1 个文件"内容相同"。
export const MOCK_LIBRARY_DUPLICATE_HASH = 'sha256-library-transcript-v1'

// 固定四条初始条目：覆盖 PDF/DOCX/XLSX/PNG 四类与不同标签组合，ID 固定供单测复用。
const mockLibraryEntries: LibraryEntry[] = [
  {
    entryId: 'library-entry-1',
    name: '本科成绩单',
    description: '大三学年中文成绩单扫描件',
    tags: ['成绩', '个人信息'],
    fileName: '本科成绩单.pdf',
    extension: '.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 348_160,
    contentHash: MOCK_LIBRARY_DUPLICATE_HASH,
    createdAt: MOCK_TIME,
    updatedAt: MOCK_TIME
  },
  {
    entryId: 'library-entry-2',
    name: '个人简历',
    description: '用于奖学金申请的最新版简历',
    tags: ['个人信息', '实习'],
    fileName: '个人简历.docx',
    extension: '.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    sizeBytes: 84_120,
    contentHash: 'sha256-library-resume-v1',
    createdAt: MOCK_TIME,
    updatedAt: MOCK_TIME
  },
  {
    entryId: 'library-entry-3',
    name: '家庭收入明细',
    tags: ['财务'],
    fileName: '家庭收入明细.xlsx',
    extension: '.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    sizeBytes: 23_040,
    contentHash: 'sha256-library-income-v1',
    createdAt: MOCK_TIME,
    updatedAt: MOCK_TIME
  },
  {
    entryId: 'library-entry-4',
    name: '学生证扫描件',
    tags: ['证件', '个人信息'],
    fileName: '学生证.png',
    extension: '.png',
    mimeType: 'image/png',
    sizeBytes: 1_204_736,
    contentHash: 'sha256-library-student-id-v1',
    createdAt: MOCK_TIME,
    updatedAt: MOCK_TIME
  }
]

// Mock 上传文件描述：只携带元数据，entryId/tags/时间戳由服务写入状态时补齐。
interface MockLibraryUploadFile {
  name: string
  fileName: string
  extension: string
  mimeType: string
  sizeBytes: number
  contentHash: string
}

// Mock 上传固定携带三个文件（不弹对话框、不读磁盘，内容 Hash 为夹具字面值）：
// 1. 成绩单与夹具条目 1 内容相同，从第一次上传起就命中重复提示（夹具预置相同 Hash）；
// 2. 申请书 Hash 固定，首次为新条目、再次上传即判为重复（首次上传预置相同 Hash）；
// 3. 获奖证书 Hash 按上传批次递增，永远视为新内容，保证 added 与 duplicates 并存。
function createMockLibraryUploadFiles(batch: number): MockLibraryUploadFile[] {
  return [
    {
      name: '本科成绩单',
      fileName: '本科成绩单.pdf',
      extension: '.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 348_160,
      contentHash: MOCK_LIBRARY_DUPLICATE_HASH
    },
    {
      name: '奖学金申请书',
      fileName: '奖学金申请书.docx',
      extension: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 65_536,
      contentHash: 'sha256-library-application-v1'
    },
    {
      name: `获奖证书 ${batch}`,
      fileName: `获奖证书-${batch}.png`,
      extension: '.png',
      mimeType: 'image/png',
      sizeBytes: 524_288,
      contentHash: `sha256-library-certificate-v${batch}`
    }
  ]
}

export class LibraryService {
  // 资料库（仅元数据）内存状态独立于任务状态维护；条目 ID 单调递增，删除不回收编号。
  private libraryEntries = clone(mockLibraryEntries)
  private libraryEntrySeq = mockLibraryEntries.length
  private libraryUploadCount = 0

  constructor(private readonly host: LibrarySessionHost) {}

  addLibraryFiles(): LibraryConflict {
    this.host.assertSession()
    // Mock 上传固定来自夹具（每次调用批次号递增），全程不接触文件系统；
    // contentHash 是夹具字面值，仅用于重复提示演示。
    this.libraryUploadCount += 1
    const added: LibraryEntry[] = []
    const duplicates: LibraryEntry[] = []
    for (const upload of createMockLibraryUploadFiles(this.libraryUploadCount)) {
      // 相同 contentHash 视为重复内容：如实进入 duplicates 提示，不静默去重也不重复写入状态。
      const existing = this.libraryEntries.find((entry) => entry.contentHash === upload.contentHash)
      if (existing) {
        duplicates.push(clone(existing))
        continue
      }
      this.libraryEntrySeq += 1
      const entry: LibraryEntry = {
        entryId: `library-entry-${this.libraryEntrySeq}`,
        name: upload.name,
        fileName: upload.fileName,
        extension: upload.extension,
        mimeType: upload.mimeType,
        sizeBytes: upload.sizeBytes,
        contentHash: upload.contentHash,
        tags: [],
        createdAt: MOCK_TIME,
        updatedAt: MOCK_TIME
      }
      // 新条目置顶展示，与任务列表"最新在前"保持一致。
      this.libraryEntries = [entry, ...this.libraryEntries]
      added.push(entry)
    }
    return { added: clone(added), duplicates: clone(duplicates) }
  }

  listLibraryEntries(query?: LibraryQuery): LibraryEntry[] {
    this.host.assertSession()
    // tag 为精确匹配，keyword 只对名称做包含匹配；空查询返回全量。
    const keyword = query?.keyword?.trim().toLowerCase()
    return clone(
      this.libraryEntries.filter((entry) => {
        const tagMatched = !query?.tag || entry.tags.includes(query.tag)
        const nameMatched = !keyword || entry.name.toLowerCase().includes(keyword)
        return tagMatched && nameMatched
      })
    )
  }

  getLibraryEntry(entryId: string): LibraryEntry {
    this.host.assertSession()
    return clone(this.findLibraryEntry(entryId))
  }

  updateLibraryEntry(input: LibraryUpdateInput): LibraryEntry {
    this.host.assertSession()
    const entry = this.findLibraryEntry(input.entryId)
    // 标签先整体校验再写入：任一非法标签都拒绝本次更新，不产生部分写入。
    this.assertLibraryTagsValid(input.tags)
    if (input.name !== undefined) entry.name = input.name
    if (input.description !== undefined) entry.description = input.description
    if (input.tags !== undefined) entry.tags = [...input.tags]
    entry.updatedAt = MOCK_TIME
    return clone(entry)
  }

  removeLibraryEntry(entryId: string): void {
    this.host.assertSession()
    // 直接成功并清理内存状态；条目不存在时按幂等成功处理（真实副本清理属步骤 7）。
    this.libraryEntries = this.libraryEntries.filter((entry) => entry.entryId !== entryId)
  }

  private findLibraryEntry(entryId: string): LibraryEntry {
    const entry = this.libraryEntries.find((item) => item.entryId === entryId)
    if (!entry) throw taskError('LIBRARY_ENTRY_NOT_FOUND', '未找到指定资料条目', false)
    return entry
  }

  // 直接调用 Service（绕过 IPC Zod 边界）时的纵深防御：标签集合必须整体合法。
  private assertLibraryTagsValid(tags: string[] | undefined): void {
    if (!tags) return
    if (tags.length > LIBRARY_TAG_MAX_COUNT) {
      throw taskError('LIBRARY_TAG_INVALID', `标签最多 ${LIBRARY_TAG_MAX_COUNT} 个`, false)
    }
    for (const tag of tags) {
      if (!libraryTagSchema.safeParse(tag).success) {
        throw taskError(
          'LIBRARY_TAG_INVALID',
          `标签“${tag}”不合法：不能为空、含空格或超过 ${LIBRARY_TAG_MAX_LENGTH} 个字符`,
          false
        )
      }
    }
  }
}
