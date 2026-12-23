import {
  openPath as pluginOpenPath,
  openUrl as pluginOpenUrl,
  revealItemInDir as pluginRevealItemInDir,
} from '@tauri-apps/plugin-opener'

/** Opens a URL in the system browser. */
export function openUrl(url: string): Promise<void> {
  return pluginOpenUrl(url)
}

/** Opens a file or folder with the system's default application. */
export function openPath(path: string): Promise<void> {
  return pluginOpenPath(path)
}

/** Shows a file or folder in the system file manager. */
export function revealItemInDir(path: string): Promise<void> {
  return pluginRevealItemInDir(path)
}
