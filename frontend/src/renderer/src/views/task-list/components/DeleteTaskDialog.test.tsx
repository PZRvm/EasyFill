// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CleanupSummary, FillTaskState } from '@shared/contracts/task'
import { StyleProvider } from '../../../app/providers/StyleProvider'
import { DeleteTaskDialog } from './DeleteTaskDialog'

// 删除确认对话框组件级用例【阶段 8 步骤 7】：清理范围三态渲染（real 有行 /
// real 降级 null / mock 说明）、本地计数正确、读取中与读取失败态、取消/确认回调。
// 页面级全链路（卡片入口 → 摘要拉取 → 删除动作）由 index.test.tsx 覆盖。

function createTask(): FillTaskState {
  return {
    taskId: 'task-dialog',
    userId: 'user-1',
    name: '删除确认夹具任务',
    taskType: 'form_fill',
    status: 'completed',
    providerBinding: {
      providerId: 'mock',
      modelId: 'direct-mock-v1',
      adapterVersion: '1.0.0',
      capabilityVersion: 'direct-context-v1'
    },
    originalFileName: '申请表.xlsx',
    progress: 100,
    steps: [],
    decisions: [],
    validationIssues: [],
    createdAt: '2026-09-07T00:00:00.000Z',
    updatedAt: '2026-09-07T01:00:00.000Z'
  }
}

function renderDialog(
  overrides: {
    summary?: CleanupSummary | null
    summaryFailed?: boolean
    backendConnection?: 'mock' | 'real'
    deleting?: boolean
    onConfirm?: () => void
  } = {}
): void {
  render(
    <StyleProvider>
      <DeleteTaskDialog
        task={createTask()}
        backendConnection={overrides.backendConnection ?? 'real'}
        summary={overrides.summary ?? null}
        summaryFailed={overrides.summaryFailed ?? false}
        deleting={overrides.deleting ?? false}
        onCancel={vi.fn()}
        onConfirm={overrides.onConfirm ?? vi.fn()}
      />
    </StyleProvider>
  )
}

