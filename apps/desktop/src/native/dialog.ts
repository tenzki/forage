import { open } from '@tauri-apps/plugin-dialog'

/** Asks for one folder. Resolves to null when the dialog is dismissed. */
export function chooseDirectory(title: string): Promise<string | null> {
  return open({ directory: true, multiple: false, title })
}
