import { ArrowRight, Check, Circle, LoaderCircle, ShieldCheck, X } from 'lucide-react'
import styled from 'styled-components'
import type { BackendConnection } from '@shared/contracts/settings'
import type { AnalysisStep, FillTaskState, TaskStatus } from '@shared/contracts/task'
import { Button } from '../../../components/Button/Button'

interface AnalysisProgressPanelProps {
  task: FillTaskState
  onContinue: () => void
  /**
   * 后端连接模式【阶段 5 步骤 10】：real 模式下填表任务仍走本地 Mock 分析
   * （真实填表分析属阶段 6），进度页必须显式提示、不谎称真实；缺省按 mock 不提示。
   */
  backendConnection?: BackendConnection
}

interface DirectAnalysisStep {
  id: string
  label: string
}

// 填表任务五步序列：id 与 analysis-mock-engine 的 initialAnalysisSteps 一一对应
// （容量复核步骤已随容量门禁移除，2026-09 产品决策）。
const directAnalysisSteps: ReadonlyArray<DirectAnalysisStep> = [
  { id: 'prepare-files', label: '文件准备' },
  { id: 'submit-batch', label: '整批提交' },
  { id: 'direct-analysis', label: '直接模型分析' },
  { id: 'validate-output', label: '结构化输出校验' },
  { id: 'human-review', label: '等待人工处理' }
]

// 生成任务三步序列：id 与 analysis-mock-engine 的 initialGenerationSteps 一一
// 对应（适配 → 生成 → 产物登记；容量复核步骤已随容量门禁移除，2026-09 产品决策，
// Main 侧步骤数据不再产出该阶段）；步骤状态仍只读 Main 推进的 state.steps，
// Renderer 不自行推进。
const generationProgressSteps: ReadonlyArray<DirectAnalysisStep> = [
  { id: 'adapt-inputs', label: '适配来源材料' },
  { id: 'generate-output', label: '执行内容生成' },
  { id: 'register-artifacts', label: '登记生成产物' }
]

const stepStatusLabels: Record<AnalysisStep['status'], string> = {
  pending: '等待开始',
  running: '正在处理',
  completed: '已完成',
  failed: '处理失败'
}

