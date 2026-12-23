import { randomUUID } from 'node:crypto'
import {
  AgentRuntimeError,
  type ActivityEvent,
  type LocalRunResult,
  type RuntimeTool,
  type McpRunConnection,
} from '@forage/agent-contracts'
import { mcpSecretValues, openMcpTools } from '@forage/mcp-host'
import type { AgentRunRecord, AgentStore, CallTurnEntries, CaptureClassificationJob } from './agentStore.js'
import { AgentStoreError, CredentialServiceError, DomainError, toDomainError } from './errors.js'
import type { ServerCredentialService, ResolvedModelCredential } from './credentialService.js'
import { ProviderError } from './transcript.js'
import type { OutlineSyncStore } from './repository.js'
import { createServerPiModel, runServerPiTurn, type ServerPiModel } from './piExecutor.js'
import { openCallConversation, settledTurnEntries } from './callConversations.js'

export interface ServerAgentRunnerOptions {
  /** The agent store and the outline writer that settles a run's result. */
  repository: { agentStore: AgentStore } & Pick<OutlineSyncStore, 'commitAgentResult'>
  credentials: ServerCredentialService
  tools: RuntimeTool[] | ((run: AgentRunRecord, credential: ResolvedModelCredential) => RuntimeTool[])
  leaseMs: number
  maxBackoffMs?: number
  /** The model the Pi turn runs on; defaults to the credential's provider and the run's model. */
  piModelFactory?: (credential: ResolvedModelCredential, run: AgentRunRecord) => Promise<ServerPiModel>
  mcpConnections?: McpRunConnection[]
}

export class ServerAgentRunner {
  constructor(private readonly options: ServerAgentRunnerOptions) {}

  /** Execute a claimed run. Every write is fenced by the lease owner that claimed this attempt. */
  async execute(run: AgentRunRecord): Promise<void> {
    const owner = requireOwner(run)
    const controller = new AbortController()
    let leaseLost = false
    let mcp: Awaited<ReturnType<typeof openMcpTools>> | undefined
    const renew = async (): Promise<void> => {
      try {
        const state = await this.options.repository.agentStore.renewLease(
          run.id, owner, new Date(), this.options.leaseMs,
        )
        if (!state.owned) { leaseLost = true; controller.abort(new Error('lease_lost')) }
        else if (state.cancelRequested) controller.abort(new DOMException('Cancelled', 'AbortError'))
      } catch { leaseLost = true; controller.abort(new Error('lease_lost')) }
    }
    const interval = setInterval(() => { void renew() }, Math.max(1_000, Math.floor(this.options.leaseMs / 3)))
    interval.unref?.()
    try {
      const credential = await this.options.credentials.resolve(run.credentialReference, run.ownerId, run.outlineId)
      if (run.input.computeProfile && credential.provider !== run.input.computeProfile.provider) throw new CredentialServiceError('authentication_required', 'Admitted provider credential does not match the compute snapshot.')
      const tools = typeof this.options.tools === 'function' ? this.options.tools(run, credential) : this.options.tools
      if (run.input.mcpSnapshot?.length) {
        const connections = run.input.mcpSnapshot.map((connection) => {
          const current = this.options.mcpConnections?.find((candidate) => candidate.connection.id === connection.id)
          if (!current) throw new AgentRuntimeError('mcp_unavailable', 'An admitted MCP connection is no longer available.')
          return { connection, config: current.config }
        })
        mcp = await openMcpTools(connections, run.input.effectiveToolIds, controller.signal)
      } else if (run.input.effectiveToolIds.some((id) => id.startsWith('mcp_'))) {
        throw new AgentRuntimeError('mcp_unavailable', 'MCP inventory was not captured for this run. Start a new run.')
      }
      const { result, turn } = await this.runTurn(run, credential, [...tools, ...(mcp?.tools ?? [])], controller.signal)
      await renew()
      if (leaseLost || controller.signal.aborted) throw controller.signal.reason ?? new Error('lease_lost')
      await this.options.repository.commitAgentResult(run.id, owner, result, turn)
    } catch (error) {
      const current = await this.options.repository.agentStore.getRun(run.outlineId, run.id)
      if (!current || ['completed', 'failed', 'cancelled', 'interrupted'].includes(current.status)) return
      if (leaseLost || current.leaseOwner !== owner) return
      if (isAbortError(error) || controller.signal.aborted) {
        try { await this.options.repository.agentStore.finishCancelled(run.id, owner) } catch { /* lease may have moved */ }
        return
      }
      const classified = classifyRunFailure(error)
      // The lease moved while committing: the run now belongs to another worker, which settles it.
      if (classified.code === 'lease_lost') return
      if (classified.code === 'run_cancelled') {
        try { await this.options.repository.agentStore.finishCancelled(run.id, owner) } catch { /* lease may have moved */ }
        return
      }
      const backoff = Math.min(this.options.maxBackoffMs ?? 300_000, 1_000 * (2 ** Math.max(0, run.attemptCount - 1)))
      try {
        await this.options.repository.agentStore.appendActivity(run.id, {
          id: `failure-${run.attemptCount}`, sequence: 1, phase: 'error', kind: 'error',
          label: classified.code.replaceAll('_', ' '), detail: classified.detail, status: 'error',
        })
        await this.options.repository.agentStore.fail(
          run.id, owner, classified.code, classified.retryable, new Date(), backoff,
        )
      } catch (settleError) {
        if (!(settleError instanceof AgentStoreError && settleError.code === 'lease_lost')) throw settleError
      }
    } finally { clearInterval(interval); await mcp?.close() }
  }

