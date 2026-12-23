/** Text of an unknown thrown value. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** True for a cancellation, whether raised by an `AbortSignal` or thrown by hand. */
export function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError'
}

export interface BackgroundError {
  /** Short, stable name of the work that failed, such as `agent-run-recovery`. */
  source: string
  message: string
  timestamp: number
}

const MAX_RECORDED = 50
const recorded: BackgroundError[] = []
const listeners = new Set<(error: BackgroundError) => void>()

/**
 * Records a failure of work nobody is awaiting (startup recovery, background refresh).
 * Such failures must not interrupt the user, but they must not vanish either:
 * they are kept for diagnostics and written to the console. Cancellations are ignored.
 */
export function reportBackgroundError(source: string, error: unknown): void {
  if (isAbortError(error)) return
  const entry: BackgroundError = { source, message: errorMessage(error), timestamp: Date.now() }
  recorded.push(entry)
  if (recorded.length > MAX_RECORDED) recorded.shift()
  console.warn(`[${source}] ${entry.message}`)
  for (const listener of listeners) listener(entry)
}

/** For `promise.catch(backgroundErrorHandler('source'))`. */
export function backgroundErrorHandler(source: string): (error: unknown) => void {
  return (error) => reportBackgroundError(source, error)
}

export function recentBackgroundErrors(): readonly BackgroundError[] {
  return [...recorded]
}

export function subscribeBackgroundErrors(listener: (error: BackgroundError) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function clearBackgroundErrors(): void {
  recorded.length = 0
}
