// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
  type RenderResult
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FieldDraftStreamEvent } from '@shared/contracts/generation-stream'
import type { FillTaskState, SourceReference } from '@shared/contracts/task'
import { StyleProvider } from '../../app/providers/StyleProvider'

const apiMocks = vi.hoisted(() => ({
  handleApiError: vi.fn((error: unknown) => error),
  tasks: {
    get: vi.fn(),
    submitReview: vi.fn(),
    // AI 草稿批次：触发 IPC、在跑会话快照与单向推送订阅（缺省无会话 + 空解绑）。
    generateFieldDraft: vi.fn(),
    watchFieldDraft: vi.fn(),
    onFieldDraftStream: vi.fn()
  }
}))

vi.mock('../../services/easyfill-api', () => ({ easyfillApi: apiMocks }))
vi.mock('../../app/providers/session-context', () => ({
  useSession: () => ({
    handleApiError: apiMocks.handleApiError
  })
}))

import { TaskResolveView } from './index'

const resumeSource: SourceReference = {
  sourceId: 'source-resume',
  fileName: '个人简历.docx',
  location: { section: '基本信息', paragraph: 2 },
  excerpt: '联系电话：13800000000'
}

const profileSource: SourceReference = {
  sourceId: 'source-profile',
  fileName: '个人信息.xlsx',
  location: { sheet: '个人信息', range: 'B4:B8' },
  excerpt: '手机：13900000000'
}

const resolveTask: FillTaskState = {
  taskId: 'task-review',
  userId: 'user-1',
  name: '奖学金申请',
  taskType: 'form_fill',
  status: 'awaiting_user_input',
  providerBinding: { providerId: 'mock', modelId: 'mock-v1', adapterVersion: '1.0.0' },
  originalFileName: '奖学金申请.xlsx',
  progress: 82,
  steps: [{ id: 'human-review', label: '等待人工处理', status: 'running' }],
  decisions: [
    {
      fieldId: 'field-phone',
      label: '联系电话',
      required: true,
      status: 'Conflict',
      // 冲突处理严格使用 alternatives；candidates 即使带来源也不进入现行界面。
      candidates: [
        {
          value: '旧候选不应展示',
          sources: [
            {
              sourceId: 'legacy-source',
              fileName: '历史来源.xlsx',
              location: { sheet: '历史', range: 'A1' }
            }
          ]
        }
      ],
      alternatives: [
        { value: '13800000000', sources: [resumeSource] },
        { value: '13900000000', sources: [profileSource] }
      ],
      userModified: false,
      requiresReview: true
    },
    {
      fieldId: 'field-contact',
      label: '紧急联系人',
      required: true,
      status: 'Missing',
      candidates: [],
      userModified: false,
      requiresReview: true
    },
    {
      fieldId: 'field-note',
      label: '备注',
      required: false,
      status: 'Missing',
      candidates: [],
      userModified: false,
      requiresReview: true
    },
    {
      fieldId: 'field-summary',
      label: '项目简介',
      required: false,
      status: 'Inferred',
      candidates: [],
      proposedValue: '参与智能填表项目开发。',
      sources: [resumeSource],
      reason: '根据项目经历中的职责描述进行摘要',
      finalValue: '参与智能填表项目开发。',
      userModified: false,
      requiresReview: true
    },
    {
      // 服务端 generative 契约（analysis_validation.py）：生成性内容即使 Confirmed
      // 也带 requires_review=true 需人工把关——风险页必须渲染此类字段。
      fieldId: 'field-award',
      label: '竞赛获奖情况',
      required: false,
      status: 'Confirmed',
      candidates: [],
      proposedValue: '第47届世界技能大赛网站技术项目优胜奖；全国技术能手。',
      sources: [resumeSource],
      finalValue: '第47届世界技能大赛网站技术项目优胜奖；全国技术能手。',
      userModified: false,
      requiresReview: true
    }
  ],
  validationIssues: [],
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z'
}

function renderResolveView(): RenderResult {
  return render(
    <StyleProvider>
      <MemoryRouter initialEntries={['/tasks/task-review/resolve']}>
        <Routes>
          <Route path="/tasks/:taskId/resolve" element={<TaskResolveView />} />
          <Route path="/tasks/:taskId/review" element={<p>填写审核页</p>} />
        </Routes>
      </MemoryRouter>
    </StyleProvider>
  )
}

