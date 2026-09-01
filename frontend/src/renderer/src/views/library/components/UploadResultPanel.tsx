import { CircleCheck, CopyX, X } from 'lucide-react'
import styled from 'styled-components'
import type { LibraryConflict } from '@shared/contracts/library'

interface UploadResultPanelProps {
  result: LibraryConflict
  onDismiss: () => void
}

function joinNames(names: readonly string[]): string {
  return names.join('、')
}

const Wrapper = styled.div`
  /* 上传反馈面板：纸面白卡承载新增与重复两行状态，状态行用“图标 + 中文 + 颜色”三通道。 */
  .upload-result__panel {
    display: flex;
    align-items: flex-start;
    gap: ${({ theme }) => theme.spacing.md};
    padding: ${({ theme }) => theme.spacing.lg};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.md};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .upload-result__body {
    min-width: 0;
    flex: 1;
    display: grid;
    gap: ${({ theme }) => theme.spacing.sm};
  }

  .upload-result__row {
    display: flex;
    align-items: flex-start;
    gap: ${({ theme }) => theme.spacing.sm};
    margin: 0;
    padding: ${({ theme }) => theme.spacing.sm} ${({ theme }) => theme.spacing.md};
    border-radius: ${({ theme }) => theme.radii.sm};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .upload-result__row svg {
    flex: 0 0 auto;
    margin-top: 1px;
  }

  .upload-result__row--added {
    color: ${({ theme }) => theme.colors.fileStatus.parsed};
    background: ${({ theme }) => theme.colors.fileStatus.parsedSurface};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .upload-result__row--duplicates {
    color: ${({ theme }) => theme.colors.text.warning};
    background: ${({ theme }) => theme.colors.statusSurface.inferred};
    font-weight: ${({ theme }) => theme.typography.weightMedium};
  }

  .upload-result__note {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeXs};
  }

  .upload-result__dismiss {
    width: 28px;
    height: 28px;
    display: inline-grid;
    place-items: center;
    flex: 0 0 auto;
    color: ${({ theme }) => theme.colors.text.secondary};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .upload-result__dismiss:hover {
    color: ${({ theme }) => theme.colors.text.primary};
    border-color: ${({ theme }) => theme.colors.border.default};
  }

  .upload-result__dismiss:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }
`

// 上传反馈如实区分 added 与 duplicates：重复内容不静默去重，Mock 演示边界同步标注。
export function UploadResultPanel({
  result,
  onDismiss
}: UploadResultPanelProps): React.JSX.Element {
  const addedNames = joinNames(result.added.map((entry) => entry.name))
  const duplicateNames = joinNames(result.duplicates.map((entry) => entry.name))

  return (
    <Wrapper>
      <section className="upload-result__panel" aria-label="上传反馈" role="status">
        <div className="upload-result__body">
          {result.added.length > 0 ? (
            <p className="upload-result__row upload-result__row--added">
              <CircleCheck size={16} strokeWidth={2.1} aria-hidden="true" />
              演示上传完成：新增 {result.added.length} 份资料（{addedNames}）
            </p>
          ) : null}
          {result.duplicates.length > 0 ? (
            <p className="upload-result__row upload-result__row--duplicates">
              <CopyX size={16} strokeWidth={2.1} aria-hidden="true" />
              {result.duplicates.length} 份内容重复，已跳过：{duplicateNames}
              （本地已有相同内容，未重复保存）
            </p>
          ) : null}
          <p className="upload-result__note">Mock 演示：未读取真实文件，仅登记演示元数据。</p>
        </div>
        <button
          className="upload-result__dismiss"
          type="button"
          aria-label="关闭上传反馈"
          onClick={onDismiss}
        >
          <X size={14} strokeWidth={2} aria-hidden="true" />
        </button>
      </section>
    </Wrapper>
  )
}