const continueStatuses = new Set<TaskStatus>([
  'draft',
  'awaiting_user_input',
  'awaiting_confirmation',
  'completed'
])

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.xl};
  padding: ${({ theme }) => theme.spacing.xl};
  border: 1px solid ${({ theme }) => theme.colors.border.subtle};
  border-radius: ${({ theme }) => theme.radii.md};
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
    font-variant-numeric: tabular-nums;
  }

  .analysis-panel__track {
    height: 8px;
    overflow: hidden;
    margin-top: ${({ theme }) => theme.spacing.sm};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .analysis-panel__bar {
    height: 100%;
    width: 100%;
    border-radius: inherit;
    background: ${({ theme }) => theme.colors.action.primary};
    transform-origin: left center;
    transform: scaleX(var(--analysis-progress, 0));
    // 只过渡 transform，避免 width 动画引发的整行布局抖动。
    transition: transform ${({ theme }) => theme.motion.normal};
  }

  .analysis-panel__steps {
    display: grid;
  }

  .analysis-panel__step {
    position: relative;
    min-height: 60px;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .analysis-panel__step:not(:last-child)::after {
    position: absolute;
    top: 37px;
    bottom: -9px;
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
    color: ${({ theme }) => theme.colors.fileStatus.processing};
    border-color: ${({ theme }) => theme.colors.fileStatus.processing};
    background: ${({ theme }) => theme.colors.fileStatus.processingSurface};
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
    grid-template-columns: 36px minmax(0, 1fr);
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .analysis-panel__notice-mark {
    width: 36px;
    height: 36px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .analysis-panel__notice-title {
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .analysis-panel__notice-copy {
    max-width: 70ch;
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .analysis-panel__completion {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.fileStatus.parsed};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
  }

  .analysis-panel__completion-title {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    font-weight: ${({ theme }) => theme.typography.weightBold};
  }

  .analysis-panel__completion-copy {
    max-width: 65ch;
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
    .analysis-panel__bar {
      transition: none;
    }

    .analysis-panel__step-mark--running svg {
      animation: none;
    }
  }
`

function StepIcon({ status }: Pick<AnalysisStep, 'status'>): React.JSX.Element {
  if (status === 'completed') return <Check size={17} strokeWidth={2.2} aria-hidden="true" />
  if (status === 'running') return <LoaderCircle size={17} strokeWidth={2} aria-hidden="true" />
  if (status === 'failed') return <X size={17} strokeWidth={2.2} aria-hidden="true" />
  return <Circle size={14} strokeWidth={1.8} aria-hidden="true" />
}

function getStepStatus(task: FillTaskState, stepId: string): AnalysisStep['status'] {
  const authoritativeStep = task.steps.find((step) => step.id === stepId)
  if (authoritativeStep) return authoritativeStep.status

  // 历史快照可能没有完整六步，缺失阶段保持等待，避免 Renderer 猜测或随机推进。
  if (
    stepId === 'human-review' &&
    ['awaiting_user_input', 'awaiting_confirmation'].includes(task.status)
  ) {
    return 'running'
  }
  if (stepId === 'human-review' && task.status === 'completed') return 'completed'
  return 'pending'
}

// 生成任务没有审核环节与目标表：完成文案指向 Markdown 结果页，草稿文案只提来源材料
// 与任务提示词；awaiting_* 两态在生成链路不会出现，无需生成侧分支。
function getGenerationContinueCopy(status: TaskStatus): {
  title: string
  copy: string
  action: string
} {
  if (status === 'draft') {
    return {
      title: '任务需要补充材料',
      copy: '返回任务配置页，确认来源材料和任务提示词后再开始生成。',
      action: '继续配置'
    }
  }
  return {
    title: '任务结果已生成',
    copy: '进入结果页查看 Markdown 生成结果，可预览、复制正文或导出 .md 文件。',
    action: '查看结果'
  }
}

function getContinueCopy(task: FillTaskState): { title: string; copy: string; action: string } {
  if (task.taskType === 'generate') return getGenerationContinueCopy(task.status)

  const status = task.status
  if (status === 'draft') {
    return {
      title: '任务需要补充文件',
      copy: '返回任务配置页，确认目标表和完整来源材料后再开始分析。',
      action: '继续配置'
    }
  }
  if (status === 'awaiting_user_input') {
    return {
      title: '分析完成，需要处理风险字段',
      copy: '系统发现冲突、缺失或 AI 推断内容，请逐项确认后再生成结果。',
      action: '处理风险字段'
    }
  }
  if (status === 'awaiting_confirmation') {
    return {
      title: '字段处理已完成',
      copy: '进入审核页检查全部写入值，确认后才会生成新的 Excel 文件。',
      action: '进入审核'
    }
  }
  return {
    title: '任务结果已生成',
    copy: '进入结果页查看校验报告，并导出任务登记的产物。',
    action: '查看结果'
  }
}

// 进度面板按任务类型切换步骤表与文案：填表固定六步、生成固定四步，
// 两者都只消费 Main 的权威快照，不自行推进任务。
export function AnalysisProgressPanel({
  task,
  onContinue,
  backendConnection = 'mock'
}: AnalysisProgressPanelProps): React.JSX.Element {
  const isGeneration = task.taskType === 'generate'
  const progressSteps = isGeneration ? generationProgressSteps : directAnalysisSteps
  const progressAriaLabel = isGeneration ? '任务生成进度' : '任务直接分析进度'
  const canContinue = continueStatuses.has(task.status)
  const continueCopy = canContinue ? getContinueCopy(task) : null

  return (
    <Wrapper as="section" aria-label={progressAriaLabel}>
      <div>
        <div className="analysis-panel__progress-copy">
          <p className="analysis-panel__progress-label">任务进度</p>
          <p className="analysis-panel__progress-value">{task.progress}%</p>
        </div>
        <div
          className="analysis-panel__track"
          role="progressbar"
          aria-label={progressAriaLabel}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={task.progress}
        >
          <div
            className="analysis-panel__bar"
            style={{ '--analysis-progress': String(task.progress / 100) } as React.CSSProperties}
          />
        </div>
      </div>

      <div className="analysis-panel__steps">
        {progressSteps.map((step) => {
          const status = getStepStatus(task, step.id)
          return (
            <div className="analysis-panel__step" key={step.id}>
              <span className={`analysis-panel__step-mark analysis-panel__step-mark--${status}`}>
                <StepIcon status={status} />
              </span>
              <div>
                <p className="analysis-panel__step-title">{step.label}</p>
                <p className="analysis-panel__step-status">{stepStatusLabels[status]}</p>
              </div>
            </div>
          )
        })}
      </div>

      {continueCopy ? (
        <div className="analysis-panel__completion" role="status">
          <div>
            <p className="analysis-panel__completion-title">{continueCopy.title}</p>
            <p className="analysis-panel__completion-copy">{continueCopy.copy}</p>
          </div>
          <Button
            variant="primary"
            leadingIcon={<ArrowRight size={16} strokeWidth={2} aria-hidden="true" />}
            onClick={onContinue}
          >
            {continueCopy.action}
          </Button>
        </div>
      ) : null}

      <aside className="analysis-panel__notice">
        <span className="analysis-panel__notice-mark" aria-hidden="true">
          <ShieldCheck size={18} strokeWidth={2} />
        </span>
        <div>
          <p className="analysis-panel__notice-title">完整材料整批处理，原文件保持不变</p>
          <p className="analysis-panel__notice-copy">
            {isGeneration
              ? '全部来源材料与任务提示词会进入同一次生成请求；结果只登记为新的 Markdown 产物，不修改任何原始文件。'
              : '目标表、Form Schema 与全部来源材料会进入同一次模型请求；人工确认前不会写入或覆盖原始 Excel。'}
          </p>
          {/* real 模式填表诚实提示【阶段 5 步骤 10】：填表分析仍为本地 Mock，
              真实填表分析在阶段 6 接入——不谎称真实，也不静默混用。 */}
          {backendConnection === 'real' && !isGeneration ? (
            <p className="analysis-panel__notice-copy">
              当前为真实后端模式：本填表任务的分析结果仍由本地 Mock 引擎生成，真实填表分析将在阶段 6
              接入。
            </p>
          ) : null}
        </div>
      </aside>
    </Wrapper>
  )
}
