import { useEffect, useId, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'
import styled from 'styled-components'

export interface DrawerProps {
  open: boolean
  title: string
  children: ReactNode
  onClose: () => void
}

const Wrapper = styled.div`
  .drawer__surface {
    width: min(420px, calc(100vw - 48px));
    max-width: none;
    height: 100vh;
    max-height: none;
    margin: 0 0 0 auto;
    padding: 0;
    color: ${({ theme }) => theme.colors.text.primary};
    border: 0;
    border-left: 1px solid ${({ theme }) => theme.colors.border.subtle};
    background: ${({ theme }) => theme.colors.surface.raised};
    box-shadow: ${({ theme }) => theme.shadows.raised};
  }

  .drawer__surface::backdrop {
    background: ${({ theme }) => theme.colors.surface.overlay};
  }

  .drawer__header {
    min-height: 72px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${({ theme }) => theme.spacing.lg};
    padding: 0 ${({ theme }) => theme.spacing.xl};
    border-bottom: 1px solid ${({ theme }) => theme.colors.border.subtle};
  }

  .drawer__title {
    margin: 0;
    font-family: ${({ theme }) => theme.typography.fontFamilyDisplay};
    font-size: ${({ theme }) => theme.typography.sizeLg};
  }

  .drawer__close {
    width: 32px;
    height: 32px;
    color: ${({ theme }) => theme.colors.text.secondary};
    border: 1px solid ${({ theme }) => theme.colors.border.subtle};
    border-radius: ${({ theme }) => theme.radii.sm};
    background: ${({ theme }) => theme.colors.surface.raised};
  }

  .drawer__close:focus-visible {
    outline: none;
    box-shadow: ${({ theme }) => theme.shadows.focus};
  }

  .drawer__body {
    height: calc(100vh - 72px);
    overflow: auto;
    padding: ${({ theme }) => theme.spacing.xl};
  }
`

// Drawer 复用原生 dialog 的焦点管理，但使用右侧固定面板布局展示来源等上下文信息。
export function Drawer({ open, title, children, onClose }: DrawerProps): React.JSX.Element {
  const drawerRef = useRef<HTMLDialogElement>(null)
  const titleId = useId()

  // 原生 dialog 只在状态发生变化时打开或关闭，避免渲染过程中操作 DOM。
  useEffect(() => {
    const drawer = drawerRef.current
    if (!drawer) return
    if (open && !drawer.open) drawer.showModal()
    if (!open && drawer.open) drawer.close()
  }, [open])

  function handleCancel(event: React.SyntheticEvent<HTMLDialogElement>): void {
    event.preventDefault()
    onClose()
  }

  return (
    <Wrapper>
      <dialog
        ref={drawerRef}
        className="drawer__surface"
        aria-labelledby={titleId}
        onCancel={handleCancel}
        onClose={onClose}
      >
        <header className="drawer__header">
          <h2 id={titleId} className="drawer__title">
            {title}
          </h2>
          <button className="drawer__close" type="button" onClick={onClose} aria-label="关闭抽屉">
            <X size={18} strokeWidth={2} aria-hidden="true" />
          </button>
        </header>
        <div className="drawer__body">{children}</div>
      </dialog>
    </Wrapper>
  )
}
