// Undo and redo chosen from the macOS Edit menu, including Command+Z, which the
// menu bar claims before the webview sees the key (src-tauri/src/page/shortcuts.rs).

export const HISTORY_COMMAND_EVENT = 'forage-history-command'

export type HistoryCommand = 'undo' | 'redo'

export function historyCommandFrom(event: Event): HistoryCommand | null {
  const command = (event as CustomEvent<{ command?: unknown } | null>).detail?.command
  return command === 'undo' || command === 'redo' ? command : null
}

/**
 * Run the command where the user is typing. A form field keeps the browser's own
 * history; everything else in the outline view uses the outline's.
 */
export function routeHistoryCommand(command: HistoryCommand, outline: (command: HistoryCommand) => void): void {
  if (document.documentElement.dataset.paneComposing === 'true') return
  if (document.activeElement?.closest('input, textarea, select, [contenteditable="true"]:not(.ProseMirror)')) {
    document.execCommand(command)
    return
  }
  if (document.querySelector('[aria-modal="true"]')) return
  outline(command)
}
