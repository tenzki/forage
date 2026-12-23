import { appDataDir } from '../native/paths'
import { probeRuntime, type RuntimeStatus } from '../native/runtimeProbe'

export type PiRuntimeStatus = RuntimeStatus
import { mcpConnectionAvailable, mcpOAuthTokenRequestSchema, mcpOAuthRequiredSchema, type McpRunConnection } from '@forage/agent-contracts'
import { isSidecarEventType, sidecarEventSchema, SIDECAR_MAX_EVENT_CHARACTERS } from '@forage/protocol/sidecar'
import { reportBackgroundError } from '../lib/errors'
import { SidecarProcess } from '../native/sidecarProcess'
import { markMcpSignInRequired, resolveMcpAccessToken } from './mcpOAuthClient'
import type { ModelProvider } from '@forage/agent-contracts'

const STDERR_LIMIT = 16_000
const STDOUT_LINE_LIMIT = SIDECAR_MAX_EVENT_CHARACTERS
// MCP stdio cleanup can use two 2-second termination grace periods.
const ABORT_GRACE_MS = 6_500

export type PiSidecarEvent = Record<string, unknown> & { type: string }

export interface PiProcessOptions {
  provider: ModelProvider
  modelId: string
  apiKey: string
  /** ChatGPT workspace/account id used only by Codex subscription tools. */
  accountId: string
  /** Expiry of the short-lived ChatGPT OAuth access token. */
  oauthExpires?: number
}

export async function probePiRuntime(): Promise<RuntimeStatus> {
  const status = await probeRuntime('node-version', 'Pi Durable')
  const version = /^v?(\d+)\.(\d+)/.exec(status.version ?? '')
  if (status.available && (!version || Number(version[1]) < 22 || (Number(version[1]) === 22 && Number(version[2]) < 19))) {
    return { available: false, version: status.version, error: 'Pi Durable requires Node.js 22.19 or later.' }
  }
  return status
}

export function probeCodexRuntime(): Promise<RuntimeStatus> {
  return probeRuntime('codex-version', 'Codex')
}

export class PiSidecarClient {
  private process: SidecarProcess | null = null
  private listeners = new Set<(event: PiSidecarEvent) => void>()
  private lastStderr = ''
  private aborting = false
  private abortTimer: ReturnType<typeof setTimeout> | null = null
  private knownSecrets: string[] = []
  private mcpBindings = new Map<string, string>()
  private mcpRevisions = new Map<string, string | undefined>()
  private mcpAbort = new AbortController()

  setMcpAuthorization(connections: readonly McpRunConnection[]): void {
    this.mcpAbort.abort()
    this.mcpAbort = new AbortController()
    this.mcpBindings.clear()
    this.mcpRevisions.clear()
    for (const { connection, config } of connections) {
      if (connection.environment === 'local' && mcpConnectionAvailable(connection) && 'url' in config && config.authentication?.method === 'oauth') {
        this.mcpBindings.set(connection.id, config.url)
        this.mcpRevisions.set(connection.id, connection.authorizationRevision)
      }
    }
  }

  async start(options: PiProcessOptions): Promise<void> {
    if (this.process) throw new Error('Pi subprocess is already running.')
    this.aborting = false
    this.knownSecrets = [options.apiKey].filter(Boolean)
    const agentDir = await appDataDir()

    const env = {
      PI_CODING_AGENT_DIR: `${agentDir.replace(/\/$/, '')}/pi-agent`,
      AI_CHAT_PROVIDER: options.provider,
      AI_CHAT_API_KEY: options.apiKey,
      AI_CHAT_ACCOUNT_ID: options.accountId,
      AI_CHAT_MODEL_ID: options.modelId,
      ...(options.provider === 'openai-codex' && options.oauthExpires !== undefined
        ? { AI_CHAT_OAUTH_EXPIRES: String(options.oauthExpires) }
        : {}),
    }
    let unsubscribeStartup: () => void = () => undefined
    const startup = new Promise<void>((resolve, reject) => {
      unsubscribeStartup = this.onEvent((event) => {
        if (event.type === 'ready') {
          unsubscribeStartup()
          resolve()
        } else if (event.type === 'process_error') {
          unsubscribeStartup()
          reject(new Error(String(event.error || 'Pi Durable sidecar failed during startup.')))
        }
      })
    })
    try {
      this.process = await SidecarProcess.spawn({
        entry: 'index',
        label: 'Pi Durable',
        env,
        maxLineCharacters: STDOUT_LINE_LIMIT,
        maxStderrCharacters: STDERR_LIMIT,
        redact: (text) => sanitize(text, this.knownSecrets),
        onMessage: (event) => this.handleMessage(event),
        onFailure: (error) => this.handleExit(new Error(error.kind === 'exit' ? `${error.message} ${this.getStderr()}` : error.message)),
      })
    } catch (error) {
      unsubscribeStartup()
      throw new Error(`Could not start the Pi Durable sidecar. Install dependencies with 'pnpm install' from the repository root. ${message(error)}`)
    }
    try {
      await startup
    } finally {
      unsubscribeStartup()
    }
  }

