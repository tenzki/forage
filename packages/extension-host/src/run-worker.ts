import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import {
  extensionLogEntrySchema,
  extensionProgressSchema,
  extensionToolIdSchema,
  extensionToolInputSchemaSchema,
  extensionToolResultSchema,
  type ExtensionCatalogEntry,
  type ExtensionSourceConfiguration,
  type ExtensionToolResult,
} from '@forage/agent-contracts'
import type { ExtensionLogEntry, ExtensionRunEndContext } from '@forage/extension-api'
import {
  ExtensionExecutorProcessError,
  credentialFreeExecutorEnvironment,
  scopeExecutorSecrets,
  type ExtensionExecutorProcessOptions,
} from './executor-process'
import type {
  ExtensionExecutorWorkerEvent,
  ExtensionRunWorkerLoadResult,
  ExtensionRunWorkerOperation,
  ExtensionToolDescriptor,
} from './executor-worker'
import { sanitizeExtensionText, sanitizeExtensionValue } from './redaction'
import type { ExtensionExecutionOptions, ExtensionRunParticipant } from './runtime'

/** A tool result may carry one base64 image of up to 5 MiB. */
const MAX_WORKER_LINE = 8_000_000
const MAX_STDERR_LINE = 2_000
const DEFAULT_LOAD_DEADLINE_MS = 15_000
const DEFAULT_TERMINATION_GRACE_MS = 250

export interface ExtensionRunWorkerOptions {
  /** Aborting it while the extension loads ends the worker. */
  signal?: AbortSignal
  /** Sanitized lines the extension wrote to its console. */
  onStderr?: (line: string) => void
  loadDeadlineMs?: number
}

interface Pending {
  operation: ExtensionRunWorkerOperation
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  execution?: Pick<ExtensionExecutionOptions, 'signal' | 'onLog' | 'onProgress'>
  /** Settled for the caller already; late events for it are dropped. */
  abandoned?: boolean
  cleanup: () => void
}

/**
 * One extension installation for the duration of one agent run, in its own process.
 *
 * The worker is started with an allowlisted environment and is sent only the secrets this
 * installation's manifest declares, so extension code never shares a process with the model
 * credential or with another installation's secrets. It stays warm from `open` to `close`:
 * `run:start`, every tool call and `run:end` reach the same loaded module.
 */
export class ExtensionRunWorker implements ExtensionRunParticipant {
  readonly tools: ReadonlyMap<string, ExtensionToolDescriptor>
  readonly hookNames: readonly ('run:start' | 'run:end')[]
  private readonly pending = new Map<string, Pending>()
  private closed: ExtensionExecutorProcessError | undefined
  private stdout = ''
  private stderr = ''
  private stderrTail = ''
  private readonly exited: Promise<void>