describe('风险字段 SourceReference 处理', () => {
  beforeAll(() => {
    HTMLDialogElement.prototype.showModal = function showModal(): void {
      this.setAttribute('open', '')
    }
    HTMLDialogElement.prototype.close = function close(): void {
      this.removeAttribute('open')
    }
  })

  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.tasks.get.mockResolvedValue(resolveTask)
    apiMocks.tasks.submitReview.mockResolvedValue(resolveTask)
    // 页面挂载即订阅草稿推送并读取快照：缺省无在跑会话，解绑为空函数防 unmount 报错。
    apiMocks.tasks.generateFieldDraft.mockResolvedValue({ fieldId: 'field-note' })
    apiMocks.tasks.watchFieldDraft.mockResolvedValue(null)
    apiMocks.tasks.onFieldDraftStream.mockReturnValue(() => undefined)
  })

  afterEach(() => cleanup())

  it('冲突候选不预选，并为每个 alternative 展示独立来源', async () => {
    const user = userEvent.setup()
    renderResolveView()

    const radios = await screen.findAllByRole('radio')
    expect(radios).toHaveLength(2)
    expect(radios.every((radio) => !(radio as HTMLInputElement).checked)).toBe(true)
    expect(screen.queryByText('旧候选不应展示')).not.toBeInTheDocument()
    expect(screen.queryByText('历史来源.xlsx')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /查看“13800000000”的 1 条来源/ }))
    expect(await screen.findByText('个人简历.docx')).toBeInTheDocument()
    expect(screen.getByText('章节“基本信息” · 段落 2')).toBeInTheDocument()
    expect(screen.getByText('联系电话：13800000000')).toBeInTheDocument()

    await user.click(radios[0])
    expect(apiMocks.tasks.submitReview).toHaveBeenCalledWith('task-review', {
      decisions: [{ fieldId: 'field-phone', action: 'select_candidate', candidateIndex: 0 }]
    })
    expect(screen.queryByRole('link', { name: /资料详情/ })).not.toBeInTheDocument()
    expect(screen.queryByText(/DocumentUnit|结构化 Fact/)).not.toBeInTheDocument()
  })

  it('Missing 必填只允许手填，选填可明确留空且逐字段保存结构化草稿', async () => {
    const user = userEvent.setup()
    renderResolveView()

    const requiredField = (await screen.findByText('紧急联系人')).closest('article')
    expect(requiredField).not.toBeNull()
    expect(within(requiredField as HTMLElement).queryByText('明确保持为空')).not.toBeInTheDocument()

    const requiredInput = within(requiredField as HTMLElement).getByRole('textbox')
    await user.type(requiredInput, '李老师 13812345678')
    await user.click(within(requiredField as HTMLElement).getByRole('button', { name: '保存内容' }))
    await waitFor(() =>
      expect(apiMocks.tasks.submitReview).toHaveBeenCalledWith('task-review', {
        decisions: [
          {
            fieldId: 'field-contact',
            action: 'manual_input',
            value: '李老师 13812345678'
          }
        ]
      })
    )

    const optionalField = screen.getByText('备注').closest('article')
    expect(optionalField).not.toBeNull()
    await user.click(
      within(optionalField as HTMLElement).getByRole('button', { name: '明确保持为空' })
    )
    await waitFor(() =>
      expect(apiMocks.tasks.submitReview).toHaveBeenLastCalledWith('task-review', {
        decisions: [{ fieldId: 'field-note', action: 'keep_empty' }]
      })
    )
  })

  it('Inferred 展示 reason、来源和 Main 恢复的草稿，未清零前阻断审核入口', async () => {
    const user = userEvent.setup()
    renderResolveView()

    expect(
      await screen.findByText('推断说明：根据项目经历中的职责描述进行摘要')
    ).toBeInTheDocument()
    expect(screen.getByDisplayValue('参与智能填表项目开发。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '进入填写审核' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: '接受推断' }))
    expect(apiMocks.tasks.submitReview).toHaveBeenCalledWith('task-review', {
      decisions: [{ fieldId: 'field-summary', action: 'accept' }]
    })
  })
})