  private async runTurn(
    run: AgentRunRecord, credential: ResolvedModelCredential, tools: RuntimeTool[], signal: AbortSignal,
  ): Promise<{ result: LocalRunResult; turn?: CallTurnEntries }> {
    const onActivity = async (event: ActivityEvent) => { await this.options.repository.agentStore.appendActivity(run.id, event) }
    const model = this.options.piModelFactory
      ? await this.options.piModelFactory(credential, run)
      : await createServerPiModel(credential, run.input.agent.modelId)
    const execution = await this.options.repository.agentStore.openDurableExecution(run.id, requireOwner(run))
    const conversation = await openCallConversation(this.options.repository.agentStore, run, async () => execution.storage)
    try {
      const result = await runServerPiTurn(run.input, {
        model, tools, onActivity, signal,
        assertOwnership: execution.assertOwnership,
        secrets: () => [credential.provider === 'openai-codex' ? credential.accessToken : credential.apiKey,
          ...(this.options.mcpConnections ?? []).filter(({ connection }) => run.input.mcpSnapshot?.some((admitted) => admitted.id === connection.id)).flatMap(({ config }) => mcpSecretValues(config))], ...(conversation ? { conversation: conversation.store } : {}),
      })
      return { result, ...(conversation ? { turn: settledTurnEntries(conversation.appendedEntries(), credential) } : {}) }
    } finally {
      await conversation?.dispose()
    }
  }
}

export function classifyRunFailure(error: unknown): { code: string; retryable: boolean; detail: string } {
  if (error instanceof ProviderError) return { code: error.code, retryable: error.retryable, detail: safeFailureDetail(error) }
  if (error instanceof CredentialServiceError) return { code: 'authentication_required', retryable: false, detail: safeFailureDetail(error) }
  if (error instanceof AgentRuntimeError) {
    if (error.code === 'required_tool_unavailable') return { code: 'unsupported_tool', retryable: false, detail: safeFailureDetail(error) }
    if (error.code === 'conversation_unavailable') return { code: 'conversation_unavailable', retryable: false, detail: safeFailureDetail(error) }
    return { code: 'invalid_output', retryable: false, detail: safeFailureDetail(error) }
  }
  // Losing the lease or a pending cancellation is an ownership outcome, never a dependency failure to retry.
  if (error instanceof DomainError || error instanceof AgentStoreError) {
    const code = toDomainError(error)!.code
    if (code === 'lease_lost' || code === 'run_cancelled') return { code, retryable: false, detail: safeFailureDetail(error) }
    return { code: 'dependency_unavailable', retryable: true, detail: safeFailureDetail(error) }
  }
  const condition = toDomainError(error)
  if (condition && (condition.code === 'deadlock_detected' || condition.code === 'serialization_failure')) {
    return { code: condition.code, retryable: true, detail: 'The database asked for the transaction to be retried.' }
  }
  return { code: 'dependency_unavailable', retryable: true, detail: safeFailureDetail(error) }
}

function safeFailureDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : 'Agent execution failed.'
  return message
    .replace(/(?:sk-[A-Za-z0-9_-]+|Bearer\s+\S+)/gi, '[redacted]')
    .replace(/((?:refresh[_-]?token|access[_-]?token|api[_-]?key|device[_-]?code)\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]')
    .trim().slice(0, 2_000) || 'Agent execution failed.'
}

