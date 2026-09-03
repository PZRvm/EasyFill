import { useMemo, useState, type CSSProperties } from 'react'
import {
  ArrowLeft,
  CheckCircle2,
  CircleAlert,
  CircleHelp,
  ClipboardEdit,
  Clock3,
  FilePlus2,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  LibraryBig,
  LoaderCircle,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  type LucideIcon
} from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import styled from 'styled-components'
import type {
  ContextBudgetStatus,
  TaskFile,
  TaskFileStatus,
  TaskType
} from '@shared/contracts/task'
import { useAppShellContext } from '../../app/app-shell-context'
import { Button } from '../../components/Button/Button'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { fileStatusIcons, fileStatusLabels } from '../../components/SourceFileRow/file-status'
import { TextField } from '../../components/TextField/TextField'
import { useTaskDraft } from '../../features/task-create/use-task-draft'
import { LibrarySourcePicker } from './components/LibrarySourcePicker'
import { PromptField } from './components/PromptField'
import { SourceFileRow } from '../../components/SourceFileRow/SourceFileRow'

const budgetStatusLabels: Record<ContextBudgetStatus, string> = {
  checking: '正在检查容量',
  fits: '容量可用',
  exceeded: '容量已超限',
  unknown: '容量尚未确认'
}

const budgetStatusIcons: Record<ContextBudgetStatus, LucideIcon> = {
  checking: LoaderCircle,
  fits: ShieldCheck,
  exceeded: CircleAlert,
  unknown: CircleHelp
}

// 任务类型二选一【阶段 4】：创建后不可更改；生成任务无目标表，不新增路由，
// 由 taskType 驱动本页条件渲染（frontend-structure §6.1）。
const taskTypeOptions: ReadonlyArray<{
  value: TaskType
  label: string
  caption: string
  icon: LucideIcon
}> = [
  {
    value: 'form_fill',
    label: '填表任务',
    caption: '一张目标表 + 多份来源材料',
    icon: ClipboardEdit
  },
  {
    value: 'generate',
    label: '生成任务',
    caption: '多份来源文件 + 必填提示词',
    icon: Sparkles
  }
]

