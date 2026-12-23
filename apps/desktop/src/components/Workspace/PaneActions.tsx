import { useEffect, useRef, useState } from 'react'
import { Check, Ellipsis, X } from 'lucide-react'
import { IconButton } from '../ui/IconButton'
import type { WorkspaceController } from '../../workspace/WorkspaceController'
import { commandAvailable, commandBinding, dispatchPaneCommand, paneCommands } from '../../workspace/commands'

export interface PaneMenuAction {
  label: string
  onSelect: () => void
  disabled?: boolean
  checked?: boolean
}

export function PaneActions({ workspace, id, overflow = [] }: {
  workspace: WorkspaceController
  id: string
  overflow?: PaneMenuAction[]
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    root.current?.querySelector<HTMLButtonElement>('[role="menu"] button:not(:disabled)')?.focus()
    const close = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', close)
    return () => document.removeEventListener('pointerdown', close)
  }, [open])
  return <div className="pane-actions" ref={root} data-preserve-pane-focus>
    <IconButton label="Pane actions" title="Pane actions" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}><Ellipsis size={16} /></IconButton>
    {open && <div className="pane-menu" data-pane-menu="open" role="menu" aria-label="Pane actions" onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); root.current?.querySelector('button')?.focus() }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
        const index = items.indexOf(document.activeElement as HTMLButtonElement)
        items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
      }
    }}>
      {overflow.map(action => (
        <button
          key={action.label}
          role={action.checked === undefined ? 'menuitem' : 'menuitemradio'}
          aria-checked={action.checked}
          disabled={action.disabled}
          onClick={() => {
            setOpen(false)
            root.current?.querySelector('button')?.focus()
            action.onSelect()
          }}
        >
          {action.label}
          {action.checked && <Check size={14} aria-hidden="true" />}
        </button>
      ))}
      {overflow.length > 0 && <hr />}
      {paneCommands.map(command => <button role="menuitem" key={command.id} disabled={!commandAvailable(workspace, id, command.id)}
        onClick={() => { setOpen(false); dispatchPaneCommand(workspace, id, command.id) }}>{command.label}<small>{commandBinding(command.id)}</small></button>)}
    </div>}
    {commandAvailable(workspace, id, 'close') && <IconButton label="Close pane" title={`Close pane (${commandBinding('close')})`}
      onMouseDown={event => event.preventDefault()} onClick={() => dispatchPaneCommand(workspace, id, 'close')}><X size={16} /></IconButton>}
  </div>
}
