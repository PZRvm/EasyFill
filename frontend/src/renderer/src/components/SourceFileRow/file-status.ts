import { CheckCircle2, CircleAlert, Clock3, LoaderCircle, type LucideIcon } from 'lucide-react'
import type { TaskFileStatus } from '@shared/contracts/task'

// 文件状态 → 中文标签 / 图标的唯一映射【审查 L2 收口】：目标工作簿行
// （TaskFileRow，task-create 私有）与来源材料行（SourceFileRow，公共组件）
// 此前各自持有一份逐字相同的副本，改文案时必然漂移；现集中于此共同消费。
// 徽标 JSX 的外观（配色、尺寸）仍由各自行组件自己的样式表达，这里只共享语义。
export const fileStatusLabels: Record<TaskFileStatus, string> = {
  pending: '等待读取',
  reading: '读取中',
  ready: '准备完成',
  failed: '读取失败'
}

export const fileStatusIcons: Record<TaskFileStatus, LucideIcon> = {
  pending: Clock3,
  reading: LoaderCircle,
  ready: CheckCircle2,
  failed: CircleAlert
}