  private constructor(
    readonly entry: ExtensionCatalogEntry,
    private readonly sourceConfiguration: ExtensionSourceConfiguration,
    private readonly secrets: Readonly<Record<string, string | undefined>>,
    private readonly secretValues: readonly string[],
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly terminationGraceMs: number,
    private readonly onStderr: ((line: string) => void) | undefined,
  ) {
    this.tools = new Map()
    this.hookNames = []
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => this.acceptOutput(chunk))
    child.stderr.on('data', (chunk: string) => this.acceptStderr(chunk))
    // A worker that is gone cannot be written to; the exit handler reports the failure.
    child.stdin.on('error', () => undefined)
    this.exited = new Promise((resolve) => {
      child.once('error', (error) => { this.fail(new ExtensionExecutorProcessError('executor_worker_failed', this.clean(error.message))); resolve() })
      child.once('close', () => {
        this.reportStderr(this.stderr)
        this.stderr = ''
        this.fail(new ExtensionExecutorProcessError(
          'executor_worker_failed', this.clean(this.stderrTail.trim() || 'Extension worker exited before the run ended.'),
        ))
        resolve()
      })
    })
  }

  /** Start the worker and load the extension, failing the run early if the entry cannot be admitted. */
  static async open(
    process_: ExtensionExecutorProcessOptions,
    selection: { entry: ExtensionCatalogEntry; sourceConfiguration: ExtensionSourceConfiguration },
    secrets: Readonly<Record<string, string | undefined>>,
    options: ExtensionRunWorkerOptions = {},
  ): Promise<ExtensionRunWorker> {
    options.signal?.throwIfAborted()
    const scoped = scopeExecutorSecrets(selection.entry, secrets)
    const child = spawn(process.execPath, [...(process_.nodeArguments ?? []), process_.workerPath], {
      cwd: process_.cwd,
      env: process_.environment ?? credentialFreeExecutorEnvironment(),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const worker = new ExtensionRunWorker(
      selection.entry, selection.sourceConfiguration, scoped,
      Object.values(scoped).filter((value): value is string => Boolean(value)),
      child, process_.terminationGraceMs ?? DEFAULT_TERMINATION_GRACE_MS, options.onStderr,
    )
    const deadline = AbortSignal.timeout(options.loadDeadlineMs ?? process_.preparationDeadlineMs ?? DEFAULT_LOAD_DEADLINE_MS)
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
    try {
      const loaded = await worker.request('load', {}, { signal }) as ExtensionRunWorkerLoadResult
      const tools = worker.tools as Map<string, ExtensionToolDescriptor>
      for (const tool of loaded.tools) tools.set(tool.id, tool)
      ;(worker.hookNames as Array<'run:start' | 'run:end'>).push(...loaded.hooks)
      return worker
    } catch (error) {
      await worker.close()
      if (deadline.aborted && !options.signal?.aborted) {
        throw new ExtensionExecutorProcessError('executor_deadline_exceeded', 'Extension did not load before its deadline.')
      }
      throw error
    }
  }

  executeTool(toolId: string, input: unknown, options: ExtensionExecutionOptions): Promise<ExtensionToolResult> {
    return this.request('tool', { toolId, input: { arguments: input } }, options) as Promise<ExtensionToolResult>
  }

  async runStart(runId: string, options: ExtensionExecutionOptions): Promise<void> {
    if (!this.hookNames.includes('run:start')) return
    await this.request('run:start', { input: { runId } }, options)
  }

  /** End hooks run even for a cancelled run, so an aborted signal is forwarded rather than obeyed. */
  async runEnd(runId: string, outcome: ExtensionRunEndContext['outcome'], options: ExtensionExecutionOptions): Promise<void> {
    if (!this.hookNames.includes('run:end')) return
    await this.request('run:end', { input: { runId, outcome, aborted: options.signal.aborted } }, { ...options, signal: undefined })
  }

  /** Stop the worker. Anything still running in it is terminated. */
  async close(): Promise<void> {
    if (!this.closed) this.closed = new ExtensionExecutorProcessError('executor_worker_closed', 'The extension worker for this run has closed.')
    this.fail(this.closed)
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    this.child.stdin.end()
    this.child.kill('SIGTERM')
    const kill = setTimeout(() => { this.child.kill('SIGKILL') }, this.terminationGraceMs)
    try { await this.exited } finally { clearTimeout(kill) }
  }

  private request(
    operation: ExtensionRunWorkerOperation,
    body: Record<string, unknown>,
    execution: Pick<ExtensionExecutionOptions, 'onLog' | 'onProgress'> & { signal?: AbortSignal },
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(this.closed)
    const signal = execution.signal
    if (signal?.aborted) return Promise.reject(signal.reason ?? cancelled())
    const requestId = randomUUID()
    return new Promise((resolve, reject) => {
      const abort = () => {
        const pending = this.pending.get(requestId)
        if (!pending || pending.abandoned) return
        // The caller is released at once; the worker is asked to stop and its answer is ignored.
        pending.abandoned = true
        this.write({ operation: 'cancel', targetRequestId: requestId })
        reject(signal?.reason ?? cancelled())
      }
      signal?.addEventListener('abort', abort, { once: true })
      this.pending.set(requestId, {
        operation, resolve, reject,
        execution: { signal: signal ?? new AbortController().signal, onLog: execution.onLog, onProgress: execution.onProgress },
        cleanup: () => signal?.removeEventListener('abort', abort),
      })
      this.write({
        requestId, operation, entry: this.entry, sourceConfiguration: this.sourceConfiguration, secrets: this.secrets, ...body,
      })
    })
  }

  private write(message: unknown): void {
    if (this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  private acceptOutput(chunk: string): void {
    this.stdout += chunk
    let newline = this.stdout.indexOf('\n')
    while (newline >= 0) {
      const line = this.stdout.slice(0, newline)
      this.stdout = this.stdout.slice(newline + 1)
      this.acceptLine(line)
      newline = this.stdout.indexOf('\n')
    }
    if (this.stdout.length > MAX_WORKER_LINE) {
      this.violate('executor_protocol_exceeded', 'Extension worker emitted an oversized protocol message.')
    }
  }

  private acceptLine(line: string): void {
    if (!line.trim() || this.closed) return
    let event: ExtensionExecutorWorkerEvent
    try {
      event = JSON.parse(line) as ExtensionExecutorWorkerEvent
    } catch {
      this.violate('invalid_executor_protocol', 'Extension worker emitted invalid JSON.')
      return
    }
    const pending = event && typeof event === 'object' ? this.pending.get(event.requestId) : undefined
    if (!pending) {
      this.violate('stale_executor_event', 'Extension worker emitted a stale or mismatched event.')
      return
    }
    if (event.type === 'log' || event.type === 'progress') {
      if (pending.abandoned || pending.execution?.signal.aborted) return
      try {
        if (event.type === 'log') {
          const value = sanitizeExtensionValue(event.value, this.secretValues) as ExtensionLogEntry
          const parsed = extensionLogEntrySchema.parse({ level: value.level, message: value.message, ...(value.data === undefined ? {} : { data: value.data }) })
          pending.execution?.onLog?.({ ...parsed, installationId: this.entry.source.installationId, extensionId: this.entry.manifest!.id })
        } else {
          pending.execution?.onProgress?.(extensionProgressSchema.parse(sanitizeExtensionValue(event.value, this.secretValues)))
        }
      } catch (error) {
        this.settle(event.requestId, undefined, new ExtensionExecutorProcessError('invalid_executor_observable', this.clean(messageOf(error))))
      }
      return
    }
    if (event.type === 'error') {
      const code = typeof event.code === 'string' ? event.code.slice(0, 80) : 'executor_worker_failed'
      this.settle(event.requestId, undefined, new ExtensionExecutorProcessError(
        code, this.clean(typeof event.message === 'string' ? event.message : 'Extension worker failed.'),
      ))
      return
    }
    if (event.type !== 'result' || event.operation !== pending.operation) {
      this.violate('invalid_executor_protocol', 'Extension worker emitted an unexpected result.')
      return
    }
    try {
      this.settle(event.requestId, parseResult(pending.operation, event.value))
    } catch (error) {
      this.settle(event.requestId, undefined, new ExtensionExecutorProcessError('invalid_executor_result', this.clean(messageOf(error))))
    }
  }

  private settle(requestId: string, value: unknown, error?: unknown): void {
    const pending = this.pending.get(requestId)
    if (!pending) return
    this.pending.delete(requestId)
    pending.cleanup()
    if (pending.abandoned) return
    if (error) pending.reject(error)
    else pending.resolve(value)
  }

  /** The worker broke the protocol: nothing it says can be trusted, so it is stopped. */
  private violate(code: string, message: string): void {
    this.closed ??= new ExtensionExecutorProcessError(code, message)
    void this.close()
  }

  private fail(error: ExtensionExecutorProcessError): void {
    this.closed ??= error
    for (const requestId of [...this.pending.keys()]) this.settle(requestId, undefined, this.closed)
  }

  private acceptStderr(chunk: string): void {
    this.stderrTail = `${this.stderrTail}${chunk}`.slice(-8_000)
    this.stderr += chunk
    let newline = this.stderr.indexOf('\n')
    while (newline >= 0) {
      this.reportStderr(this.stderr.slice(0, newline))
      this.stderr = this.stderr.slice(newline + 1)
      newline = this.stderr.indexOf('\n')
    }
    if (this.stderr.length > MAX_STDERR_LINE) {
      this.reportStderr(this.stderr)
      this.stderr = ''
    }
  }

  private reportStderr(line: string): void {
    if (line.trim()) this.onStderr?.(this.clean(line).slice(0, MAX_STDERR_LINE))
  }

  private clean(text: string): string {
    return sanitizeExtensionText(text, this.secretValues)
  }
}

function parseResult(operation: ExtensionRunWorkerOperation, value: unknown): unknown {
  if (operation === 'tool') return extensionToolResultSchema.parse(value)
  if (operation !== 'load') return undefined
  const result = value as Partial<ExtensionRunWorkerLoadResult> | null
  if (!result || !Array.isArray(result.tools) || !Array.isArray(result.hooks)) throw new Error('Extension worker returned an invalid load result.')
  return {
    tools: result.tools.map((tool) => {
      if (!tool || typeof tool.name !== 'string' || typeof tool.description !== 'string') throw new Error('Extension worker returned an invalid tool.')
      return {
        id: extensionToolIdSchema.parse(tool.id), name: tool.name, description: tool.description,
        inputSchema: extensionToolInputSchemaSchema.parse(tool.inputSchema),
      }
    }),
    hooks: result.hooks.filter((hook) => hook === 'run:start' || hook === 'run:end'),
  } satisfies ExtensionRunWorkerLoadResult
}

function cancelled(): ExtensionExecutorProcessError {
  return new ExtensionExecutorProcessError('executor_cancelled', 'Extension operation was cancelled.')
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
