import { Gauge, ShieldCheck, type LucideIcon } from 'lucide-react'
import styled from 'styled-components'
import type { FillReport } from '@shared/contracts/task'

// 报告统计全指标【阶段 8 步骤 5】：对齐 spec §4.9 定稿命名——七项计数
//（recognized/suggested/userModified/inferred/missing/conflicts/risks）与两项比率
//（completionRate/sourceCoverageRate）一一对应展示，数字与报告字段完全同源，
// 不做二次推导（每项都是 Main 端 deriveFillReport 的可复算谓词结果）。
interface ResultRate {
  key: 'completion' | 'coverage'
  label: string
  value: number
  icon: LucideIcon
}

interface ResultCount {
  key: keyof Pick<
    FillReport,
    'recognized' | 'suggested' | 'userModified' | 'inferred' | 'missing' | 'conflicts' | 'risks'
  >
  label: string
}

interface ResultMetricsProps {
  report: FillReport
}

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.md};

  .result-metrics__rates {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: ${({ theme }) => theme.spacing.md};
  }

  .result-metrics__rate {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .result-metrics__rate-icon {
    width: 40px;
    height: 40px;
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .result-metrics__rate-value,
  .result-metrics__rate-label,
  .result-metrics__count-value,
  .result-metrics__count-label {
    margin: 0;
  }

  .result-metrics__rate-value {
    font-size: ${({ theme }) => theme.typography.sizeLg};
    font-weight: ${({ theme }) => theme.typography.weightBold};
    font-variant-numeric: tabular-nums;
  }

  .result-metrics__rate-label {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  /* 更密的计数区：七项计数以紧凑网格并列（值 + 标签两行，无图标堆砌）。 */
  .result-metrics__counts {
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    gap: ${({ theme }) => theme.spacing.sm};
    margin: 0;
    padding: ${({ theme }) => theme.spacing.lg};
    list-style: none;
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .result-metrics__count {
    display: grid;
    gap: ${({ theme }) => theme.spacing.xs};
    justify-items: start;
    min-width: 0;
  }

  .result-metrics__count-value {
    font-size: ${({ theme }) => theme.typography.sizeLg};
    font-weight: ${({ theme }) => theme.typography.weightBold};
    font-variant-numeric: tabular-nums;
  }

  .result-metrics__count-label {
    overflow: hidden;
    max-width: 100%;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* 需要用户留意的计数（缺失/冲突/校验风险）用语义色区分，其余保持主文本色。 */
  .result-metrics__count-value--missing,
  .result-metrics__count-value--conflicts {
    color: ${({ theme }) => theme.colors.text.danger};
  }

  .result-metrics__count-value--risks {
    color: ${({ theme }) => theme.colors.text.warning};
  }

  @media (max-width: 1080px) {
    .result-metrics__counts {
      grid-template-columns: repeat(4, minmax(0, 1fr));
    }
  }
`

// 计数区口径：标签即契约字段的人类可读名，键与 FillReport 字段一一对应。
const RESULT_COUNTS: readonly ResultCount[] = [
  { key: 'recognized', label: '识别字段' },
  { key: 'suggested', label: '建议被采纳' },
  { key: 'userModified', label: '人工修改' },
  { key: 'inferred', label: 'AI 推断' },
  { key: 'missing', label: '缺失字段' },
  { key: 'conflicts', label: '冲突字段' },
  { key: 'risks', label: '校验风险' }
]

// 结果指标呈现报告统计全指标：两项比率卡 + 七项计数紧凑网格；数字与报告一一对应。
export function ResultMetrics({ report }: ResultMetricsProps): React.JSX.Element {
  const rates: ResultRate[] = [
    { key: 'completion', label: '填写完成率', value: report.completionRate, icon: Gauge },
    { key: 'coverage', label: '来源覆盖率', value: report.sourceCoverageRate, icon: ShieldCheck }
  ]

  return (
    <Wrapper role="region" aria-label="结果指标">
      <div className="result-metrics__rates">
        {rates.map((rate) => (
          <article className="result-metrics__rate" key={rate.key}>
            <span className="result-metrics__rate-icon" aria-hidden="true">
              <rate.icon size={19} strokeWidth={1.9} />
            </span>
            <div>
              <p className="result-metrics__rate-value">{rate.value}%</p>
              <p className="result-metrics__rate-label">{rate.label}</p>
            </div>
          </article>
        ))}
      </div>
      <ul className="result-metrics__counts" aria-label="报告计数">
        {RESULT_COUNTS.map((count) => (
          <li className="result-metrics__count" key={count.key}>
            <p
              className={`result-metrics__count-value${
                count.key === 'missing' || count.key === 'conflicts' || count.key === 'risks'
                  ? ` result-metrics__count-value--${count.key}`
                  : ''
              }`}
            >
              {report[count.key]}
            </p>
            <p className="result-metrics__count-label" title={count.label}>
              {count.label}
            </p>
          </li>
        ))}
      </ul>
    </Wrapper>
  )
}
