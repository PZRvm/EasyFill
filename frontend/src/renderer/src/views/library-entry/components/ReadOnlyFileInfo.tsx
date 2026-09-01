import { FileText, Trash2 } from 'lucide-react'
import styled from 'styled-components'
import type { LibraryEntry } from '@shared/contracts/library'
import { formatBytes } from '../../../features/format'
import { Button } from '../../../components/Button/Button'

export interface ReadOnlyFileInfoProps {
  entry: LibraryEntry
  onDeleteRequest: () => void
}

// 文件记录时间戳带年份展示（资料条目生命周期以年计，与任务卡片的“月/日 时:分”不同）。
const entryTimestampFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
})

const Wrapper = styled.div`
  height: 100%;

  .read-only-file-info__card {
    height: 100%;
    display: flex;
    flex-direction: column;
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .read-only-file-info__header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .read-only-file-info__title,
  .read-only-file-info__note {
    margin: 0;
  }

  .read-only-file-info__title {
    font-size: ${({ theme }) => theme.typography.sizeMd};
  }

  .read-only-file-info__note {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .read-only-file-info__header-mark {
    color: ${({ theme }) => theme.colors.text.secondary};
  }

  .read-only-file-info__list {
    flex: 1;
    margin: 0;
    padding: 0 ${({ theme }) => theme.spacing.lg};
    list-style: none;
  }

  .read-only-file-info__row {
    display: grid;
    gap: ${({ theme }) => theme.spacing.xs};
    padding: ${({ theme }) => theme.spacing.md} 0;
  }

  .read-only-file-info__row + .read-only-file-info__row {
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .read-only-file-info__term {
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .read-only-file-info__value {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
    overflow-wrap: anywhere;
  }

  /* 大小与时间属于计量值，等宽数字避免刷新时跳动。 */
  .read-only-file-info__value--metric {
    font-variant-numeric: tabular-nums;
  }

  /* 内容校验值是原始 Hash 字面值，用等宽字体呈现数据身份。 */
  .read-only-file-info__value--hash {
    font-family: monospace;
    font-weight: ${({ theme }) => theme.typography.weightRegular};
  }

  .read-only-file-info__footer {
    display: grid;
    /* 说明与破坏性操作之间留出可呼吸的间距，避免按钮贴住上文。 */
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .read-only-file-info__footer-note {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .read-only-file-info__footer .button__control {
    justify-content: center;
  }
`

// 只读文件信息区：文件名、类型、大小、内容校验值与时间均为系统记录，
// 页面不提供任何输入控件，也不携带本地存储路径（契约无该字段）。
export function ReadOnlyFileInfo({
  entry,
  onDeleteRequest
}: ReadOnlyFileInfoProps): React.JSX.Element {
  return (
    <Wrapper>
      <section className="read-only-file-info__card" aria-labelledby="read-only-file-title">
        <header className="read-only-file-info__header">
          <div>
            <h2 id="read-only-file-title" className="read-only-file-info__title">
              文件信息
            </h2>
            <p className="read-only-file-info__note">系统记录，不可修改。</p>
          </div>
          <span className="read-only-file-info__header-mark" aria-hidden="true">
            <FileText size={20} strokeWidth={1.9} />
          </span>
        </header>
        <dl className="read-only-file-info__list">
          <div className="read-only-file-info__row">
            <dt className="read-only-file-info__term">文件名</dt>
            <dd className="read-only-file-info__value">{entry.fileName}</dd>
          </div>
          <div className="read-only-file-info__row">
            <dt className="read-only-file-info__term">文件类型</dt>
            <dd className="read-only-file-info__value">
              {entry.extension} · {entry.mimeType}
            </dd>
          </div>
          <div className="read-only-file-info__row">
            <dt className="read-only-file-info__term">文件大小</dt>
            <dd className="read-only-file-info__value read-only-file-info__value--metric">
              {formatBytes(entry.sizeBytes)}
            </dd>
          </div>
          <div className="read-only-file-info__row">
            <dt className="read-only-file-info__term">内容校验值</dt>
            <dd className="read-only-file-info__value read-only-file-info__value--hash">
              {entry.contentHash}
            </dd>
          </div>
          <div className="read-only-file-info__row">
            <dt className="read-only-file-info__term">上传时间</dt>
            <dd className="read-only-file-info__value read-only-file-info__value--metric">
              {entryTimestampFormatter.format(new Date(entry.createdAt))}
            </dd>
          </div>
          <div className="read-only-file-info__row">
            <dt className="read-only-file-info__term">最近更新</dt>
            <dd className="read-only-file-info__value read-only-file-info__value--metric">
              {entryTimestampFormatter.format(new Date(entry.updatedAt))}
            </dd>
          </div>
        </dl>
        <footer className="read-only-file-info__footer">
          <p className="read-only-file-info__footer-note">
            删除条目会同时移除本地副本记录与备注，操作不可撤销。
          </p>
          <Button
            type="button"
            variant="danger"
            leadingIcon={<Trash2 size={16} strokeWidth={2} aria-hidden="true" />}
            onClick={onDeleteRequest}
          >
            删除此条目
          </Button>
        </footer>
      </section>
    </Wrapper>
  )
}