describe('DeleteTaskDialog 清理范围三态', () => {
  beforeAll(() => {
    // jsdom 未实现原生 dialog 的模态 API，测试用 open 属性模拟打开与关闭。
    HTMLDialogElement.prototype.showModal = function showModal(): void {
      this.setAttribute('open', '')
    }
    HTMLDialogElement.prototype.close = function close(): void {
      this.removeAttribute('open')
    }
  })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
  })

  it('摘要未返回时展示读取中文案，不出现任何计数或状态', () => {
    renderDialog({ summary: null })

    const dialog = screen.getByRole('dialog', { name: '删除任务' })
    expect(within(dialog).getByText('正在读取清理范围……')).toBeInTheDocument()
    // 读取中不展示猜测出的计数。
    expect(within(dialog).queryByText(/本地副本/)).not.toBeInTheDocument()
  })

  it('摘要读取失败时如实标注降级，不伪造计数与清理状态', () => {
    renderDialog({ summary: null, summaryFailed: true })

    const dialog = screen.getByRole('dialog', { name: '删除任务' })
    expect(
      within(dialog).getByText('无法读取清理范围，确认删除仍会按本地数据执行清理。')
    ).toBeInTheDocument()
    expect(within(dialog).queryByText(/本地副本/)).not.toBeInTheDocument()
  })

  it('real 有行：本地计数正确，远端文件名列出目标表/来源角色与四态徽标', () => {
    renderDialog({
      backendConnection: 'real',
      summary: {
        localFileCount: 5,
        localArtifactCount: 4,
        remoteFiles: [
          {
            fileName: '奖学金申请.xlsx',
            isTarget: true,
            cleanupStatus: 'deleted',
            expiresAt: '2026-09-08T10:00:00+08:00'
          },
          {
            fileName: '个人简历.docx',
            isTarget: false,
            cleanupStatus: 'expired',
            expiresAt: '2026-09-08T10:00:00+08:00'
          },
          {
            fileName: '成绩单.pdf',
            isTarget: false,
            cleanupStatus: 'failed',
            expiresAt: '2026-09-08T10:00:00+08:00'
          },
          {
            fileName: '证明材料.txt',
            isTarget: false,
            cleanupStatus: 'pending',
            expiresAt: '2026-09-08T10:00:00+08:00'
          }
        ]
      }
    })

    const dialog = screen.getByRole('dialog', { name: '删除任务' })
    expect(within(dialog).getByText('本地副本 5 个文件，产物 4 个。')).toBeInTheDocument()
    // 角色标注与四态徽标逐行对应（deleted/expired=已清理语义，pending/failed 如实）。
    const targetRow = within(dialog).getByText('奖学金申请.xlsx').closest('li')
    expect(targetRow).not.toBeNull()
    expect(within(targetRow as HTMLElement).getByText('目标表')).toBeInTheDocument()
    expect(within(targetRow as HTMLElement).getByText('已清理')).toBeInTheDocument()
    const expiredRow = within(dialog).getByText('个人简历.docx').closest('li')
    expect(within(expiredRow as HTMLElement).getByText('已过期清理')).toBeInTheDocument()
    const failedRow = within(dialog).getByText('成绩单.pdf').closest('li')
    expect(within(failedRow as HTMLElement).getByText('清理失败')).toBeInTheDocument()
    const pendingRow = within(dialog).getByText('证明材料.txt').closest('li')
    expect(within(pendingRow as HTMLElement).getByText('来源材料')).toBeInTheDocument()
    expect(within(pendingRow as HTMLElement).getByText('待清理')).toBeInTheDocument()
    // real 有行时不出现降级与 mock 说明。
    expect(within(dialog).queryByText('无法获取服务端清理状态。')).not.toBeInTheDocument()
    expect(within(dialog).queryByText('Mock 模式不产生服务端临时文件。')).not.toBeInTheDocument()
  })

  it('real 有行但远端零登记：如实展示“没有登记中的临时文件”', () => {
    renderDialog({
      backendConnection: 'real',
      summary: { localFileCount: 1, localArtifactCount: 0, remoteFiles: [] }
    })

    const dialog = screen.getByRole('dialog', { name: '删除任务' })
    expect(within(dialog).getByText('服务端当前没有登记中的临时文件。')).toBeInTheDocument()
  })

  it('real 降级（remoteFiles=null）：展示无法获取说明，不出现 mock 文案', () => {
    renderDialog({
      backendConnection: 'real',
      summary: { localFileCount: 2, localArtifactCount: 1, remoteFiles: null }
    })

    const dialog = screen.getByRole('dialog', { name: '删除任务' })
    expect(within(dialog).getByText('本地副本 2 个文件，产物 1 个。')).toBeInTheDocument()
    expect(within(dialog).getByText('无法获取服务端清理状态。')).toBeInTheDocument()
    expect(within(dialog).queryByText('Mock 模式不产生服务端临时文件。')).not.toBeInTheDocument()
  })

  it('mock 说明（remoteFiles=null）：固定文案，不出现降级语义', () => {
    renderDialog({
      backendConnection: 'mock',
      summary: { localFileCount: 2, localArtifactCount: 1, remoteFiles: null }
    })

    const dialog = screen.getByRole('dialog', { name: '删除任务' })
    expect(within(dialog).getByText('Mock 模式不产生服务端临时文件。')).toBeInTheDocument()
    expect(within(dialog).queryByText('无法获取服务端清理状态。')).not.toBeInTheDocument()
  })

  it('取消与确认各自触发回调；删除中两个按钮都不可再次触发', async () => {
    const user = userEvent.setup()
    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    render(
      <StyleProvider>
        <DeleteTaskDialog
          task={createTask()}
          backendConnection="mock"
          summary={{ localFileCount: 1, localArtifactCount: 0, remoteFiles: null }}
          summaryFailed={false}
          deleting
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      </StyleProvider>
    )

    // deleting=true：确认按钮进入 loading 且取消被禁用（防重复触发与中途关闭）。
    const dialog = screen.getByRole('dialog', { name: '删除任务' })
    expect(within(dialog).getByRole('button', { name: '正在删除' })).toBeDisabled()
    expect(within(dialog).getByRole('button', { name: '取消' })).toBeDisabled()

    // 非 deleting 形态：两个动作各自回调一次。
    cleanup()
    const onCancelIdle = vi.fn()
    const onConfirmIdle = vi.fn()
    render(
      <StyleProvider>
        <DeleteTaskDialog
          task={createTask()}
          backendConnection="mock"
          summary={{ localFileCount: 1, localArtifactCount: 0, remoteFiles: null }}
          summaryFailed={false}
          deleting={false}
          onCancel={onCancelIdle}
          onConfirm={onConfirmIdle}
        />
      </StyleProvider>
    )
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(onCancelIdle).toHaveBeenCalledTimes(1)
    expect(onConfirmIdle).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: '确认删除' }))
    expect(onConfirmIdle).toHaveBeenCalledTimes(1)
  })

  it('task=null 时对话框关闭（无标题可达）', () => {
    render(
      <StyleProvider>
        <DeleteTaskDialog
          task={null}
          backendConnection="mock"
          summary={null}
          summaryFailed={false}
          deleting={false}
          onCancel={vi.fn()}
          onConfirm={vi.fn()}
        />
      </StyleProvider>
    )

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})
