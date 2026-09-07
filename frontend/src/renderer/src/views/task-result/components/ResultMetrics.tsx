import { CheckCircle2, Gauge, ShieldCheck, Sparkles, type LucideIcon } from 'lucide-react'
import styled from 'styled-components'
import type { FillReport } from '@shared/contracts/task'

interface ResultMetric {
  label: string
  value: string | number
  icon: LucideIcon
}

interface ResultMetricsProps {
  report: FillReport
}

const Wrapper = styled.div`
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: ${({ theme }) => theme.spacing.md};

  .result-metrics__item {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .result-metrics__icon {
    width: 40px;
    height: 40px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .result-metrics__value,
  .result-metrics__label {
    margin: 0;
  }

  .result-metrics__value {
    font-size: ${({ theme }) => theme.typography.sizeLg};
    font-weight: ${({ theme }) => theme.typography.weightBold};
    font-variant-numeric: tabular-nums;
  }

  .result-metrics__label {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  @media (max-width: 1080px) {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
`

// 结果指标把报告摘要转换为固定四项统计；来源覆盖率只统计 SourceReference。
export function ResultMetrics({ report }: ResultMetricsProps): React.JSX.Element {
  const metrics: ResultMetric[] = [
    { label: '填写完成率', value: `${report.completionRate}%`, icon: Gauge },
    { label: '来源覆盖率', value: `${report.sourceCoverageRate}%`, icon: ShieldCheck },
    // 阶段 8 契约定稿后的过渡口径：已确认 = suggested（建议被直接采纳）+ userModified
    // （人工落值），数值与旧 confirmed 口径一致；步骤 5 将改造为报告统计全指标。
    { label: '已确认字段', value: report.suggested + report.userModified, icon: CheckCircle2 },
    { label: 'AI 推断 / 缺失', value: `${report.inferred} / ${report.missing}`, icon: Sparkles }
  ]

  return (
    <Wrapper role="region" aria-label="结果指标">
      {metrics.map((metric) => (
        <article className="result-metrics__item" key={metric.label}>
          <span className="result-metrics__icon" aria-hidden="true">
            <metric.icon size={19} strokeWidth={1.9} />
          </span>
          <div>
            <p className="result-metrics__value">{metric.value}</p>
            <p className="result-metrics__label">{metric.label}</p>
          </div>
        </article>
      ))}
    </Wrapper>
  )
}
