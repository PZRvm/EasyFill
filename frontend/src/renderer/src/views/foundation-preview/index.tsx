import { useState } from 'react'
import styled from 'styled-components'
import type { EasyFillError } from '@shared/errors'
import { Button } from '../../components/Button/Button'
import { Dialog } from '../../components/Dialog/Dialog'
import { Drawer } from '../../components/Drawer/Drawer'
import { EmptyState } from '../../components/EmptyState/EmptyState'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { LoadingState } from '../../components/LoadingState/LoadingState'
import { SelectField } from '../../components/SelectField/SelectField'
import { StatusBadge } from '../../components/StatusBadge/StatusBadge'
import { TextField } from '../../components/TextField/TextField'

// 预览错误使用纯 DTO，避免为静态展示把 Zod 运行时代码打入 Renderer 包。
const previewError: EasyFillError = {
  code: 'PROVIDER_TIMEOUT',
  message: 'AI 服务暂时没有响应，当前任务状态已安全保留。',
  retryable: true
}

const documentTypeOptions = [
  { label: '全部类型', value: 'all' },
  { label: 'Excel', value: 'excel' },
  { label: 'Word', value: 'word' },
  { label: 'PDF', value: 'pdf' }
] as const

const Wrapper = styled.div`
  min-height: 100vh;
  padding: ${({ theme }) => theme.spacing.xxl};
  background: ${({ theme }) => theme.colors.surface.canvas};

  .foundation-preview__shell {
    max-width: 1180px;
    margin: 0 auto;
    overflow: hidden;
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
    box-shadow: ${({ theme }) => theme.shadows.raised};
  }

  .foundation-preview__header {
    display: grid;
    grid-template-columns: 1fr auto;
    align-items: end;
    gap: ${({ theme }) => theme.spacing.xl};
    padding: ${({ theme }) => theme.spacing.xxl};
    color: ${({ theme }) => theme.colors.text.inverse};
    background: ${({ theme }) => theme.colors.surface.inverted};
  }

  .foundation-preview__eyebrow {
    margin: 0 0 ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.action.secondaryHover};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightBold};
    letter-spacing: 0.14em;
    text-transform: uppercase;
  }

  .foundation-preview__title,
  .foundation-preview__intro {
    margin: 0;
  }

  .foundation-preview__title {
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .foundation-preview__intro {
    max-width: 640px;
    margin-top: ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.border.subtle};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .foundation-preview__version {
    padding-left: ${({ theme }) => theme.spacing.lg};
    border-left: 1px solid ${({ theme }) => theme.colors.text.secondary};
    color: ${({ theme }) => theme.colors.border.subtle};
    font-family: monospace;
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .foundation-preview__content {
    display: grid;
    gap: ${({ theme }) => theme.spacing.xl};
    padding: ${({ theme }) => theme.spacing.xxl};
  }

  .foundation-preview__section {
    display: grid;
    gap: ${({ theme }) => theme.spacing.lg};
    padding-bottom: ${({ theme }) => theme.spacing.xl};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .foundation-preview__section:last-child {
    padding-bottom: 0;
    border-bottom: 0;
  }

  .foundation-preview__section-heading {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .foundation-preview__section-title,
  .foundation-preview__section-note {
    margin: 0;
  }

  .foundation-preview__section-title {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .foundation-preview__section-note {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .foundation-preview__row {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.md};
    flex-wrap: wrap;
  }

  .foundation-preview__form-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(220px, 0.45fr);
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .foundation-preview__feedback-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(240px, 0.42fr);
    gap: ${({ theme }) => theme.spacing.lg};
    align-items: start;
  }

  .foundation-preview__drawer-copy,
  .foundation-preview__dialog-copy {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }

  @media (max-width: 980px) {
    .foundation-preview__form-grid,
    .foundation-preview__feedback-grid {
      grid-template-columns: 1fr;
    }
  }
`