function requireOwner(run: AgentRunRecord): string {
  if (!run.leaseOwner) throw new AgentStoreError('lease_lost', 'Only a claimed run can be executed.')
  return run.leaseOwner
}

function isAbortError(error: unknown): boolean { return error instanceof Error && error.name === 'AbortError' }

export interface ServerAgentWorkerOptions {
  store: Pick<AgentStore, 'claimNext' | 'claimNextClassification'>
  runner: ServerAgentRunner
  /** Runs claimed capture classification jobs; without one, the worker leaves them queued. */
  classifier?: { execute(job: CaptureClassificationJob): Promise<void> }
  workerId: string
  concurrency: number
  pollMs: number
  leaseMs: number
  onError?: (error: unknown, run: AgentRunRecord) => void
  onClassificationError?: (error: unknown, job: CaptureClassificationJob) => void
  /** Receives a failure to look for work, such as a database outage. The worker keeps polling. */
  onPollError?: (error: unknown) => void
}

/** The delay after a failed poll doubles from the first value up to the second. */
const POLL_RETRY_MS = 1_000
const MAX_POLL_RETRY_MS = 30_000

export class ServerAgentWorker {
  private stopping = false
  private loopPromise: Promise<void> | null = null
  private readonly active = new Set<Promise<void>>()
  private wakePoll: (() => void) | null = null
  constructor(private readonly options: ServerAgentWorkerOptions) {}

  start(): void {
    if (this.loopPromise) return
    this.stopping = false
    this.loopPromise = this.loop()
  }

  async stop(): Promise<void> {
    this.stopping = true
    this.wakePoll?.()
    await this.loopPromise
    await Promise.allSettled([...this.active])
    this.loopPromise = null
  }

  async tick(): Promise<number> {
    let claimed = 0
    const { classifier } = this.options
    while (classifier && !this.stopping && this.active.size < Math.max(1, this.options.concurrency)) {
      const job = await this.options.store.claimNextClassification(this.newLeaseOwner(), new Date(), this.options.leaseMs)
      if (!job) break
      claimed += 1
      let classification!: Promise<void>
      classification = classifier.execute(job)
        .catch((error: unknown) => {
          if (this.options.onClassificationError) this.options.onClassificationError(error, job)
          else console.error(`Capture classification ${job.id} did not settle:`, error)
        })
        .finally(() => this.active.delete(classification))
      this.active.add(classification)
    }
    while (!this.stopping && this.active.size < Math.max(1, this.options.concurrency)) {
      const run = await this.options.store.claimNext(this.newLeaseOwner(), new Date(), this.options.leaseMs)
      if (!run) break
      claimed += 1
      let execution!: Promise<void>
      execution = this.options.runner.execute(run)
        .catch((error: unknown) => {
          if (this.options.onError) this.options.onError(error, run)
          else console.error(`Agent run ${run.id} did not settle:`, error)
        })
        .finally(() => this.active.delete(execution))
      this.active.add(execution)
    }
    return claimed
  }

  /** Resolves once everything this worker has claimed so far has settled. */
  async idle(): Promise<void> {
    await Promise.allSettled([...this.active])
  }

  private async loop(): Promise<void> {
    let failures = 0
    while (!this.stopping) {
      let delayMs = this.options.pollMs
      try {
        await this.tick()
        failures = 0
      } catch (error) {
        if (this.options.onPollError) this.options.onPollError(error)
        else console.error('Looking for agent work failed:', error)
        delayMs = Math.max(delayMs, Math.min(MAX_POLL_RETRY_MS, POLL_RETRY_MS * (2 ** failures)))
        failures += 1
      }
      if (!this.stopping) await this.waitForPoll(delayMs)
    }
  }

  /**
   * Every claim gets its own owner. A worker can claim a run again while its earlier attempt is
   * still winding down, for example after the computer slept past the lease. With a shared owner
   * the earlier attempt could settle the run in place of the new one.
   */
  private newLeaseOwner(): string {
    return `${this.options.workerId}:${randomUUID()}`
  }

  private waitForPoll(delayMs: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(finish, Math.max(10, delayMs))
      const worker = this
      function finish() {
        clearTimeout(timer)
        if (worker.wakePoll === finish) worker.wakePoll = null
        resolve()
      }
      this.wakePoll = finish
    })
  }
}
