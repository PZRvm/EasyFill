import { useEffect, useState, type FormEvent } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { ArrowLeft, HardDrive, Trash2 } from 'lucide-react'
import styled from 'styled-components'
import type { LibraryEntry } from '@shared/contracts/library'
import type { EasyFillError } from '@shared/errors'
import { useSession } from '../../app/providers/session-context'
import { Button } from '../../components/Button/Button'
import { Dialog } from '../../components/Dialog/Dialog'
import { ErrorPanel } from '../../components/ErrorPanel/ErrorPanel'
import { LoadingState } from '../../components/LoadingState/LoadingState'
import { easyfillApi } from '../../services/easyfill-api'
import { LibraryMetadataForm } from './components/LibraryMetadataForm'
import { ReadOnlyFileInfo } from './components/ReadOnlyFileInfo'

const Wrapper = styled.div`
  max-width: 980px;
  display: grid;
  gap: ${({ theme }) => theme.spacing.lg};
  margin: 0 auto;

  .library-entry-view__header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.xl};
  }

  .library-entry-view__title,
  .library-entry-view__description {
    margin: 0;
  }

  .library-entry-view__title {
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .library-entry-view__description {
    max-width: 70ch;
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .library-entry-view__grid {
    display: grid;
    /* 元数据表单为主栏，文件信息为不窄于 280px 的副栏，与设置页双卡布局同族。 */
    grid-template-columns: minmax(0, 1.4fr) minmax(280px, 0.75fr);
    gap: ${({ theme }) => theme.spacing.lg};
    align-items: stretch;
  }

  .library-entry-view__not-found {
    display: grid;
    justify-items: start;
    gap: ${({ theme }) => theme.spacing.md};
  }

  .library-entry-view__not-found-title {
    margin: 0;
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeXl};
  }

  .library-entry-view__not-found-copy {
    margin: 0;
    max-width: 70ch;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .library-entry-view__boundary {
    display: grid;
    grid-template-columns: 38px 1fr;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.default};
  }

  .library-entry-view__boundary-mark {
    width: 38px;
    height: 38px;
    display: grid;
    place-items: center;
    color: ${({ theme }) => theme.colors.text.link};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .library-entry-view__boundary-title {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .library-entry-view__boundary-copy {
    margin: ${({ theme }) => theme.spacing.xs} 0 0;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .library-entry-view__dialog-body {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }

  @media (max-width: 980px) {
    .library-entry-view__grid {
      grid-template-columns: 1fr;
    }
  }
`

