import { useEffect, useState } from 'react'
import { FileText, History, MessageSquareText } from 'lucide-react'
import styled from 'styled-components'
import type { TaskType, TaskVersionDetail } from '@shared/contracts/task'
import type { EasyFillError } from '@shared/errors'
import { ErrorPanel } from '../../../components/ErrorPanel/ErrorPanel'
import { LoadingState } from '../../../components/LoadingState/LoadingState'
import { StatusBadge } from '../../../components/StatusBadge/StatusBadge'
import { easyfillApi } from '../../../services/easyfill-api'
import { ResultMetrics } from './ResultMetrics'
import { ValidationIssues } from './ValidationIssues'

// 历史版本只读详情【阶段 8 步骤 6】：按选定版本号经 tasks.getVersionDetail 拉取快照，
// 呈现该版本的提示词快照 / 报告统计 / 字段明细 / 校验问题 / 产物清单——全部为该
// 版本数据（report 在 Main 端按该版本 decisions+issues 重算），不提供任何写操作
// 入口（"返回当前版本"动作由页面级提示条承接）。生成任务没有填表报告语义
//（spec §4.9 报告仅填表形态），只渲染提示词与产物清单，不渲染统计与字段明细。

interface VersionDetailViewProps {
  taskId: string
  version: number
  taskType: TaskType
}

const Wrapper = styled.div`
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};

  .version-detail__header,
  .version-detail__block-header {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .version-detail__header {
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .version-detail__heading {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .version-detail__title,
  .version-detail__note,
  .version-detail__prompt,
  .version-detail__block-title,
  .version-detail__empty {
    margin: 0;
  }

  .version-detail__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .version-detail__note {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .version-detail__prompt {
    padding: ${({ theme }) => theme.spacing.md};
    color: ${({ theme }) => theme.colors.text.primary};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    white-space: pre-wrap;
    overflow-wrap: break-word;
  }

  .version-detail__block {
    overflow: hidden;
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .version-detail__block-header {
    padding: ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .version-detail__block-title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .version-detail__table-wrap {
    overflow-x: auto;
  }

  .version-detail__table {
    width: 100%;
    min-width: 560px;
    border-collapse: collapse;
  }

  .version-detail__table th,
  .version-detail__table td {
    max-width: 320px;
    overflow: hidden;
    padding: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.md};
    text-align: left;
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .version-detail__table thead th {
    color: ${({ theme }) => theme.colors.text.secondary};
    border-top: 0;
    background: ${({ theme }) => theme.colors.surface.default};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .version-detail__value--empty {
    color: ${({ theme }) => theme.colors.text.secondary};
  }

  .version-detail__artifact-list {
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
    margin: 0;
    padding: ${({ theme }) => theme.spacing.lg};
    list-style: none;
  }

  .version-detail__artifact {
    display: flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .version-detail__artifact-name {
    overflow: hidden;
    max-width: 100%;
    color: ${({ theme }) => theme.colors.text.primary};
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .version-detail__artifact-meta {
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
    font-variant-numeric: tabular-nums;
  }

  .version-detail__empty {
    padding: ${({ theme }) => theme.spacing.lg};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }
`

/** 产物类型的人类可读名（该版本产物清单列）。 */
const ARTIFACT_TYPE_LABELS: Record<string, string> = {
  original_excel: '原始模板',
  output_excel: '已填写文件',
  report: '报告',
  preview: '预览',
  markdown: 'Markdown'
}