const Wrapper = styled.div`
  max-width: 1080px;
  min-width: 0;
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};
  margin: 0 auto;

  /* 页头双栏：左侧返回入口与标题纵向堆叠，右侧草稿保存状态常驻对齐标题行。 */
  .task-create__topline {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: start;
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .task-create__header-main {
    min-width: 0;
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    align-content: start;
  }

  .task-create__back {
    justify-self: start;
    min-height: 36px;
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.xs};
    padding: 0 ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.link};
    border: 1px solid ${({ theme }) => theme.colors.transparent};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    transition:
      background ${({ theme }) => theme.motion.fast},
      transform ${({ theme }) => theme.motion.fast};
  }

  .task-create__back:hover {
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-create__back:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-create__back:active {
    transform: translateY(1px);
  }

  .task-create__heading {
    min-width: 0;
  }

  .task-create__title,
  .task-create__description,
  .task-create__section-title,
  .task-create__section-note,
  .task-create__file-name,
  .task-create__file-meta,
  .task-create__empty-title,
  .task-create__empty-copy,
  .task-create__notice,
  .task-create__budget-label,
  .task-create__budget-value,
  .task-create__privacy-copy,
  .task-create__gate-note {
    margin: 0;
  }

  .task-create__title {
    color: ${({ theme }) => theme.colors.text.primary};
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
    font-weight: ${({ theme }) => theme.typography.weightBold};
    line-height: ${({ theme }) => theme.typography.lineHeightCompact};
  }

  .task-create__description {
    max-width: 72ch;
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  /* 工作台桌脚：Mock 边界说明退到桌面最底部，caption 级弱化常驻。 */
  .task-create__desk-foot {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.xl};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-create__desk {
    min-width: 0;
    /* clip-path 只做圆角裁切：overflow:hidden 会切断容量栏 sticky footer 的滚动链。 */
    clip-path: inset(0 round ${({ theme }) => theme.radii.md});
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  /* 任务类型二选一【阶段 4】：原生 radio 组（fieldset 包裹保证语义与键盘可达），
     外观做成分段控件；草稿建立后 fieldset 整体禁用（类型落库后不可更改）。
     legend 行与选项区间距用 lg——label 行需要独立的下呼吸，12px 仍显贴近。 */
  .task-create__type-fieldset {
    display: grid;
    gap: ${({ theme }) => theme.spacing.lg};
    min-width: 0;
    padding: 0;
    border: 0;
  }

  .task-create__type-legend {
    margin-bottom: ${({ theme }) => theme.spacing.sm};
    padding: 0;
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-create__type-hint {
    margin-left: ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightRegular};
  }

  /* 通栏两列分段控件：窄窗（900×670）下每项仍有整行宽度，说明文字不再
     被压成竖条；与步骤列内其余通栏控件（输入框、文件卡）共享同一节奏。 */
  .task-create__type-options {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: ${({ theme }) => theme.spacing.xs};
    padding: ${({ theme }) => theme.spacing.xs};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .task-create__type-option {
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.xs} ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-radius: ${({ theme }) => theme.radii.sm};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    cursor: pointer;
    transition:
      color ${({ theme }) => theme.motion.fast},
      background ${({ theme }) => theme.motion.fast};
  }

  /* 选中项以语义修饰类表达（AGENTS 规则：不用 styled props 隐藏业务条件）。
     选中语言与全局导航一致：浅蓝底 + 学院深蓝字，双通道（色 + radio 圆点）。 */
  .task-create__type-option--active {
    color: ${({ theme }) => theme.colors.action.primary};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-create__type-option:focus-within {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-create__type-fieldset:disabled .task-create__type-option {
    color: ${({ theme }) => theme.colors.text.disabled};
    cursor: default;
  }

  /* 锁定态仍保留浅蓝底以便回看已选类型，文字降为次要灰表示不可更改。 */
  .task-create__type-fieldset:disabled .task-create__type-option--active {
    color: ${({ theme }) => theme.colors.text.secondary};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-create__type-radio {
    width: 16px;
    height: 16px;
    margin: 0;
    flex: 0 0 auto;
    accent-color: ${({ theme }) => theme.colors.action.primary};
  }

  .task-create__type-icon {
    display: inline-flex;
    flex: 0 0 auto;
  }

  .task-create__type-copy {
    display: grid;
    min-width: 0;
  }

  .task-create__type-caption {
    margin-top: 2px;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightRegular};
  }

  .task-create__draft-state {
    min-height: 40px;
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.xs};
    padding: 0 ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-create__draft-state--saved {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .task-create__pipeline {
    min-width: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(248px, 0.62fr);
  }

  /* 五步收集列容器：gap 归零，步骤间距与分隔线全部由步骤自身承担。
     序号用 CSS 计数器按实际渲染序派生：生成任务不渲染目标工作簿一步时，
     后续步骤自动重排为 1、2、3、4，不会出现硬编码序号的断档。 */
  .task-create__steps {
    min-width: 0;
    display: grid;
    align-content: start;
    padding: ${({ theme }) => theme.spacing.xl};
    counter-reset: task-create-step;
  }

  .task-create__step {
    min-width: 0;
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: ${({ theme }) => theme.spacing.sm};
    counter-increment: task-create-step;
  }

  /* 五步收集列：步骤间以一张薄雾线分隔，线上下方各留 16px 呼吸位
     （容器 gap 归零，间距全部由步骤自身 padding 承担，节奏单一可预期）；
     最后一步不加底距，避免在列尾堆出多余空白。 */
  .task-create__step:not(:last-child) {
    padding-bottom: ${({ theme }) => theme.spacing.lg};
  }

  .task-create__step + .task-create__step {
    padding-top: ${({ theme }) => theme.spacing.lg};
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  /* 步骤序号：20px 方位块（办公用品几何），数字由计数器注入（承载真实填答
     次序而非装饰；span 为空壳并 aria-hidden，屏幕阅读器按 DOM 序感知顺序）。 */
  .task-create__step-no {
    width: 20px;
    height: 20px;
    display: grid;
    place-items: center;
    margin-top: 1px;
    color: ${({ theme }) => theme.colors.text.secondary};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    font-variant-numeric: tabular-nums;
  }

  .task-create__step-no::before {
    content: counter(task-create-step);
  }

  .task-create__step-body {
    min-width: 0;
    display: grid;
    gap: ${({ theme }) => theme.spacing.md};
    align-content: start;
  }

  /* 名称一步收窄：80 字上限的短文本不需要整列宽度，收窄后输入框视觉
     重心与内容密度匹配（高效紧凑的工具感），其余步骤保持通栏。 */
  .task-create__step-body--name {
    max-width: 480px;
  }

  .task-create__section-head {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .task-create__section-copy {
    min-width: 0;
  }

  .task-create__section-title {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    line-height: ${({ theme }) => theme.typography.lineHeightCompact};
  }

  .task-create__section-note {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  /* 来源材料的双入口动作区：系统文件与资料库选择共用 busy 互斥，同排右对齐。 */
  .task-create__source-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .task-create__empty {
    min-height: 92px;
    display: grid;
    grid-template-columns: 36px minmax(0, 1fr);
    align-items: center;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px dashed ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .task-create__empty-icon {
    width: 36px;
    height: 36px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-create__empty-title {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .task-create__empty-copy {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-create__source-list {
    max-height: 276px;
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    overflow: auto;
    scrollbar-color: ${({ theme }) => theme.colors.border.default}
      ${({ theme }) => theme.colors.surface.default};
    scrollbar-width: thin;
  }

  .task-create__file-row {
    min-width: 0;
    display: grid;
    grid-template-columns: 36px minmax(0, 1fr) auto;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.md};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
    transition:
      border-color ${({ theme }) => theme.motion.normal},
      background ${({ theme }) => theme.motion.normal};
  }

  .task-create__file-row:hover {
    border-color: ${({ theme }) => theme.colors.border.default};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .task-create__file-row--failed {
    border-color: ${({ theme }) => theme.colors.border.danger};
    background: ${({ theme }) => theme.colors.surface.danger};
  }

  .task-create__file-icon {
    width: 36px;
    height: 36px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .task-create__file-copy {
    min-width: 0;
  }

  .task-create__file-name {
    overflow: hidden;
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .task-create__file-meta {
    display: flex;
    flex-wrap: wrap;
    gap: ${({ theme }) => theme.spacing.xs} ${({ theme }) => theme.spacing.sm};
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
  }

  .task-create__file-error {
    color: ${({ theme }) => theme.colors.text.danger};
  }

  .task-create__file-actions {
    display: grid;
    justify-items: end;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .task-create__status {
    min-height: 26px;
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.xs};
    padding: 0 ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.secondary};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    white-space: nowrap;
  }

  .task-create__status--reading,
  .task-create__status--checking {
    color: ${({ theme }) => theme.colors.fileStatus.processing};
    background: ${({ theme }) => theme.colors.fileStatus.processingSurface};
  }

  .task-create__status--ready,
  .task-create__status--fits {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .task-create__status--failed,
  .task-create__status--exceeded {
    color: ${({ theme }) => theme.colors.text.danger};
    background: ${({ theme }) => theme.colors.surface.danger};
  }

  .task-create__status--reading svg,
  .task-create__status--checking svg {
    animation: task-create-spin 900ms linear infinite;
  }

  .task-create__icon-button {
    width: 32px;
    height: 32px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.secondary};
    border: 1px solid ${({ theme }) => theme.colors.transparent};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.transparent};
    transition:
      color ${({ theme }) => theme.motion.fast},
      background ${({ theme }) => theme.motion.fast},
      transform ${({ theme }) => theme.motion.fast};
  }

  .task-create__icon-button:hover:not(:disabled) {
    color: ${({ theme }) => theme.colors.text.danger};
    background: ${({ theme }) => theme.colors.surface.danger};
  }

  .task-create__icon-button:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-create__icon-button:active:not(:disabled) {
    transform: translateY(1px);
  }

  .task-create__icon-button:disabled {
    color: ${({ theme }) => theme.colors.text.disabled};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .task-create__notice {
    display: flex;
    align-items: flex-start;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  /* 准备与检查动作块（容量栏顶）：通栏次级按钮 + 居中门禁文字。 */
  .task-create__prepare {
    display: grid;
    gap: ${({ theme }) => theme.spacing.xs};
    padding-bottom: ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .task-create__prepare .button__control {
    width: 100%;
  }

  .task-create__file-gate {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    text-align: center;
  }

  .task-create__capacity {
    min-width: 0;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.xl};
    border-left: 1px solid ${({ theme }) => theme.colors.border.subtle};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  /* 容量栏上半组：与 footer 构成两组，配合 space-between 在高窗口锚底。 */
  .task-create__capacity-body {
    display: flex;
    flex-direction: column;
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .task-create__capacity-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .task-create__provider {
    overflow-wrap: anywhere;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  /* 预算条按构成分三段（输入 / 输出预留 / 安全余量），同一学院蓝以
     透明度阶梯区分；契约保证三段之和恒等于预计总量，拼条不撒谎。 */
  .task-create__budget-track {
    width: 100%;
    height: 10px;
    display: flex;
    gap: 2px;
    overflow: hidden;
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.border.subtle};
  }

  .task-create__budget-segment {
    flex: 0 0 auto;
    height: 100%;
    width: calc(var(--segment-ratio, 0) * 100%);
    background: ${({ theme }) => theme.colors.action.primary};
  }

  .task-create__budget-segment--output {
    opacity: 0.55;
  }

  .task-create__budget-segment--margin {
    opacity: 0.25;
  }

  /* 超限时输入与输出两段转警示红：这两段是真实用量，安全余量保持浅色。 */
  .task-create__budget-track--exceeded .task-create__budget-segment--input,
  .task-create__budget-track--exceeded .task-create__budget-segment--output {
    background: ${({ theme }) => theme.colors.action.danger};
    opacity: 1;
  }

  /* 清单标签前的构成圆点：与进度条三段同色同序，条 ↔ 表互为图例。 */
  .task-create__budget-label {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-create__budget-dot {
    width: 8px;
    height: 8px;
    flex: 0 0 auto;
    border-radius: 9999px;
    background: ${({ theme }) => theme.colors.action.primary};
  }

  .task-create__budget-dot--output {
    opacity: 0.55;
  }

  .task-create__budget-dot--margin {
    opacity: 0.25;
  }

  .task-create__budget-list {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    margin: 0;
  }

  .task-create__budget-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: baseline;
    gap: ${({ theme }) => theme.spacing.sm};
    padding-bottom: ${({ theme }) => theme.spacing.sm};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .task-create__budget-value {
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    font-variant-numeric: tabular-nums;
  }

  .task-create__blocking {
    display: grid;
    gap: ${({ theme }) => theme.spacing.xs};
    margin: 0;
    padding: ${({ theme }) => theme.spacing.md} ${({ theme }) => theme.spacing.md}
      ${({ theme }) => theme.spacing.md} ${({ theme }) => theme.spacing.xxl};
    color: ${({ theme }) => theme.colors.text.danger};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.danger};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-create__privacy {
    margin-top: auto;
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: start;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.primary};
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
    cursor: pointer;
  }

  .task-create__privacy:hover {
    border-color: ${({ theme }) => theme.colors.border.focus};
  }

  .task-create__privacy:focus-within {
    border-color: ${({ theme }) => theme.colors.border.focus};
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-create__privacy-input {
    width: 18px;
    height: 18px;
    margin: 2px 0 0;
    accent-color: ${({ theme }) => theme.colors.action.primary};
  }

  .task-create__privacy-copy {
    font-size: ${({ theme }) => theme.typography.sizeXs};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }

  /* 主操作簇吸附在滚动视口底部：900×670 矮窗下“开始完整分析”始终可定位；
     sticky 以 bottom:0 吸附（app-shell__main 小窗变体 padding-bottom 为 0，
     负偏移会让提示行悬出视口被裁切）；列底锚定由 aside 的 space-between
     与负外边距出血承担，滚到底时仍与桌脚边缘贴合。 */
  .task-create__capacity-footer {
    position: sticky;
    bottom: 0;
    display: grid;
    gap: ${({ theme }) => theme.spacing.md};
    margin-right: calc(-1 * ${({ theme }) => theme.spacing.xl});
    margin-left: calc(-1 * ${({ theme }) => theme.spacing.xl});
    margin-bottom: calc(-1 * ${({ theme }) => theme.spacing.xl});
    padding: ${({ theme }) => theme.spacing.lg} ${({ theme }) => theme.spacing.xl};
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .task-create__primary > div {
    width: 100%;
    display: flex;
  }

  .task-create__primary button {
    width: 100%;
  }

  .task-create__gate-note {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    text-align: center;
  }

  .task-create__error {
    min-width: 0;
  }

  @keyframes task-create-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .task-create__back,
    .task-create__file-row,
    .task-create__icon-button {
      transition: none;
    }

    .task-create__status svg {
      animation: none;
    }
  }
`