// 资料条目编辑页：仅编辑元数据（名称/描述/标签），文件信息为系统只读记录；
// 旧 /library/:fileId 访问在此按"条目不存在"处理，不再重定向。
export function LibraryEntryView(): React.JSX.Element {
  const { entryId } = useParams()
  const navigate = useNavigate()
  const { handleApiError } = useSession()
  const [entry, setEntry] = useState<LibraryEntry | null>(null)
  const [loading, setLoading] = useState(true)
  const [notFound, setNotFound] = useState(false)
  const [error, setError] = useState<EasyFillError | null>(null)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [tags, setTags] = useState<string[]>([])
  const [nameError, setNameError] = useState('')
  const [saving, setSaving] = useState(false)
  const [savedMessage, setSavedMessage] = useState('')
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    let active = true
    if (!entryId) return

    // 首次进入只读取条目快照；LIBRARY_ENTRY_NOT_FOUND 单独标记为不存在态，
    // 其余错误进入通用错误面板（资料库读取无重试语义，Mock 阶段错误均不可重试）。
    void easyfillApi.library
      .get(entryId)
      .then((nextEntry) => {
        if (!active) return
        setEntry(nextEntry)
        setName(nextEntry.name)
        setDescription(nextEntry.description ?? '')
        setTags(nextEntry.tags)
      })
      .catch((caughtError: unknown) => {
        if (!active) return
        const normalizedError = handleApiError(caughtError)
        if (normalizedError.code === 'LIBRARY_ENTRY_NOT_FOUND') setNotFound(true)
        setError(normalizedError)
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [entryId, handleApiError])

  // 保存前只做名称必填校验：标签在 TagEditor 内已经按共享 Schema 逐个把关，
  // 描述可为空（契约允许缺省），长度上限由输入控件 maxLength 双保险。
  async function saveEntry(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (!entryId || !entry) return

    if (!name.trim()) {
      setNameError('名称不能为空')
      return
    }
    setNameError('')

    setSaving(true)
    setError(null)
    setSavedMessage('')
    try {
      const updatedEntry = await easyfillApi.library.update({
        entryId,
        name: name.trim(),
        description,
        tags
      })
      // 以服务返回为准回填表单与只读区，页面展示更新后的权威数据。
      setEntry(updatedEntry)
      setName(updatedEntry.name)
      setDescription(updatedEntry.description ?? '')
      setTags(updatedEntry.tags)
      setSavedMessage('修改已保存')
    } catch (caughtError) {
      setError(handleApiError(caughtError))
    } finally {
      setSaving(false)
    }
  }

  async function deleteEntry(): Promise<void> {
    if (!entryId) return

    setDeleting(true)
    setError(null)
    try {
      await easyfillApi.library.remove(entryId)
      // 删除成功后返回列表页；失败时停留本页并给出错误面板。
      navigate('/library')
    } catch (caughtError) {
      setError(handleApiError(caughtError))
      setDeleteDialogOpen(false)
    } finally {
      setDeleting(false)
    }
  }

  if (!entryId) {
    return (
      <Wrapper>
        <ErrorPanel
          error={{
            code: 'LIBRARY_ID_MISSING',
            message: '页面地址缺少资料条目 ID',
            retryable: false
          }}
        />
      </Wrapper>
    )
  }

  if (loading) return <LoadingState label="正在读取资料条目" />

  // 条目不存在（含旧 fileId 访问）：给出确定性说明与返回入口，不抛出异常。
  if (notFound) {
    return (
      <Wrapper>
        <section className="library-entry-view__not-found">
          <h1 className="library-entry-view__not-found-title">条目不存在</h1>
          <p className="library-entry-view__not-found-copy">
            该资料条目可能已被删除，或链接使用的是旧版文件编号，资料库中已无此条目的任何记录。
          </p>
          {error ? <ErrorPanel error={error} /> : null}
          <Button variant="outlined" onClick={() => navigate('/library')}>
            返回资料库列表
          </Button>
        </section>
      </Wrapper>
    )
  }

  if (!entry) {
    return (
      <Wrapper>
        {error ? <ErrorPanel error={error} /> : null}
        <Button variant="outlined" onClick={() => navigate('/library')}>
          返回资料库列表
        </Button>
      </Wrapper>
    )
  }

  return (
    <Wrapper>
      <header className="library-entry-view__header">
        <div>
          <h1 className="library-entry-view__title">编辑资料条目</h1>
          <p className="library-entry-view__description">
            修改条目的名称、描述与标签；文件本身的信息由系统记录，不能在此页替换或修改。
          </p>
        </div>
        <Button
          variant="outlined"
          leadingIcon={<ArrowLeft size={16} strokeWidth={2} aria-hidden="true" />}
          onClick={() => navigate('/library')}
        >
          返回资料库
        </Button>
      </header>

      {error ? <ErrorPanel error={error} /> : null}

      <div className="library-entry-view__grid">
        <LibraryMetadataForm
          name={name}
          description={description}
          tags={tags}
          nameError={nameError}
          saving={saving}
          savedMessage={savedMessage}
          onNameChange={(value) => {
            setName(value)
            if (nameError) setNameError('')
          }}
          onDescriptionChange={setDescription}
          onTagsChange={setTags}
          onSubmit={(event) => void saveEntry(event)}
        />
        <ReadOnlyFileInfo entry={entry} onDeleteRequest={() => setDeleteDialogOpen(true)} />
      </div>

      <aside className="library-entry-view__boundary">
        <span className="library-entry-view__boundary-mark" aria-hidden="true">
          <HardDrive size={19} strokeWidth={2} />
        </span>
        <div>
          <p className="library-entry-view__boundary-title">资料库的数据边界</p>
          <p className="library-entry-view__boundary-copy">
            资料库在本地保存文件副本与备注；仅当你创建任务时主动选择，副本才会作为该任务的来源材料。
          </p>
        </div>
      </aside>

      <Dialog
        open={deleteDialogOpen}
        title="删除资料条目"
        description="删除前请确认，此操作不可撤销。"
        onClose={() => {
          if (!deleting) setDeleteDialogOpen(false)
        }}
        footer={
          <>
            <Button
              variant="secondary"
              disabled={deleting}
              onClick={() => setDeleteDialogOpen(false)}
            >
              取消
            </Button>
            <Button
              variant="danger"
              isLoading={deleting}
              loadingLabel="正在删除"
              leadingIcon={<Trash2 size={16} strokeWidth={2} aria-hidden="true" />}
              onClick={() => void deleteEntry()}
            >
              确认删除
            </Button>
          </>
        }
      >
        <p className="library-entry-view__dialog-body">
          {`确定要删除“${entry.name}”吗？删除后该条目的本地副本记录与备注将一并移除，且不会影响任何填表任务。`}
        </p>
      </Dialog>
    </Wrapper>
  )
}
