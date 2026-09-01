// 字节与任务时间戳的展示级格式化：只做纯展示翻译，不携带业务状态语义。
// 任务列表、系统诊断与 Provider 能力面板共用同一份进位规则，避免各视图行为漂移。

// 字节数值按 B / KB / MB 三档展示：
// - 1 KB 以下直接以 B 显示；
// - KB 档向上取整（不足整 KB 的部分也进位，符合“至少占 1 KB”的直觉）；
// - MB 档保留一位小数，与设置页诊断容量的既有展示一致。
export function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${Math.ceil(value / 1024)} KB`
  return `${(value / 1024 / 1024).toFixed(1)} MB`
}

// 任务时间戳统一按 zh-CN 两位数“月/日 时:分”展示，用于任务卡片与详情页的更新时间。
export function formatTaskTimestamp(value: string): string {
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(new Date(value))
}
