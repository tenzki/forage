import { fetch as tauriFetch } from '@tauri-apps/plugin-http'

/** `fetch` performed by the native layer, outside the webview's origin restrictions. */
export { tauriFetch as nativeFetch }

const REQUEST_TIMEOUT_MS = 20_000

export async function fetchWithTimeout(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  const controller = new AbortController()
  const abort = () => controller.abort(signal?.reason)
  signal?.addEventListener('abort', abort, { once: true })
  const timer = window.setTimeout(() => controller.abort('Tool request timed out.'), REQUEST_TIMEOUT_MS)
  try {
    return await tauriFetch(url, { ...init, signal: controller.signal })
  } finally {
    window.clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}
