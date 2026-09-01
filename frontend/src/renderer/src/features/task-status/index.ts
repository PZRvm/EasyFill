import {
  Ban,
  CircleAlert,
  CircleCheck,
  FileSpreadsheet,
  LoaderCircle,
  UserRoundCheck,
  type LucideIcon
} from 'lucide-react'
import type { TaskStatus } from '@shared/contracts/task'

// 状态徽标的语义色档位，与各视图样式中 --neutral / --processing 等修饰类一一对应。
export type TaskStatusTone = 'neutral' | 'processing' | 'attention' | 'success' | 'danger'

// 单个任务状态的完整展示翻译：中文文案、语义色档位与功能图标。
export interface TaskStatusPresentation {
  label: string
  tone: TaskStatusTone
  icon: LucideIcon
}

// 任务状态机的唯一展示映射：新增或改名状态时只需更新这一处（Record 键完整性由类型约束）。
// 合并决策：task-list 与 task-progress 原有两份映射中，全部 tone 以及除 draft 外的 label 完全
// 一致；draft 的 label（“草稿” vs “等待配置文件”）与 draft / awaiting_user_input /
// awaiting_confirmation 三处图标存在真实差异。此处以任务列表（由旧 TaskTable 迁移而来）的
// 取值作为基准，进度页在其视图内对差异字段做显式覆盖，不静默改变任一页面的可见展示。
export const taskStatusMeta: Record<TaskStatus, TaskStatusPresentation> = {
  draft: { label: '草稿', tone: 'neutral', icon: FileSpreadsheet },
  preparing_files: { label: '正在准备文件', tone: 'processing', icon: LoaderCircle },
  checking_context: { label: '正在复核容量', tone: 'processing', icon: LoaderCircle },
  analyzing: { label: '正在直接分析', tone: 'processing', icon: LoaderCircle },
  awaiting_user_input: { label: '等待处理风险', tone: 'attention', icon: UserRoundCheck },
  awaiting_confirmation: { label: '等待审核确认', tone: 'attention', icon: UserRoundCheck },
  filling: { label: '正在生成新表', tone: 'processing', icon: LoaderCircle },
  validating: { label: '正在校验结果', tone: 'processing', icon: LoaderCircle },
  completed: { label: '已完成', tone: 'success', icon: CircleCheck },
  failed: { label: '处理失败', tone: 'danger', icon: CircleAlert },
  cancelled: { label: '已取消', tone: 'neutral', icon: Ban }
}
