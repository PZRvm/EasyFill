import { useEffect, useId, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'
import styled from 'styled-components'

export interface DialogProps {
  open: boolean
  title: string
  description?: string
  children: ReactNode
  footer?: ReactNode
  onClose: () => void
}

const Wrapper = styled.div`
  .dialog__surface {
    width: min(520px, calc(100vw - 64px));
    max-height: calc(100vh - 64px);
    padding: 0;
    color: ${({ theme }) => theme.colors.text.primary};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.lg};
    background: ${({ theme }) => theme.colors.surface.raised};
    box-shadow: ${({ theme }) => theme.shadows.raised};
  }

  .dialog__surface::backdrop {
    background: ${({ theme }) => theme.colors.surface.overlay};
  }

  .dialog__header,
  .dialog__body,
  .dialog__footer {
    padding: ${({ theme }) => theme.spacing.xl};
  }

  .dialog__header {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: ${({ theme }) => theme.spacing.lg};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .dialog__title,
  .dialog__description {
    margin: 0;
  }

  .dialog__title {
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeLg};
  }

  .dialog__description {
    margin-top: ${({ theme }) => theme.spacing.xs};
    color: ${({ theme }) => theme.colors.text.secondary};
    font-size: ${({ theme }) => theme.typography.sizeSm};
  }

  .dialog__close {
    width: 32px;
    height: 32px;
    color: ${({ theme }) => theme.colors.text.secondary};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .dialog__close:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .dialog__body {
    overflow: auto;
  }

  .dialog__footer {
    display: flex;
    justify-content: flex-end;
    gap: ${({ theme }) => theme.spacing.sm};
    border-top: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }
`

// Dialog 使用原生 showModal 获得焦点约束和 Escape 行为，并由 React 控制打开状态。
export function Dialog({
  open,
  title,
  description,
  children,
  footer,
  onClose
}: DialogProps): React.JSX.Element {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const descriptionId = useId()

  // 同步 React 状态与原生 dialog 状态，组件卸载或关闭时不会遗留顶层遮罩。
  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (open && !dialog.open) dialog.showModal()
    if (!open && dialog.open) dialog.close()
  }, [open])

  function handleCancel(event: React.SyntheticEvent<HTMLDialogElement>): void {
    event.preventDefault()
    onClose()
  }

  return (
    <Wrapper>
      <dialog
        ref={dialogRef}
        className="dialog__surface"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        onCancel={handleCancel}
        onClose={onClose}
      >
        <header className="dialog__header">
          <div>
            <h2 id={titleId} className="dialog__title">
              {title}
            </h2>
            {description ? (
              <p id={descriptionId} className="dialog__description">
                {description}
              </p>
            ) : null}
          </div>
          <button className="dialog__close" type="button" onClick={onClose} aria-label="关闭对话框">
            <X size={18} strokeWidth={2} aria-hidden="true" />
          </button>
        </header>
        <div className="dialog__body">{children}</div>
        {footer ? <footer className="dialog__footer">{footer}</footer> : null}
      </dialog>
    </Wrapper>
  )
}