function formatFileSize(sizeBytes: number): string {
  if (sizeBytes >= 1024 * 1024) return `${(sizeBytes / 1024 / 1024).toFixed(1)} MB`
  return `${(sizeBytes / 1024).toFixed(1)} KB`
}

function formatUnits(value: number | undefined): string {
  return value === undefined ? '待估算' : `${value.toLocaleString('zh-CN')} 单位`
}

/* 预算分段比例：单段构成占 Provider 上限的比例，封顶 1；
   三段之和恰为预计总量（契约强校验），溢出部分由轨道 overflow 裁切。 */
function budgetSegmentRatio(value: number, providerLimit: number): number {
  return Math.min(1, value / Math.max(1, providerLimit))
}

function FileStatus({ status }: { status: TaskFileStatus }): React.JSX.Element {
  const StatusIcon = fileStatusIcons[status]

  return (
    <span className={`task-create__status task-create__status--${status}`} role="status">
      <StatusIcon size={14} strokeWidth={2.2} aria-hidden="true" />
      {fileStatusLabels[status]}
    </span>
  )
}

function BudgetStatus({ status }: { status: ContextBudgetStatus }): React.JSX.Element {
  const StatusIcon = budgetStatusIcons[status]

  return (
    <span className={`task-create__status task-create__status--${status}`} role="status">
      <StatusIcon size={14} strokeWidth={2.2} aria-hidden="true" />
      {budgetStatusLabels[status]}
    </span>
  )
}

