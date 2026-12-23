import { SidecarProcess } from '../native/sidecarProcess'
import {
  extensionManagementResponseSchema,
  type ExtensionManagementRequest,
  type ExtensionManagementResponse,
} from '@forage/agent-contracts'

const STDERR_LIMIT = 16_000
const STDOUT_LINE_LIMIT = 1_000_000
const DEFAULT_TIMEOUT_MS = 15_000
const PACKAGE_TIMEOUT_MS = 120_000

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
export type ExtensionManagementCommand = DistributiveOmit<ExtensionManagementRequest, 'version' | 'kind' | 'requestId'>

interface PendingRequest {
  operation: ExtensionManagementRequest['operation']
  resolve: (response: ExtensionManagementResponse) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class ExtensionManagementClient {
  private process: SidecarProcess | null = null
  private pending = new Map<string, PendingRequest>()
  private sequence = 0
  private startupReject: ((error: Error) => void) | null = null
  private startupReady: (() => void) | null = null
  private lastStderr = ''

  async start(): Promise<void> {
    if (this.process) throw new Error('Extension management subprocess is already running.')
    const startup = new Promise<void>((resolve, reject) => {
      this.startupReady = resolve
      this.startupReject = reject
    })
    void startup.catch(() => undefined)
    const startupTimeout = setTimeout(() => this.startupReject?.(new Error('Extension management startup timed out.')), DEFAULT_TIMEOUT_MS)
    try {
      this.process = await SidecarProcess.spawn({
        entry: 'management',
        label: 'Extension management',
        env: {},
        maxLineCharacters: STDOUT_LINE_LIMIT,
        maxStderrCharacters: STDERR_LIMIT,
        onMessage: (message) => this.handleMessage(message),
        onFailure: (error) => this.fail(error),
      })
      await startup
    } catch (error) {
      await this.stop()
      throw new Error(`Could not start extension management. ${message(error)}`)
    } finally {
      clearTimeout(startupTimeout)
      this.startupReject = null
      this.startupReady = null
    }
  }

  request(command: ExtensionManagementCommand, timeoutMs = ['preview_install', 'install', 'check_updates', 'update'].includes(command.operation) ? PACKAGE_TIMEOUT_MS : DEFAULT_TIMEOUT_MS): Promise<ExtensionManagementResponse> {
    const process = this.process
    if (!process) return Promise.reject(new Error('Extension management subprocess is not running.'))
    const requestId = `extension-request-${Date.now()}-${++this.sequence}`
    const request = { version: 1, kind: 'request', requestId, ...command } as ExtensionManagementRequest
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new Error(`Extension management ${command.operation} timed out.`))
      }, timeoutMs)
      this.pending.set(requestId, { operation: command.operation, resolve, reject, timer })
      void process.write(request).catch((error) => {
        clearTimeout(timer)
        this.pending.delete(requestId)
        reject(new Error(`Could not write extension management request. ${message(error)}`))
      })
    })
  }

  async stop(): Promise<void> {
    const process = this.process
    this.process = null
    if (process) {
      this.lastStderr = process.stderr
      await process.kill()
    }
    this.rejectPending(new Error('Extension management subprocess stopped.'))
  }

  getStderr(): string {
    return this.process?.stderr ?? this.lastStderr
  }

  private handleMessage(raw: unknown): void {
    const record = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
    if (record.kind === 'ready') {
      if (record.version === 1) this.startupReady?.()
      return
    }
    const parsed = extensionManagementResponseSchema.safeParse(raw)
    if (!parsed.success) {
      const process = this.process
      this.process = null
      void process?.kill()
      this.fail(new Error('Extension management emitted an invalid protocol response.'))
      return
    }
    const pending = this.pending.get(parsed.data.requestId)
    if (!pending || pending.operation !== parsed.data.operation) return
    clearTimeout(pending.timer)
    this.pending.delete(parsed.data.requestId)
    pending.resolve(parsed.data)
  }

  private fail(error: Error): void {
    if (this.process) this.lastStderr = this.process.stderr
    this.process = null
    this.startupReject?.(error)
    this.rejectPending(error)
  }

  private rejectPending(error: Error): void {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer)
      request.reject(error)
    }
    this.pending.clear()
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