// 历史版本详情组件自带数据拉取（与 ResultPreview 消费 readOutputPreview 同一先例）：
// 页面只维护"正在查看的版本号"，本组件按版本号请求 getVersionDetail 并自管加载/
// 错误态；重试经内部 reloadKey 重新请求。全部回调 setState 都发生在异步 then/catch
// 中（不在 effect 体内同步 setState）。
export function VersionDetailView({
  taskId,
  version,
  taskType
}: VersionDetailViewProps): React.JSX.Element {
  const [detail, setDetail] = useState<TaskVersionDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<EasyFillError | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    let active = true
    async function loadVersionDetail(targetTaskId: string, targetVersion: number): Promise<void> {
      setLoading(true)
      try {
        const data = await easyfillApi.tasks.getVersionDetail(targetTaskId, targetVersion)
        if (!active) return
        setDetail(data)
        setError(null)
      } catch (caughtError) {
        if (!active) return
        setDetail(null)
        setError(caughtError as EasyFillError)
      } finally {
        if (active) setLoading(false)
      }
    }

    void loadVersionDetail(taskId, version)
    return () => {
      active = false
    }
  }, [reloadKey, taskId, version])

  if (loading) return <LoadingState label={`正在读取历史版本 v${version}`} />
  if (error || !detail) {
    return (
      <ErrorPanel
        error={
          error ?? { code: 'TASK_READ_FAILED', message: '历史版本详情读取失败', retryable: true }
        }
        onRetry={() => setReloadKey((current) => current + 1)}
      />
    )
  }

  const isFormFill = taskType === 'form_fill'

  return (
    <Wrapper>
      <header className="version-detail__header">
        <div>
          <div className="version-detail__heading">
            <History size={18} strokeWidth={1.9} aria-hidden="true" />
            <h2 className="version-detail__title">历史版本 v{version} 详情</h2>
          </div>
          <p className="version-detail__note">
            以下内容为该版本的只读复现快照：报告按该版本字段与校验问题重算，不提供任何写操作。
          </p>
        </div>
      </header>

      {detail.prompt ? (
        <section className="version-detail__block" aria-labelledby="version-prompt-title">
          <header className="version-detail__block-header">
            <MessageSquareText size={16} strokeWidth={1.9} aria-hidden="true" />
            <h3 id="version-prompt-title" className="version-detail__block-title">
              提示词快照
            </h3>
          </header>
          <p className="version-detail__prompt">{detail.prompt}</p>
        </section>
      ) : null}

      {isFormFill ? (
        <>
          {/* 审查 B4：决策被重跑清除的版本（有产物但零决策）不渲染统计区——
              空决策会算出"完成度 100%"的误导口径；提示文案替代。 */}
          {detail.decisions.length > 0 ? (
            <ResultMetrics report={detail.report} />
          ) : (
            <p className="version-detail__empty" role="status">
              {detail.artifacts.length > 0
                ? `该版本曾有写入产物，但字段决策记录已随重新执行清除——仅产物清单与提示词快照可查（v${version}）。`
                : `该版本没有字段决策记录（未进入分析产出）。`}
            </p>
          )}
          <section className="version-detail__block" aria-labelledby="version-fields-title">
            <header className="version-detail__block-header">
              <h3 id="version-fields-title" className="version-detail__block-title">
                字段明细（v{version}）
              </h3>
            </header>
            {detail.decisions.length === 0 ? (
              <p className="version-detail__empty">
                {detail.artifacts.length > 0
                  ? '字段决策记录已随重新执行清除。'
                  : '该版本没有字段决策记录。'}
              </p>
            ) : (
              <div className="version-detail__table-wrap">
                <table className="version-detail__table" aria-label="历史版本字段明细">
                  <thead>
                    <tr>
                      <th scope="col">字段</th>
                      <th scope="col">最终值</th>
                      <th scope="col">状态</th>
                      <th scope="col">人工修改</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.decisions.map((decision) => (
                      <tr key={decision.fieldId}>
                        <td title={decision.label}>{decision.label}</td>
                        <td
                          className={decision.finalValue ? '' : 'version-detail__value--empty'}
                          title={decision.finalValue}
                        >
                          {decision.finalValue || '保持为空'}
                        </td>
                        <td>
                          <StatusBadge status={decision.status} />
                        </td>
                        <td>{decision.userModified ? '是' : '否'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          <ValidationIssues issues={detail.issues} fields={detail.report.fields} />
        </>
      ) : null}

      <section className="version-detail__block" aria-labelledby="version-artifacts-title">
        <header className="version-detail__block-header">
          <FileText size={16} strokeWidth={1.9} aria-hidden="true" />
          <h3 id="version-artifacts-title" className="version-detail__block-title">
            该版本产物（{detail.artifacts.length} 个）
          </h3>
        </header>
        {detail.artifacts.length === 0 ? (
          <p className="version-detail__empty">该版本没有登记产物。</p>
        ) : (
          <ul className="version-detail__artifact-list">
            {detail.artifacts.map((artifact) => (
              <li className="version-detail__artifact" key={artifact.artifactId}>
                <span
                  className="version-detail__artifact-name"
                  title={artifact.fileName}
                >{`${ARTIFACT_TYPE_LABELS[artifact.artifactType] ?? artifact.artifactType} · ${artifact.fileName}`}</span>
                <span className="version-detail__artifact-meta">
                  产物 v{artifact.version} · {new Date(artifact.createdAt).toLocaleString('zh-CN')}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </Wrapper>
  )
}