interface TaskFileRowProps {
  file: TaskFile
  displayStatus: TaskFileStatus
  disabled: boolean
  removing: boolean
  onRemove: (file: TaskFile) => void
}

function TaskFileRow({
  file,
  displayStatus,
  disabled,
  removing,
  onRemove
}: TaskFileRowProps): React.JSX.Element {
  const FileIcon = file.role === 'target_workbook' ? FileSpreadsheet : FileText
  const roleLabel = file.role === 'target_workbook' ? '目标工作簿' : '来源材料'

  return (
    <article
      className={`task-create__file-row${
        displayStatus === 'failed' ? ' task-create__file-row--failed' : ''
      }`}
    >
      <span className="task-create__file-icon" aria-hidden="true">
        <FileIcon size={19} strokeWidth={2} />
      </span>
      <div className="task-create__file-copy">
        <p className="task-create__file-name" title={file.fileName}>
          {file.fileName}
        </p>
        <p className="task-create__file-meta">
          <span>{roleLabel}</span>
          <span>{file.extension.replace(/^\./, '').toLocaleUpperCase()}</span>
          <span>{formatFileSize(file.sizeBytes)}</span>
          <span>预计 {formatUnits(file.estimatedInputUnits)}</span>
        </p>
        {file.error ? (
          <p className="task-create__file-meta task-create__file-error" role="alert">
            {file.error.message}
          </p>
        ) : null}
      </div>
      <div className="task-create__file-actions">
        <FileStatus status={displayStatus} />
        <button
          className="task-create__icon-button"
          type="button"
          disabled={disabled}
          aria-label={`移除${roleLabel} ${file.fileName}`}
          onClick={() => onRemove(file)}
        >
          {removing ? (
            <LoaderCircle size={16} strokeWidth={2.2} aria-hidden="true" />
          ) : (
            <Trash2 size={16} strokeWidth={2.2} aria-hidden="true" />
          )}
        </button>
      </div>
    </article>
  )
}

