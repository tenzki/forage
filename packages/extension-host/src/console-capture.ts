import { AsyncLocalStorage } from 'node:async_hooks'

const MAX_CONSOLE_CHARS = 2_000
const METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const
type Sink = (line: string) => void
interface Capture { sink: Sink }

const current = new AsyncLocalStorage<Capture>()
const active: Capture[] = []
let original: Pick<Console, typeof METHODS[number]> | undefined

/**
 * Send console output produced by `operation` to `stderr` (the process's standard error by default)
 * so extension code can never write to the protocol stream on standard output.
 *
 * Captures may overlap. The console is patched once, when the first capture starts, and restored
 * to the methods saved then when the last one ends, whatever order they finish in. Each line goes
 * to the capture whose operation produced it; output from a context no capture owns goes to the
 * most recently started one.
 */
export async function withRedirectedConsole<T>(stderr: Sink | undefined, operation: () => T | Promise<T>): Promise<T> {
  const capture: Capture = { sink: stderr ?? ((line) => { process.stderr.write(`${line}\n`) }) }
  if (!active.length) {
    original = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug }
    const write = (...values: unknown[]) => {
      const target = current.getStore() ?? active[active.length - 1]
      target?.sink(values.map(stringifyConsole).join(' ').slice(0, MAX_CONSOLE_CHARS))
    }
    for (const method of METHODS) console[method] = write
  }
  active.push(capture)
  try {
    return await current.run(capture, operation)
  } finally {
    active.splice(active.indexOf(capture), 1)
    if (!active.length && original) {
      Object.assign(console, original)
      original = undefined
    }
  }
}

function stringifyConsole(value: unknown): string {
  if (typeof value === 'string') return value
  try { return JSON.stringify(value) } catch { return String(value) }
}