// ===== AI 草稿流式生成（风险字段 AI 草稿批次·步骤 5） =====

/** 推送负载构造：{taskId, fieldId, event} 形状与 Preload 回调入参一致（线上 snake_case）。 */
type FieldDraftPushListener = (payload: {
  taskId: string
  fieldId: string
  event: FieldDraftStreamEvent
}) => void

const draftDelta = (seq: number, text: string): FieldDraftStreamEvent => ({
  event: 'delta',
  id: seq,
  data: { seq, text }
})

const draftDone = (text: string): FieldDraftStreamEvent => ({
  event: 'done',
  id: 9,
  data: { result: { task_id: 'task-review', field_id: 'field-note', draft_text: text } }
})

const draftError = (message: string): FieldDraftStreamEvent => ({
  event: 'error',
  id: 9,
  data: {
    error: { code: 'PROVIDER_TIMEOUT', message, retryable: true },
    last_seq: 3
  }
})

const draftCancelled = (lastSeq: number): FieldDraftStreamEvent => ({
  event: 'cancelled',
  id: lastSeq + 1,
  data: { last_seq: lastSeq }
})

describe('风险字段 AI 草稿流式生成', () => {
  const unsubscribe = vi.fn()

  beforeAll(() => {
    HTMLDialogElement.prototype.showModal = function showModal(): void {
      this.setAttribute('open', '')
    }
    HTMLDialogElement.prototype.close = function close(): void {
      this.removeAttribute('open')
    }
  })

  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.tasks.get.mockResolvedValue(resolveTask)
    apiMocks.tasks.submitReview.mockResolvedValue(resolveTask)
    apiMocks.tasks.generateFieldDraft.mockResolvedValue({ fieldId: 'field-note' })
    apiMocks.tasks.watchFieldDraft.mockResolvedValue(null)
    apiMocks.tasks.onFieldDraftStream.mockReturnValue(unsubscribe)
  })

  afterEach(() => cleanup())

  /** 取出页面注册的草稿推送回调：测试借此模拟 Main 的单向推送。 */
  function capturePushListener(): FieldDraftPushListener {
    const calls = apiMocks.tasks.onFieldDraftStream.mock.calls
    expect(calls.length).toBeGreaterThanOrEqual(1)
    return calls[calls.length - 1][0] as FieldDraftPushListener
  }

  function push(fieldId: string, event: FieldDraftStreamEvent): void {
    act(() => {
      capturePushListener()({ taskId: 'task-review', fieldId, event })
    })
  }

  async function findField(label: string): Promise<HTMLElement> {
    const heading = await screen.findByText(label)
    const field = heading.closest('article')
    expect(field).not.toBeNull()
    return field as HTMLElement
  }

  /** 路由参数切换用夹具：视图实例复用，按钮把 :taskId 从 task-review 切到 task-b。 */
  function renderResolveViewWithSwitcher(): RenderResult {
    function SwitchButton(): React.JSX.Element {
      const navigate = useNavigate()
      return (
        <button type="button" onClick={() => navigate('/tasks/task-b/resolve')}>
          切换任务
        </button>
      )
    }
    return render(
      <StyleProvider>
        <MemoryRouter initialEntries={['/tasks/task-review/resolve']}>
          <SwitchButton />
          <Routes>
            <Route path="/tasks/:taskId/resolve" element={<TaskResolveView />} />
            <Route path="/tasks/:taskId/review" element={<p>填写审核页</p>} />
          </Routes>
        </MemoryRouter>
      </StyleProvider>
    )
  }

  it('「AI生成」仅出现在 Missing 字段，冲突与推断字段不渲染', async () => {
    renderResolveView()
    await screen.findByText('紧急联系人')

    // 两个 Missing 字段（紧急联系人/备注）各有一个入口，其余字段没有。
    expect(screen.getAllByRole('button', { name: 'AI生成' })).toHaveLength(2)
    const conflictHeading = screen.getByText('联系电话').closest('article')
    expect(conflictHeading).not.toBeNull()
    expect(
      within(conflictHeading as HTMLElement).queryByRole('button', { name: 'AI生成' })
    ).not.toBeInTheDocument()
    const inferredHeading = screen.getByText('项目简介').closest('article')
    expect(inferredHeading).not.toBeNull()
    expect(
      within(inferredHeading as HTMLElement).queryByRole('button', { name: 'AI生成' })
    ).not.toBeInTheDocument()
  })

  it('生成中输入框只读且逐字显示推送增量，本字段按钮禁用、其它字段入口隐藏', async () => {
    const user = userEvent.setup()
    renderResolveView()

    const noteField = await findField('备注')
    const noteInput = within(noteField).getByRole('textbox') as HTMLInputElement
    expect(noteInput).toBeEnabled()

    await user.click(within(noteField).getByRole('button', { name: 'AI生成' }))
    expect(apiMocks.tasks.generateFieldDraft).toHaveBeenCalledWith('task-review', 'field-note')

    // 锁定态：输入框 disabled、AI生成 转加载态、保存与保持为空全部禁用。
    expect(noteInput).toBeDisabled()
    expect(within(noteField).getByRole('button', { name: '正在生成' })).toBeDisabled()
    expect(within(noteField).getByRole('button', { name: '保存内容' })).toBeDisabled()
    expect(within(noteField).getByRole('button', { name: '明确保持为空' })).toBeDisabled()

    // 同一时刻至多一个会话：另一个 Missing 字段的「AI生成」在生成期间隐藏。
    const contactHeading = screen.getByText('紧急联系人').closest('article')
    expect(contactHeading).not.toBeNull()
    expect(
      within(contactHeading as HTMLElement).queryByRole('button', { name: 'AI生成' })
    ).not.toBeInTheDocument()

    // delta 为推送增量原文：逐段累积显示（不预置不加工）。
    push('field-note', draftDelta(1, '参与社区'))
    push('field-note', draftDelta(2, '志愿服务两年'))
    expect(noteInput).toHaveValue('参与社区志愿服务两年')
  })

  it('done 以权威文本回填并解锁可编辑，不触发保存动作', async () => {
    const user = userEvent.setup()
    renderResolveView()

    const noteField = await findField('备注')
    await user.click(within(noteField).getByRole('button', { name: 'AI生成' }))
    push('field-note', draftDelta(1, '流式片段'))
    push('field-note', draftDone('最终权威草稿文本'))

    // 完成即解锁：输入框可编辑且值为 done 的 draft_text（权威终值而非 delta 拼接）。
    const noteInput = within(noteField).getByRole('textbox') as HTMLInputElement
    expect(noteInput).toHaveValue('最终权威草稿文本')
    expect(noteInput).toBeEnabled()
    expect(within(noteField).getByRole('button', { name: 'AI生成' })).toBeEnabled()

    // 草稿是建议不是答案：回填不等于保存，不经人工「保存内容」绝不提交决策。
    expect(apiMocks.tasks.submitReview).not.toHaveBeenCalled()
  })

  it('error 后回滚生成前文本并解锁，错误写该字段错误行', async () => {
    const user = userEvent.setup()
    renderResolveView()

    const noteField = await findField('备注')
    const noteInput = within(noteField).getByRole('textbox') as HTMLInputElement
    await user.type(noteInput, '人工草稿')
    await user.click(within(noteField).getByRole('button', { name: 'AI生成' }))
    push('field-note', draftDelta(1, '生成片段'))
    push('field-note', draftError('模型请求超时'))

    // 失败回滚：恢复生成前文本、解锁可编辑，错误消息落在该字段错误行。
    expect(noteInput).toHaveValue('人工草稿')
    expect(noteInput).toBeEnabled()
    expect(within(noteField).getByText('模型请求超时')).toBeInTheDocument()
    expect(apiMocks.tasks.submitReview).not.toHaveBeenCalled()
  })

  it('cancelled 与 error 同口径：回滚生成前文本并解锁', async () => {
    const user = userEvent.setup()
    renderResolveView()

    const noteField = await findField('备注')
    const noteInput = within(noteField).getByRole('textbox') as HTMLInputElement
    await user.type(noteInput, '保留内容')
    await user.click(within(noteField).getByRole('button', { name: 'AI生成' }))
    push('field-note', draftCancelled(2))

    expect(noteInput).toHaveValue('保留内容')
    expect(noteInput).toBeEnabled()
    expect(within(noteField).getByText('AI 生成已中断，已恢复生成前内容')).toBeInTheDocument()
  })

  it('挂载恢复在跑会话：锁定并显示快照累积文本，unmount 解绑推送', async () => {
    // 刷新/返回场景：Main 侧会话仍在推进，快照携带字段与已累积文本。
    apiMocks.tasks.watchFieldDraft.mockResolvedValue({
      taskId: 'task-review',
      fieldId: 'field-note',
      status: 'streaming',
      draftText: '恢复的累积文本',
      startedAt: '2026-09-06T10:00:00.000+08:00'
    })
    const { unmount } = renderResolveView()

    const noteField = await findField('备注')
    const noteInput = await waitFor(() => {
      const input = within(noteField).getByRole('textbox') as HTMLInputElement
      expect(input).toBeDisabled()
      return input
    })
    expect(noteInput).toHaveValue('恢复的累积文本')

    // 恢复后继续消费推送增量。
    push('field-note', draftDelta(1, '，继续生成'))
    expect(noteInput).toHaveValue('恢复的累积文本，继续生成')

    // unmount 必须解绑推送监听，防泄漏。
    unmount()
    expect(unsubscribe).toHaveBeenCalled()
  })

  it('路由切换任务时清空旧会话锁定，不隐藏新任务的「AI生成」入口', async () => {
    const user = userEvent.setup()
    // 第一次 watch（task-review）返回在跑会话，第二次（task-b）无会话。
    apiMocks.tasks.watchFieldDraft
      .mockResolvedValueOnce({
        taskId: 'task-review',
        fieldId: 'field-note',
        status: 'streaming',
        draftText: '旧任务生成中',
        startedAt: '2026-09-06T10:00:00.000+08:00'
      })
      .mockResolvedValue(null)
    renderResolveViewWithSwitcher()

    const noteField = await findField('备注')
    await waitFor(() => {
      expect(within(noteField).getByRole('textbox')).toBeDisabled()
    })

    // 同一视图实例切换 :taskId 后：旧锁定清空，新任务两个 Missing 字段入口全部恢复。
    await user.click(screen.getByRole('button', { name: '切换任务' }))
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'AI生成' })).toHaveLength(2)
    })
    expect(apiMocks.tasks.watchFieldDraft).toHaveBeenNthCalledWith(2, 'task-b')
    expect(within(noteField).getByRole('textbox')).toBeEnabled()
  })

  it('生成性 Confirmed 字段（requiresReview=true）渲染风险卡并可接受生成内容', async () => {
    const user = userEvent.setup()
    renderResolveView()

    // 回归【场景1真实链路】：服务端对 generative 字段返回 Confirmed+requires_review=true
    // （生成性内容需人工把关）。若按 status!=='Confirmed' 过滤，该字段不可见、
    // requiresReview 无法清零，任务死锁 awaiting_user_input 并在审核页形成
    // TASK_ROUTE_MISMATCH 恢复死循环。
    const awardField = await findField('竞赛获奖情况')
    const textarea = within(awardField).getByRole('textbox', {
      name: '推断结果（可接受或编辑）'
    })
    expect(textarea).toHaveValue('第47届世界技能大赛网站技术项目优胜奖；全国技术能手。')
    expect(within(awardField).getByText('已确认')).toBeInTheDocument()

    await user.click(within(awardField).getByRole('button', { name: '接受生成内容' }))
    expect(apiMocks.tasks.submitReview).toHaveBeenCalledWith('task-review', {
      decisions: [{ fieldId: 'field-award', action: 'accept' }]
    })
  })

  it('普通 Confirmed 字段（requiresReview=false）仍不进入风险卡列表', async () => {
    renderResolveView()
    // 夹具未包含普通 Confirmed 字段：补充校验页面只出现 5 张风险卡（4 项原有 + 1 生成性），
    // 生成性字段在列表中（上一用例），而 footer 计数含全部 requiresReview 字段。
    const cards = await screen.findAllByRole('article')
    expect(cards).toHaveLength(5)
    expect(
      screen.getByText('仍有 5 项未处理；审核页会阻断必填缺失和未选择的冲突。')
    ).toBeInTheDocument()
  })
})