// 新建页只负责布局、文案与门禁展示；草稿生命周期编排（惰性建草稿、快照回填、
// busyAction 互斥、取消静默处理）集中在 features/task-create/use-task-draft。
export function TaskCreateView(): React.JSX.Element {
  const navigate = useNavigate()
  const { aiTaskAvailable, provider } = useAppShellContext()
  // 资料库选择器的打开状态【3.2 追加】：挂载即打开，关闭即卸载，
  // 筛选与已选集合随每次打开自然重置，也保证每次拿到最新资料列表。
  const [pickerOpen, setPickerOpen] = useState(false)
  const {
    name,
    updateName,
    nameError,
    isRerunEditing,
    taskType,
    updateTaskType,
    prompt,
    updatePrompt,
    promptError,
    task,
    targetFile,
    sourceFiles,
    budget,
    privacyConfirmed,
    setPrivacyConfirmed,
    busyAction,
    notice,
    scopedError,
    handleSelectTarget,
    handleAddSources,
    handleAddSourcesFromLibrary,
    handleRemoveFile,
    handlePrepareAndCheck,
    handleStart,
    retryAction
  } = useTaskDraft()

  // 生成任务条件渲染开关【阶段 4】：无目标表区块、提示词必填、主按钮走生成链路。
  const isGenerate = taskType === 'generate'
  // 类型只在草稿建立前可切换：createDraft 落库后不可更改（契约约束）。
  const typeLocked = Boolean(task)

  const allFiles = useMemo(
    () => [targetFile, ...sourceFiles].filter((file): file is TaskFile => Boolean(file)),
    [sourceFiles, targetFile]
  )
  // 就绪口径按类型分叉：填表需要目标表 + 全部来源就绪；生成只要来源 ≥1 且全部就绪。
  const allFilesReady = isGenerate
    ? sourceFiles.length > 0 && sourceFiles.every((file) => file.status === 'ready')
    : Boolean(targetFile) &&
      sourceFiles.length > 0 &&
      allFiles.every((file) => file.status === 'ready')
  const capacityStatus: ContextBudgetStatus =
    busyAction === 'capacity' ? 'checking' : (budget?.status ?? 'unknown')
  // 主按钮门控：填表任务保持既有口径（提示词选填不参与）；生成任务额外要求
  // 提示词非空（trim）——来源 ≥1 已含在 allFilesReady 中。
  const canSubmit =
    aiTaskAvailable &&
    task?.status === 'checking_context' &&
    allFilesReady &&
    capacityStatus === 'fits' &&
    privacyConfirmed &&
    (!isGenerate || Boolean(prompt.trim())) &&
    !busyAction
  const providerId = budget?.providerId ?? task?.providerBinding.providerId ?? provider?.providerId
  const modelId = budget?.modelId ?? task?.providerBinding.modelId ?? provider?.modelId

  // 门禁提示：首道门按类型分叉（生成 = 必填提示词，填表 = 目标表），其余门禁
  // （来源数量 → 就绪 → 容量 → 隐私 → Provider）两种类型共享同一条链，
  // 仅"全部文件准备完成"一句按类型切换动词，避免双链文案漂移。
  const firstGateMessage = isGenerate
    ? !prompt.trim()
      ? '先填写任务提示词，告诉 AI 要生成什么'
      : null
    : !targetFile
      ? '先选择一张非空 .xlsx 目标表'
      : null
  const gateMessage =
    firstGateMessage ??
    (sourceFiles.length === 0
      ? '至少加入一份来源材料'
      : !allFilesReady
        ? isGenerate
          ? '全部文件准备完成后才能生成'
          : '全部文件准备完成后才能分析'
        : capacityStatus !== 'fits'
          ? '上下文容量必须检查通过'
          : !privacyConfirmed
            ? '请确认完整发送范围'
            : !aiTaskAvailable
              ? '当前 Provider 不可用，请稍后重试'
              : '全部门禁已通过')

  return (
    <Wrapper>
      {/* 页头双栏：左侧返回入口与标题纵向堆叠，右侧常驻草稿保存状态。 */}
      <div className="task-create__topline">
        <div className="task-create__header-main">
          {/* 重新执行编辑态【阶段 4 步骤 9】的返回动作是"放弃编辑"：startRerun 不删除
              旧版本与产物，导航回结果页仍可查看历史结果；普通新建/草稿恢复仍返回列表。 */}
          <button
            className="task-create__back"
            type="button"
            onClick={() =>
              navigate(
                isRerunEditing && task
                  ? `/tasks/${encodeURIComponent(task.taskId)}/result`
                  : '/tasks'
              )
            }
          >
            <ArrowLeft size={16} strokeWidth={2.1} aria-hidden="true" />
            {isRerunEditing ? '放弃编辑' : '返回任务列表'}
          </button>
          <header className="task-create__heading">
            <h1 className="task-create__title">
              {isRerunEditing ? '重新执行任务' : isGenerate ? '新建生成任务' : '新建填表任务'}
            </h1>
            <p className="task-create__description">
              {isRerunEditing
                ? '可移除或新增来源文件、修改任务提示词；保存并重新执行后会完整重跑并生成新版本，旧版本与产物保留可查。'
                : isGenerate
                  ? '用任务提示词告诉 AI 如何处理全部来源材料；容量不通过时，整批生成不会开始。'
                  : '把一张目标表和全部来源材料放到同一个上下文中；容量不通过时，整批分析不会开始。'}
            </p>
          </header>
        </div>
        <span
          className={`task-create__draft-state${task ? ' task-create__draft-state--saved' : ''}`}
        >
          {task ? (
            <CheckCircle2 size={15} strokeWidth={2.2} aria-hidden="true" />
          ) : (
            <Clock3 size={15} strokeWidth={2.2} aria-hidden="true" />
          )}
          {task ? '草稿已保存' : '尚未建立草稿'}
        </span>
      </div>

      {scopedError?.scope === 'resume' ? (
        <div className="task-create__error">
          <ErrorPanel error={scopedError.error} />
        </div>
      ) : null}

      <main className="task-create__desk" aria-busy={Boolean(busyAction)}>
        <div className="task-create__pipeline">
          {/* 左栏为五步收集列：类型 → 名称 → 目标表 → 来源材料 → 提示词。
              步骤序号承载真实填答次序（类型锁定、生成任务无目标表、提示词按类型必填），
              非装饰性编号；每步以 1px 薄雾线分隔，共享同一节奏。 */}
          <section className="task-create__steps" aria-label="任务配置步骤">
            <div className="task-create__step">
              <span className="task-create__step-no" aria-hidden="true" />
              <div className="task-create__step-body">
                {/* 任务类型二选一：原生 radio 组保证键盘可达；草稿建立后锁定
                    （类型随 createDraft 落库，创建后不可更改）。切换不重置已填输入。 */}
                <fieldset
                  className="task-create__type-fieldset"
                  disabled={typeLocked || busyAction === 'resume'}
                >
                  <legend className="task-create__type-legend">
                    任务类型
                    <span className="task-create__type-hint">
                      {typeLocked ? '类型已随草稿保存，创建后不可更改' : '创建后不可更改'}
                    </span>
                  </legend>
                  <div className="task-create__type-options">
                    {taskTypeOptions.map((option) => {
                      const TypeIcon = option.icon
                      const active = taskType === option.value
                      return (
                        <label
                          key={option.value}
                          className={`task-create__type-option${active ? ' task-create__type-option--active' : ''}`}
                        >
                          <input
                            className="task-create__type-radio"
                            type="radio"
                            name="task-type"
                            value={option.value}
                            checked={active}
                            onChange={() => updateTaskType(option.value)}
                          />
                          <span className="task-create__type-icon">
                            <TypeIcon size={16} strokeWidth={2.1} aria-hidden="true" />
                          </span>
                          <span className="task-create__type-copy">
                            <span className="task-create__type-label">{option.label}</span>
                            <span className="task-create__type-caption">{option.caption}</span>
                          </span>
                        </label>
                      )
                    })}
                  </div>
                </fieldset>
              </div>
            </div>

            <div className="task-create__step">
              <span className="task-create__step-no" aria-hidden="true" />
              <div className="task-create__step-body task-create__step-body--name">
                <TextField
                  id="task-name"
                  label="任务名称"
                  placeholder="例如：2026 年奖学金申请"
                  value={name}
                  error={nameError}
                  description={
                    task
                      ? '任务名已随草稿保存；如需更名，请返回任务列表重新建立草稿。'
                      : '首次选择文件时会自动建立本地草稿，并锁定当前名称。'
                  }
                  required
                  maxLength={80}
                  disabled={Boolean(task) || busyAction === 'resume'}
                  onChange={(event) => updateName(event.target.value)}
                />
                {scopedError?.scope === 'draft' ? (
                  <div className="task-create__error">
                    <ErrorPanel error={scopedError.error} />
                  </div>
                ) : null}
              </div>
            </div>

            {/* 目标工作簿区块仅填表任务渲染【阶段 4】：生成任务无目标表概念，
                上传入口与已选目标卡片整体隐藏（frontend-structure §6.1 条件渲染约定）。 */}
            {!isGenerate ? (
              <div className="task-create__step">
                <span className="task-create__step-no" aria-hidden="true" />
                <div className="task-create__step-body">
                  <div className="task-create__section-head">
                    <div className="task-create__section-copy">
                      <h2 className="task-create__section-title">目标工作簿</h2>
                      <p className="task-create__section-note">
                        仅一张非空 .xlsx，始终生成新文件。
                      </p>
                    </div>
                    <Button
                      variant="outlined"
                      disabled={Boolean(busyAction)}
                      isLoading={busyAction === 'target' || busyAction === 'draft'}
                      loadingLabel="正在选择"
                      leadingIcon={<FolderOpen size={16} strokeWidth={2.1} aria-hidden="true" />}
                      onClick={() => void handleSelectTarget()}
                    >
                      {targetFile ? '重新选择目标表' : '选择目标工作簿'}
                    </Button>
                  </div>
                  {targetFile ? (
                    <TaskFileRow
                      file={targetFile}
                      displayStatus={
                        busyAction === 'prepare' && targetFile.status === 'pending'
                          ? 'reading'
                          : targetFile.status
                      }
                      disabled={Boolean(busyAction)}
                      removing={busyAction === `remove:${targetFile.id}`}
                      onRemove={(file) => void handleRemoveFile(file)}
                    />
                  ) : (
                    <div className="task-create__empty">
                      <span className="task-create__empty-icon" aria-hidden="true">
                        <FileSpreadsheet size={18} strokeWidth={2} />
                      </span>
                      <div>
                        <p className="task-create__empty-title">先选择要填写的 Excel 表</p>
                        <p className="task-create__empty-copy">
                          系统选择器负责校验文件；页面不会接收 File 对象或本机路径。
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            ) : null}

            <div className="task-create__step">
              <span className="task-create__step-no" aria-hidden="true" />
              <div className="task-create__step-body">
                <div className="task-create__section-head">
                  <div className="task-create__section-copy">
                    <h2 className="task-create__section-title">来源材料</h2>
                    <p className="task-create__section-note">
                      支持 PDF、Word、Excel、TXT 与图片，可一次选择多份。
                    </p>
                  </div>
                  <div className="task-create__source-actions">
                    <Button
                      variant="outlined"
                      disabled={Boolean(busyAction)}
                      isLoading={busyAction === 'source' || busyAction === 'draft'}
                      loadingLabel="正在选择"
                      leadingIcon={<FilePlus2 size={16} strokeWidth={2.1} aria-hidden="true" />}
                      onClick={() => void handleAddSources()}
                    >
                      添加来源材料
                    </Button>
                    <Button
                      variant="outlined"
                      disabled={Boolean(busyAction)}
                      isLoading={busyAction === 'source' || busyAction === 'draft'}
                      loadingLabel="正在选择"
                      leadingIcon={<LibraryBig size={16} strokeWidth={2.1} aria-hidden="true" />}
                      onClick={() => setPickerOpen(true)}
                    >
                      从资料库选择
                    </Button>
                  </div>
                </div>
                {sourceFiles.length > 0 ? (
                  <div className="task-create__source-list" aria-label="已选来源材料">
                    {/* 来源行统一消费 SourceFileRow【步骤 10】：承载资料库回链徽标、
                      已删条目提示条与副本缺失错误态三态韧性；目标工作簿行保持
                      TaskFileRow（无资料库来源语义）。 */}
                    {sourceFiles.map((file) => (
                      <SourceFileRow
                        key={file.id}
                        file={file}
                        displayStatus={
                          busyAction === 'prepare' && file.status === 'pending'
                            ? 'reading'
                            : file.status
                        }
                        disabled={Boolean(busyAction)}
                        removing={busyAction === `remove:${file.id}`}
                        onRemove={(selectedFile) => void handleRemoveFile(selectedFile)}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="task-create__empty">
                    <span className="task-create__empty-icon" aria-hidden="true">
                      <FilePlus2 size={18} strokeWidth={2} />
                    </span>
                    <div>
                      <p className="task-create__empty-title">加入支撑填表内容的全部材料</p>
                      <p className="task-create__empty-copy">
                        重复内容会按 Hash 复用；不会建立资料库或跨任务知识索引。
                      </p>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* 任务提示词【阶段 4】：生成任务必填、填表任务选填；草稿建立后仍可编辑，
                修改在推进流程（准备/开始）前由 hook 统一落库并派生新版本。 */}
            <div className="task-create__step">
              <span className="task-create__step-no" aria-hidden="true" />
              <div className="task-create__step-body">
                <PromptField
                  id="task-prompt"
                  value={prompt}
                  onChange={updatePrompt}
                  required={isGenerate}
                  error={promptError}
                  disabled={busyAction === 'resume'}
                  description={
                    isGenerate
                      ? '必填：生成指令或问题，会与全部来源文件一同进入模型上下文。'
                      : '选填：填写口径、评定标准或特殊约定，会随文件清单一并进入模型上下文。'
                  }
                />
              </div>
            </div>

            {notice ? (
              <p className="task-create__notice" role="status" aria-live="polite">
                <CheckCircle2 size={15} strokeWidth={2.2} aria-hidden="true" />
                {notice}
              </p>
            ) : null}

            {scopedError && ['target', 'source', 'files'].includes(scopedError.scope) ? (
              <div className="task-create__error">
                <ErrorPanel error={scopedError.error} onRetry={retryAction} />
              </div>
            ) : null}
          </section>

          <aside className="task-create__capacity" aria-labelledby="context-budget-title">
            <div className="task-create__capacity-body">
              {/* 准备与容量检查动作收进门禁中枢：左栏只负责收集输入，右栏负责
                  校验与启动，证据（状态/进度/清单）与其触发动作同栏呈现。 */}
              <div className="task-create__prepare">
                <Button
                  variant="secondary"
                  className="task-create__prepare-button"
                  disabled={
                    !task ||
                    (!isGenerate && !targetFile) ||
                    sourceFiles.length === 0 ||
                    Boolean(busyAction)
                  }
                  isLoading={busyAction === 'prepare' || busyAction === 'capacity'}
                  loadingLabel={busyAction === 'capacity' ? '正在检查容量' : '正在准备文件'}
                  leadingIcon={<RefreshCw size={16} strokeWidth={2.1} aria-hidden="true" />}
                  onClick={() => void handlePrepareAndCheck()}
                >
                  {allFiles.some((file) => file.status === 'failed')
                    ? '重新准备并检查容量'
                    : '准备文件并检查容量'}
                </Button>
                <p className="task-create__file-gate">
                  {allFilesReady
                    ? `${allFiles.length} 份文件已全部准备完成`
                    : '文件集合改变后必须重新准备并检查容量'}
                </p>
              </div>

              <div className="task-create__capacity-head">
                <div className="task-create__section-copy">
                  <h2 id="context-budget-title" className="task-create__section-title">
                    Context Budget
                  </h2>
                  <p className="task-create__provider">
                    {providerId && modelId
                      ? `${providerId} / ${modelId}`
                      : '建立草稿后确定 Provider / model'}
                  </p>
                </div>
                <BudgetStatus status={capacityStatus} />
              </div>

              <div
                className={`task-create__budget-track${
                  capacityStatus === 'exceeded' ? ' task-create__budget-track--exceeded' : ''
                }`}
                role="progressbar"
                aria-label="上下文预计总量占 Provider 上限"
                aria-valuemin={0}
                aria-valuemax={budget?.providerLimit ?? 1}
                aria-valuenow={budget?.estimatedTotal ?? 0}
              >
                <div
                  className="task-create__budget-segment task-create__budget-segment--input"
                  style={
                    {
                      '--segment-ratio': budget
                        ? String(budgetSegmentRatio(budget.estimatedInput, budget.providerLimit))
                        : '0'
                    } as CSSProperties
                  }
                />
                <div
                  className="task-create__budget-segment task-create__budget-segment--output"
                  style={
                    {
                      '--segment-ratio': budget
                        ? String(budgetSegmentRatio(budget.reservedOutput, budget.providerLimit))
                        : '0'
                    } as CSSProperties
                  }
                />
                <div
                  className="task-create__budget-segment task-create__budget-segment--margin"
                  style={
                    {
                      '--segment-ratio': budget
                        ? String(budgetSegmentRatio(budget.safetyMargin, budget.providerLimit))
                        : '0'
                    } as CSSProperties
                  }
                />
              </div>

              <dl className="task-create__budget-list">
                <div className="task-create__budget-row">
                  <dt className="task-create__budget-label">Provider 上限</dt>
                  <dd className="task-create__budget-value">
                    {budget ? formatUnits(budget.providerLimit) : '—'}
                  </dd>
                </div>
                <div className="task-create__budget-row">
                  <dt className="task-create__budget-label">
                    <span className="task-create__budget-dot" aria-hidden="true" />
                    预计输入
                  </dt>
                  <dd className="task-create__budget-value">
                    {budget ? formatUnits(budget.estimatedInput) : '—'}
                  </dd>
                </div>
                <div className="task-create__budget-row">
                  <dt className="task-create__budget-label">
                    <span
                      className="task-create__budget-dot task-create__budget-dot--output"
                      aria-hidden="true"
                    />
                    输出预留
                  </dt>
                  <dd className="task-create__budget-value">
                    {budget ? formatUnits(budget.reservedOutput) : '—'}
                  </dd>
                </div>
                <div className="task-create__budget-row">
                  <dt className="task-create__budget-label">
                    <span
                      className="task-create__budget-dot task-create__budget-dot--margin"
                      aria-hidden="true"
                    />
                    安全余量
                  </dt>
                  <dd className="task-create__budget-value">
                    {budget ? formatUnits(budget.safetyMargin) : '—'}
                  </dd>
                </div>
                <div className="task-create__budget-row">
                  <dt className="task-create__budget-label">预计总量</dt>
                  <dd className="task-create__budget-value">
                    {budget ? formatUnits(budget.estimatedTotal) : '—'}
                  </dd>
                </div>
              </dl>

              {budget && budget.blockingReasons.length > 0 ? (
                <ul className="task-create__blocking" aria-label="容量阻断原因">
                  {budget.blockingReasons.map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                  {budget.status === 'exceeded' ? (
                    <li>请移除或替换材料，或联系管理员切换更大上下文的 Provider；不能强行继续。</li>
                  ) : null}
                </ul>
              ) : null}

              {scopedError && ['capacity', 'analysis'].includes(scopedError.scope) ? (
                <div className="task-create__error">
                  <ErrorPanel error={scopedError.error} onRetry={retryAction} />
                </div>
              ) : null}
            </div>

            <div className="task-create__capacity-footer">
              <label className="task-create__privacy">
                <input
                  className="task-create__privacy-input"
                  type="checkbox"
                  checked={privacyConfirmed}
                  disabled={!allFilesReady || capacityStatus !== 'fits' || Boolean(busyAction)}
                  onChange={(event) => setPrivacyConfirmed(event.target.checked)}
                />
                <span className="task-create__privacy-copy">
                  {isGenerate
                    ? `我确认将全部 ${sourceFiles.length} 份来源材料完整发送给当前 Provider；不做摘要、截断、抽样或部分提交。`
                    : `我确认将目标表与全部 ${sourceFiles.length} 份来源材料完整发送给当前 Provider；不做摘要、截断、抽样或部分提交。`}
                </span>
              </label>

              <div className="task-create__primary">
                {/* 主操作按类型分叉【阶段 4】：填表"开始分析"走 analyze；生成"开始生成"
                    走 confirm（服务层生成分支直接产出 markdown 产物，无人工审核）。
                    重新执行编辑态统一为"保存并重新执行"（PRD §5.15：保存后新版本
                    完整重跑），底层仍是同一条 prepare → capacity → analyze/confirm 链路。 */}
                <Button
                  variant="primary"
                  disabled={!canSubmit}
                  isLoading={busyAction === 'analysis'}
                  loadingLabel={
                    isRerunEditing
                      ? '正在重新执行'
                      : isGenerate
                        ? '正在开始生成'
                        : '正在提交完整文件集合'
                  }
                  leadingIcon={
                    isGenerate ? (
                      <Sparkles size={17} strokeWidth={2.1} aria-hidden="true" />
                    ) : (
                      <ShieldCheck size={17} strokeWidth={2.1} aria-hidden="true" />
                    )
                  }
                  onClick={() => void handleStart()}
                >
                  {isRerunEditing ? '保存并重新执行' : isGenerate ? '开始生成' : '开始分析'}
                </Button>
              </div>
              <p className="task-create__gate-note" aria-live="polite">
                {gateMessage}
              </p>
            </div>
          </aside>
        </div>

        {/* Mock 边界脚注：常驻但退后（caption 级），不再占据页头黄金位置。 */}
        <footer className="task-create__desk-foot">
          <CircleHelp size={14} strokeWidth={2} aria-hidden="true" />
          阶段 1 Mock 使用确定性演示元数据验证流程，不代表已经读取或上传真实文件内容。
        </footer>
      </main>

      {/* 资料库选择器：确认后先关闭对话框再交给 handler 复制，页面按钮随
          busyAction 'source' 转入互斥加载态；取消与右上角关闭一致只卸载。 */}
      {pickerOpen ? (
        <LibrarySourcePicker
          onClose={() => setPickerOpen(false)}
          onConfirm={(entryIds) => {
            setPickerOpen(false)
            void handleAddSourcesFromLibrary(entryIds)
          }}
        />
      ) : null}
    </Wrapper>
  )
}
