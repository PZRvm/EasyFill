import { useState, type FormEvent } from 'react'
import { ArrowLeft, CloudOff, FileUp } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import styled from 'styled-components'
import type { EasyFillError } from '@shared/errors'
import { useSession } from '../../app/providers/session-context'
import { useAppShellContext } from '../../app/app-shell-context'
import { Button } from '../../components/Button/Button'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { TextField } from '../../components/TextField/TextField'
import { easyfillApi } from '../../services/easyfill-api'
import { ProcessingNotices } from './components/ProcessingNotices'
import { TemplateFilePicker } from './components/TemplateFilePicker'

interface FormErrors {
  name?: string
  file?: string
}

const Wrapper = styled.div`
  max-width: 920px;
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};
  margin: 0 auto;

  .task-create__back {
    width: fit-content;
    display: inline-flex;
    align-items: center;
    gap: ${({ theme }) => theme.spacing.sm};
    padding: 0;
    color: ${({ theme }) => theme.colors.text.link};
    border: 0;
    background: ${({ theme }) => theme.colors.transparent};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-create__back:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .task-create__header,
  .task-create__title,
  .task-create__description,
  .task-create__section-title,
  .task-create__section-note {
    margin: 0;
  }

  .task-create__header {
    padding-bottom: ${({ theme }) => theme.spacing.md};
  }

  .task-create__title {
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .task-create__description {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .task-create__form {
    display: grid;
    gap: ${({ theme }) => theme.spacing.lg};
  }

  .task-create__card {
    display: grid;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.xl};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .task-create__section-title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .task-create__section-note {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .task-create__actions {
    display: flex;
    justify-content: flex-end;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .task-create__offline-notice {
    display: grid;
    grid-template-columns: 36px 1fr;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    color: ${({ theme }) => theme.colors.text.danger};
    border: 1px solid ${({ theme }) => theme.colors.border.danger};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.danger};
  }

  .task-create__offline-notice p {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }
`

// 新建页负责校验任务元数据并提交，文件控件只向此处回传受限的 File 元数据。
export function TaskCreateView(): React.JSX.Element {
  const navigate = useNavigate()
  const { handleApiError } = useSession()
  const { aiTaskAvailable, provider } = useAppShellContext()
  const [name, setName] = useState('')
  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [errors, setErrors] = useState<FormErrors>({})
  const [apiError, setApiError] = useState<EasyFillError | null>(null)
  const [submitting, setSubmitting] = useState(false)

  function handleFileSelection(files: FileList | null): void {
    if (!files || files.length === 0) {
      setSelectedFile(null)
      setErrors((current) => ({ ...current, file: '请选择一个 .xlsx 模板文件' }))
      return
    }
    if (files.length !== 1) {
      setSelectedFile(null)
      setErrors((current) => ({ ...current, file: '每个任务只能选择一个 Excel 模板' }))
      return
    }

    const file = files[0]
    if (!file.name.toLocaleLowerCase().endsWith('.xlsx')) {
      setSelectedFile(null)
      setErrors((current) => ({ ...current, file: '文件格式不正确，仅支持 .xlsx' }))
      return
    }
    if (file.size === 0) {
      setSelectedFile(null)
      setErrors((current) => ({ ...current, file: '模板文件为空，请重新选择' }))
      return
    }

    setSelectedFile(file)
    setErrors((current) => ({ ...current, file: undefined }))
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (!aiTaskAvailable) {
      setApiError({
        code: 'PROVIDER_UNAVAILABLE',
        message: 'AI 服务当前不可用，资料库仍可浏览，请稍后再创建任务',
        retryable: true
      })
      return
    }
    const nextErrors: FormErrors = {}
    if (!name.trim()) nextErrors.name = '请输入任务名称'
    if (!selectedFile) nextErrors.file = '请选择一个有效的 .xlsx 模板文件'
    setErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0 || !selectedFile) return

    setSubmitting(true)
    setApiError(null)
    try {
      const task = await easyfillApi.tasks.create({
        name: name.trim(),
        fileName: selectedFile.name,
        sizeBytes: selectedFile.size
      })
      navigate(`/tasks/${encodeURIComponent(task.taskId)}/progress`)
    } catch (caughtError) {
      setApiError(handleApiError(caughtError))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Wrapper>
      <button className="task-create__back" type="button" onClick={() => navigate('/tasks')}>
        <ArrowLeft size={16} strokeWidth={2} aria-hidden="true" />
        返回任务列表
      </button>

      <header className="task-create__header">
        <h1 className="task-create__title">新建填表任务</h1>
        <p className="task-create__description">
          选择一个 Excel 模板，系统将匹配本地资料并标记待确认字段。
        </p>
      </header>

      {apiError ? <ErrorPanel error={apiError} /> : null}

      {!aiTaskAvailable ? (
        <aside className="task-create__offline-notice" role="status">
          <CloudOff size={22} strokeWidth={1.9} aria-hidden="true" />
          <div>
            <strong>AI 填表任务暂不可创建</strong>
            <p>
              {provider
                ? `${provider.displayName} 当前状态受限；你仍可以返回资料库管理本地资料。`
                : '正在检查 AI 服务状态，连接恢复后即可开始分析。'}
            </p>
          </div>
        </aside>
      ) : null}

      <form className="task-create__form" onSubmit={(event) => void handleSubmit(event)}>
        <section className="task-create__card" aria-labelledby="task-basic-title">
          <div>
            <h2 id="task-basic-title" className="task-create__section-title">
              任务信息
            </h2>
            <p className="task-create__section-note">名称用于在任务列表中快速识别本次填写。</p>
          </div>
          <TextField
            label="任务名称"
            placeholder="例如：2026 年奖学金申请"
            value={name}
            error={errors.name}
            required
            maxLength={80}
            onChange={(event) => {
              setName(event.target.value)
              if (event.target.value.trim()) {
                setErrors((current) => ({ ...current, name: undefined }))
              }
            }}
          />
        </section>

        <TemplateFilePicker
          selectedFile={selectedFile}
          error={errors.file}
          onFilesSelected={handleFileSelection}
        />
        <ProcessingNotices />

        <div className="task-create__actions">
          <Button variant="outlined" onClick={() => navigate('/tasks')}>
            取消
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={!aiTaskAvailable}
            isLoading={submitting}
            loadingLabel="正在创建"
            leadingIcon={<FileUp size={17} strokeWidth={2} aria-hidden="true" />}
          >
            开始分析
          </Button>
        </div>
      </form>
    </Wrapper>
  )
}