  onEvent(listener: (event: PiSidecarEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async prompt(message: string): Promise<void> {
    this.aborting = false
    this.clearAbortTimer()
    await this.write({ type: 'run', payload: message })
  }

  async abort(): Promise<void> {
    this.mcpAbort.abort()
    if (!this.process) return
    this.aborting = true
    this.clearAbortTimer()
    this.abortTimer = setTimeout(() => {
      const process = this.process
      if (!process || !this.aborting) return
      this.detach()
      void process.kill()
      this.handleExit(new Error('Pi Durable did not stop within the cancellation grace period.'))
    }, ABORT_GRACE_MS)
    await this.write({ type: 'abort' })
  }

  waitForSettled(timeoutMs = 180_000): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        unsubscribe()
        reject(new Error(`Timed out waiting for Pi Durable. ${this.getStderr()}`))
      }, timeoutMs)
      const unsubscribe = this.onEvent((event) => {
        if (event.type === 'process_error') {
          window.clearTimeout(timer)
          unsubscribe()
          reject(new Error(String(event.error || 'Pi Durable sidecar failed.')))
        } else if (event.type === 'agent_settled') {
          window.clearTimeout(timer)
          unsubscribe()
          resolve()
        }
      })
    })
  }

  async stop(): Promise<void> {
    this.mcpAbort.abort()
    this.mcpBindings.clear()
    const process = this.process
    this.detach()
    this.clearAbortTimer()
    if (process) await process.kill()
    this.listeners.clear()
    this.knownSecrets = []
  }

  getStderr(): string {
    return this.process?.stderr ?? this.lastStderr
  }

  /** Forgets the process but keeps its captured stderr for the error that follows. */
  private detach(): void {
    if (this.process) this.lastStderr = this.process.stderr
    this.process = null
  }

  /** One decoded stdout line. Throwing marks the output malformed and stops the process. */
  private handleMessage(event: unknown): void {
    if (event && typeof event === 'object' && 'type' in event && event.type === 'mcp_oauth_token_request') {
      const request = mcpOAuthTokenRequestSchema.parse(event)
      const signal = this.mcpAbort.signal
      const binding = this.mcpBindings.get(request.connectionId)
      void (async () => {
        let accessToken: string | undefined
        if (binding === request.resource && !this.aborting && this.process) {
          accessToken = await resolveMcpAccessToken(request.connectionId, request.resource, signal, this.mcpRevisions.get(request.connectionId)).catch(() => undefined)
          if (accessToken) this.knownSecrets.push(accessToken)
        }
        if (!signal.aborted) await this.write({ type: 'mcp_oauth_token_response', requestId: request.requestId, ...(accessToken ? { accessToken } : {}) }).catch(() => undefined)
      })()
      return
    }
    if (event && typeof event === 'object' && 'type' in event && event.type === 'mcp_oauth_required') {
      const request = mcpOAuthRequiredSchema.parse(event)
      if (this.mcpBindings.has(request.connectionId)) markMcpSignInRequired(request.connectionId, this.mcpRevisions.get(request.connectionId))
      return
    }
    const type = event && typeof event === 'object' ? (event as { type?: unknown }).type : undefined
    if (typeof type === 'string' && !isSidecarEventType(type)) {
      // An event this build does not know is not a protocol violation: drop it, but say so.
      reportBackgroundError('pi-sidecar', new Error(`Dropped an unknown sidecar event: ${type.slice(0, 64)}`))
      return
    }
    if (!boundedJson(event, SIDECAR_MAX_EVENT_CHARACTERS)) throw new Error('Invalid sidecar event.')
    this.route(sidecarEventSchema.parse(event) as PiSidecarEvent)
  }

  private route(event: PiSidecarEvent): void {
    if (this.aborting && event.type !== 'agent_settled' && event.type !== 'process_error') return
    if (event.type === 'agent_settled' || event.type === 'process_error') {
      this.aborting = false
      this.clearAbortTimer()
    }
    for (const listener of this.listeners) listener(event)
  }

  private write(command: Record<string, unknown>): Promise<void> {
    const process = this.process
    if (!process) return Promise.reject(new Error('Pi Durable subprocess is not running.'))
    return process.write(command).catch((error) => {
      throw new Error(`Could not write to Pi Durable: ${message(error)}`)
    })
  }

  private handleExit(error: Error): void {
    this.mcpAbort.abort()
    this.detach()
    this.clearAbortTimer()
    for (const listener of this.listeners) listener({ type: 'process_error', error: error.message })
  }

  private clearAbortTimer(): void {
    if (this.abortTimer !== null) clearTimeout(this.abortTimer)
    this.abortTimer = null
  }

}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sanitize(value: string, secrets: readonly string[]): string {
  return secrets.reduce((text, secret) => secret ? text.split(secret).join('[REDACTED]') : text, value)
}

function boundedJson(value: unknown, maximum: number): boolean {
  try { return JSON.stringify(value).length <= maximum } catch { return false }
}
