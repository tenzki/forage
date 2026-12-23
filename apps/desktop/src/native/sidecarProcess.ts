import { Command, type Child } from '@tauri-apps/plugin-shell'

/** Why a sidecar process stopped being usable. */
export type SidecarFailureKind = 'spawn' | 'exit' | 'oversized' | 'malformed' | 'write'

export class SidecarProcessError extends Error {
  constructor(
    public readonly kind: SidecarFailureKind,
    message: string,
    public readonly exit?: { code: number | null; signal: number | null },
  ) {
    super(message)
    this.name = 'SidecarProcessError'
  }
}

export interface SidecarProcessOptions {
  /** Native bootstrap pins a fixed resource path for each command. */
  entry: 'index' | 'management' | 'executor' | 'mcp-management' | 'mcp-oauth'
  /** Human name used in error messages, such as `Extension management`. */
  label: string
  /** Largest stdout line accepted, in characters. A longer line fails the process. */
  maxLineCharacters: number
  /** Child environment. Omit to inherit the scoped default of the shell command. */
  env?: Record<string, string>
  /** Characters of stderr kept for diagnostics. Zero discards stderr. */
  maxStderrCharacters?: number
  /** Applied to stderr before it is stored, to keep secrets out of error text. */
  redact?: (text: string) => string
  /** One call per stdout line, already parsed as JSON. Throwing fails the process as malformed. */
  onMessage: (message: unknown) => void
  /** Called once when the process fails or exits without having been stopped. */
  onFailure: (error: SidecarProcessError) => void
}

/**
 * The one transport for JSONL sidecar processes: spawn, line framing with a declared
 * size cap, JSON decoding, stderr capture, writes and kill. Protocol clients sit on top
 * and own request correlation and timeouts, which differ per protocol.
 */
export class SidecarProcess {
  private child: Child | null = null
  private buffer = ''
  private stderrText = ''
  private stopped = false
  private failed = false

  private constructor(private readonly options: SidecarProcessOptions) {}

  static async spawn(options: SidecarProcessOptions): Promise<SidecarProcess> {
    const process = new SidecarProcess(options)
    const command = Command.create(`node-sidecar-${options.entry}`, [], options.env ? { env: options.env } : undefined)
    command.stdout.on('data', (data) => process.handleStdout(data))
    command.stderr.on('data', (data) => process.handleStderr(data))
    command.on('error', (error) => process.fail(new SidecarProcessError('spawn', String(error))))
    command.on('close', ({ code, signal }) => {
      process.fail(new SidecarProcessError(
        'exit',
        `${options.label} exited unexpectedly (code ${code}, signal ${signal}).`,
        { code, signal },
      ))
    })
    try {
      process.child = await command.spawn()
    } catch (error) {
      process.failed = true
      throw new SidecarProcessError('spawn', error instanceof Error ? error.message : String(error))
    }
    return process
  }

  get running(): boolean {
    return this.child !== null && !this.stopped && !this.failed
  }

  get stderr(): string {
    return this.stderrText
  }

  write(message: unknown): Promise<void> {
    const child = this.child
    if (!child || !this.running) return Promise.reject(new SidecarProcessError('write', `${this.options.label} subprocess is not running.`))
    return child.write(`${JSON.stringify(message)}\n`).catch((error) => {
      throw new SidecarProcessError('write', error instanceof Error ? error.message : String(error))
    })
  }

  /** Stops the process. No failure is reported for a process stopped on purpose. */
  async kill(): Promise<void> {
    this.stopped = true
    const child = this.child
    this.child = null
    if (child) await child.kill().catch(() => undefined)
  }

  private handleStdout(data: string): void {
    if (this.stopped || this.failed) return
    this.buffer += data
    if (this.buffer.length > this.options.maxLineCharacters) {
      this.abort(new SidecarProcessError('oversized', `${this.options.label} output exceeded the allowed message size.`))
      return
    }
    const lines = this.buffer.split('\n')
    this.buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (this.stopped || this.failed) return
      if (!line.trim()) continue
      try {
        this.options.onMessage(JSON.parse(line))
      } catch {
        this.abort(new SidecarProcessError('malformed', `${this.options.label} emitted malformed protocol output.`))
        return
      }
    }
  }

  private handleStderr(data: string): void {
    const limit = this.options.maxStderrCharacters ?? 0
    if (limit <= 0) return
    const text = this.options.redact ? this.options.redact(data) : data
    this.stderrText = `${this.stderrText}${text}\n`.slice(-limit)
  }

  /** A protocol violation: the process cannot be trusted any more, so it is killed. */
  private abort(error: SidecarProcessError): void {
    const child = this.child
    this.child = null
    void child?.kill().catch(() => undefined)
    this.fail(error)
  }

  private fail(error: SidecarProcessError): void {
    if (this.stopped || this.failed) return
    this.failed = true
    this.child = null
    this.options.onFailure(error)
  }
}
