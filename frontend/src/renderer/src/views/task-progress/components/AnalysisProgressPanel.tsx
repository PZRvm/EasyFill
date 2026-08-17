import { ArrowRight, Check, Circle, LoaderCircle, ShieldCheck, X } from 'lucide-react'
import styled from 'styled-components'
import type { AnalysisStep, FillTaskState } from '@shared/contracts/task'
import { Button } from '../../../components/Button/Button'

interface AnalysisProgressPanelProps {
  task: FillTaskState
  onContinue: () => void
}

const stepStatusLabels: Record<AnalysisStep['status'], string> = {
  pending: '等待开始',
  running: '正在处理',
  completed: '已完成',
  failed: '处理失败'
}

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.xl};
  padding: ${({ theme }) => theme.spacing.xl};
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.lg};
  background: ${({ theme }) => theme.colors.surface.raised};

  .analysis-panel__progress-copy,
  .analysis-panel__step,
  .analysis-panel__completion {
    display: flex;
    align-items: center;
  }

  .analysis-panel__progress-copy {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .analysis-panel__progress-label,
  .analysis-panel__progress-value,
  .analysis-panel__step-title,
  .analysis-panel__step-status,
  .analysis-panel__notice-title,
  .analysis-panel__notice-copy,
  .analysis-panel__completion-title,
  .analysis-panel__completion-copy {
    margin: 0;
  }

  .analysis-panel__progress-label {
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .analysis-panel__progress-value {
    color: ${({ theme }) => theme.colors.text.link};
    font-size: ${({ theme }) => theme.typography.sizeLg};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .analysis-panel__track {
    height: 10px;
    overflow: hidden;
    border-radius: ${({ theme }) => theme.radii.xl};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .analysis-panel__bar {
    height: 100%;
    border-radius: inherit;
    background: ${({ theme }) => theme.colors.action.primary};
    transition: width ${({ theme }) => theme.motion.normal};
  }

  .analysis-panel__steps {
    display: grid;
  }

  .analysis-panel__step {
    position: relative;
    min-height: 62px;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .analysis-panel__step:not(:last-child)::after {
    position: absolute;
    top: 38px;
    bottom: -10px;
    left: 17px;
    width: 1px;
    content: '';
    background: ${({ theme }) => theme.colors.border.subtle};
  }

  .analysis-panel__step-mark {
    width: 36px;
    height: 36px;
    display: grid;
    place-items: center;
    z-index: 1;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.secondary};
    border: 1px solid ${({ theme }) => theme.colors.border.default};
    border-radius: ${({ theme }) => theme.radii.xl};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .analysis-panel__step-mark--completed {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    border-color: ${({ theme }) => theme.colors.fileStatus.parsed};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .analysis-panel__step-mark--running {
    color: ${({ theme }) => theme.colors.text.link};
    border-color: ${({ theme }) => theme.colors.border.focus};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }

  .analysis-panel__step-mark--failed {
    color: ${({ theme }) => theme.colors.text.danger};
    border-color: ${({ theme }) => theme.colors.border.danger};
    background: ${({ theme }) => theme.colors.statusSurface.conflict};
  }

  .analysis-panel__step-mark--running svg {
    animation: analysis-panel-spin 1.2s linear infinite;
  }

  .analysis-panel__step-title {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .analysis-panel__step-status {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .analysis-panel__notice {
    display: grid;
    grid-template-columns: 36px 1fr;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .analysis-panel__notice-mark {
    width: 36px;
    height: 36px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .analysis-panel__notice-title {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .analysis-panel__notice-copy {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .analysis-panel__completion {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.fileStatus.parsed};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .analysis-panel__completion-title {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .analysis-panel__completion-copy {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  @keyframes analysis-panel-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .analysis-panel__step-mark--running svg {
      animation-duration: 2.4s;
    }
  }
`

function StepIcon({ status }: Pick<AnalysisStep, 'status'>): React.JSX.Element {
  if (status === 'completed') return <Check size={17} strokeWidth={2.2} aria-hidden="true" />
  if (status === 'running') return <LoaderCircle size={17} strokeWidth={2} aria-hidden="true" />
  if (status === 'failed') return <X size={17} strokeWidth={2.2} aria-hidden="true" />
  return <Circle size={14} strokeWidth={1.8} aria-hidden="true" />
}

// 进度面板只根据任务快照呈现阶段、完成提示和安全说明，不自行推进任务。
export function AnalysisProgressPanel({
  task,
  onContinue
}: AnalysisProgressPanelProps): React.JSX.Element {
  const analysisComplete = task.status === 'awaiting_user_input'
  const routeMismatch = ['awaiting_confirmation', 'completed'].includes(task.status)

  return (
    <Wrapper as="section" aria-label="任务分析进度">
      <div>
        <div className="analysis-panel__progress-copy">
          <p className="analysis-panel__progress-label">整体进度</p>
          <p className="analysis-panel__progress-value">{task.progress}%</p>
        </div>
        <div
          className="analysis-panel__track"
          role="progressbar"
          aria-label="任务分析进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={task.progress}
        >
          <div className="analysis-panel__bar" style={{ width: `${task.progress}%` }} />
        </div>
      </div>

      <div className="analysis-panel__steps">
        {task.steps.map((step) => (
          <div className="analysis-panel__step" key={step.id}>
            <span className={`analysis-panel__step-mark analysis-panel__step-mark--${step.status}`}>
              <StepIcon status={step.status} />
            </span>
            <div>
              <p className="analysis-panel__step-title">{step.label}</p>
              <p className="analysis-panel__step-status">{stepStatusLabels[step.status]}</p>
            </div>
          </div>
        ))}
      </div>

      {analysisComplete ? (
        <div className="analysis-panel__completion" role="status">
          <div>
            <p className="analysis-panel__completion-title">分析完成，需要处理风险字段</p>
            <p className="analysis-panel__completion-copy">
              系统发现冲突、缺失或 AI 推断内容，请逐项确认后再生成结果。
            </p>
          </div>
          <Button
            variant="primary"
            leadingIcon={<ArrowRight size={16} strokeWidth={2} aria-hidden="true" />}
            onClick={onContinue}
          >
            处理风险字段
          </Button>
        </div>
      ) : null}

      {routeMismatch ? (
        <div className="analysis-panel__completion" role="status">
          <div>
            <p className="analysis-panel__completion-title">任务已进入下一阶段</p>
            <p className="analysis-panel__completion-copy">
              当前地址与任务状态不一致，可恢复到正确页面。
            </p>
          </div>
          <Button variant="primary" onClick={onContinue}>
            恢复任务
          </Button>
        </div>
      ) : null}

      <aside className="analysis-panel__notice">
        <span className="analysis-panel__notice-mark" aria-hidden="true">
          <ShieldCheck size={18} strokeWidth={2} />
        </span>
        <div>
          <p className="analysis-panel__notice-title">本地原文件保持不变</p>
          <p className="analysis-panel__notice-copy">
            当前仅重建模板结构并匹配证据，确认前不会写入或覆盖原始 Excel。
          </p>
        </div>
      </aside>
    </Wrapper>
  )
}
