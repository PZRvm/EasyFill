import { Trash2 } from 'lucide-react'
import styled from 'styled-components'
import type { LibraryEntry } from '@shared/contracts/library'
import { Button } from '../../../components/Button/Button'
import { Dialog } from '../../../components/Dialog/Dialog'

interface DeleteEntryDialogProps {
  entry: LibraryEntry | null
  deleting: boolean
  onCancel: () => void
  onConfirm: () => void
}

const Wrapper = styled.div`
  .delete-entry-dialog__warning {
    margin: 0;
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
    line-height: ${({ theme }) => theme.typography.lineHeightDefault};
  }
`

// 删除确认对话框：文案按 PRD §13 固定口径，明确“清理本地副本且不影响任务文件”。
export function DeleteEntryDialog({
  entry,
  deleting,
  onCancel,
  onConfirm
}: DeleteEntryDialogProps): React.JSX.Element {
  return (
    <Wrapper>
      <Dialog
        open={entry !== null}
        title="删除资料"
        description={entry ? `将删除「${entry.name}」（${entry.fileName}）` : undefined}
        onClose={onCancel}
        footer={
          <>
            <Button variant="secondary" disabled={deleting} onClick={onCancel}>
              取消
            </Button>
            <Button
              variant="danger"
              isLoading={deleting}
              loadingLabel="正在删除"
              leadingIcon={<Trash2 size={15} strokeWidth={2} aria-hidden="true" />}
              onClick={onConfirm}
            >
              确认删除
            </Button>
          </>
        }
      >
        <p className="delete-entry-dialog__warning">
          删除后本地副本将一并清理，且不影响任何任务文件。
        </p>
      </Dialog>
    </Wrapper>
  )
}