// index.tsx 直接承载步骤 5 的视觉基础预览，供后续样式回归检查。
export function FoundationPreviewView(): React.JSX.Element {
  const [dialogOpen, setDialogOpen] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)

  return (
    <Wrapper>
      <main className="foundation-preview__shell">
        <header className="foundation-preview__header">
          <div>
            <p className="foundation-preview__eyebrow">易填通界面基础组件</p>
            <h1 className="foundation-preview__title">可信填表，从清晰的状态开始</h1>
            <p className="foundation-preview__intro">
              阶段 1 · 步骤 5 基础组件预览。所有颜色来自统一 Token，风险状态同时使用符号和文字。
            </p>
          </div>
          <span className="foundation-preview__version">UI FOUNDATION / 01</span>
        </header>

        <div className="foundation-preview__content">
          <section className="foundation-preview__section">
            <div className="foundation-preview__section-heading">
              <h2 className="foundation-preview__section-title">操作层级</h2>
              <p className="foundation-preview__section-note">同一区域仅保留一个主要动作</p>
            </div>
            <div className="foundation-preview__row">
              <Button type="button" variant="primary">
                开始分析
              </Button>
              <Button type="button" variant="secondary">
                查看详情
              </Button>
              <Button type="button" variant="outlined" onClick={() => setDrawerOpen(true)}>
                查看来源
              </Button>
              <Button type="button" variant="tertiary" onClick={() => setDialogOpen(true)}>
                复核推断
              </Button>
              <Button type="button" variant="danger">
                删除资料
              </Button>
              <Button type="button" isLoading loadingLabel="正在分析">
                分析
              </Button>
            </div>
          </section>

          <section className="foundation-preview__section">
            <div className="foundation-preview__section-heading">
              <h2 className="foundation-preview__section-title">字段状态</h2>
              <p className="foundation-preview__section-note">颜色不单独承担语义</p>
            </div>
            <div className="foundation-preview__row">
              <StatusBadge status="Confirmed" />
              <StatusBadge status="Inferred" />
              <StatusBadge status="Conflict" />
              <StatusBadge status="Missing" />
            </div>
          </section>

          <section className="foundation-preview__section">
            <div className="foundation-preview__section-heading">
              <h2 className="foundation-preview__section-title">输入与筛选</h2>
              <p className="foundation-preview__section-note">标签、说明和错误具备可访问关联</p>
            </div>
            <div className="foundation-preview__form-grid">
              <TextField
                label="任务名称"
                placeholder="例如：2026 奖学金申请"
                description="名称仅用于本地任务列表和导出记录。"
                required
              />
              <SelectField label="资料类型" options={documentTypeOptions} defaultValue="all" />
            </div>
          </section>

          <section className="foundation-preview__section">
            <div className="foundation-preview__section-heading">
              <h2 className="foundation-preview__section-title">反馈与恢复</h2>
              <p className="foundation-preview__section-note">错误、等待和空状态均提供下一步</p>
            </div>
            <div className="foundation-preview__feedback-grid">
              <ErrorPanel error={previewError} onRetry={() => undefined} />
              <LoadingState label="正在检查本地工作空间" compact />
            </div>
            <EmptyState
              title="还没有本地资料"
              description="导入 PDF、Word、Excel、TXT 或图片后，易填通会在本地建立可追溯资料索引。"
              action={
                <Button type="button" variant="primary">
                  导入资料
                </Button>
              }
            />
          </section>
        </div>
      </main>

      <Dialog
        open={dialogOpen}
        title="复核 AI 推断"
        description="推断内容必须经人工确认后才能进入填写。"
        onClose={() => setDialogOpen(false)}
        footer={
          <>
            <Button type="button" variant="outlined" onClick={() => setDialogOpen(false)}>
              保持为空
            </Button>
            <Button type="button" variant="primary" onClick={() => setDialogOpen(false)}>
              接受推断
            </Button>
          </>
        }
      >
        <p className="foundation-preview__dialog-copy">
          项目简介由 3 条本地项目经历归纳生成。确认前可返回字段处理页继续编辑。
        </p>
      </Dialog>

      <Drawer open={drawerOpen} title="证据来源" onClose={() => setDrawerOpen(false)}>
        <p className="foundation-preview__drawer-copy">
          个人成绩单.xlsx · 个人成绩单 · E6
          <br />
          原文：综合平均绩点 3.88
        </p>
      </Drawer>
    </Wrapper>
  )
}
