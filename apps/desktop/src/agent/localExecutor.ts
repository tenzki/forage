import {
  isLocalAnswerResult,
  parseLocalRunResult,
  runInputSchema,
  type ActivityEvent,
  type LocalRunResult,
  type RunInput,
  type RunStatus,
} from '@forage/agent-contracts'
import type { LocalAgentActivity, LocalAgentRun } from '../persistence/eventStore'
import { lastRunActivitySequence, readRunActivity } from './runActivityLog'

export interface LocalRunRepository {
  admitAgentRun(run: LocalAgentRun): Promise<void>
  agentRun(runId: string): Promise<LocalAgentRun | null>
  beginAgentAttempt(runId: string, startedAt: string): Promise<number>
  appendAgentActivity(runId: string, event: ActivityEvent, createdAt: string): Promise<number>
  agentActivityAfter(runId: string, afterSequence: number, limit?: number): Promise<LocalAgentActivity[]>
  cancelAgentRun(runId: string, cancelledAt: string): Promise<void>
  settleAgentRun(
    runId: string,
    status: Extract<RunStatus, 'completed' | 'completed_unplaced' | 'failed' | 'cancelled' | 'interrupted'>,
    resultIdentity: string | null,
    result: LocalRunResult | null,
    errorCode: string | null,
    settledAt: string,
  ): Promise<void>
  retryAgentRun(originalRunId: string, run: LocalAgentRun): Promise<void>
}

export type LocalRuntimeRunner = (
  input: RunInput,
  options: {
    signal: AbortSignal
    onActivity: (event: ActivityEvent) => Promise<void>
    onDelta?: (textSoFar: string) => void
  },
) => Promise<LocalRunResult>

export interface AgentExecutionHandle {
  runId: string
  /** An outline result, or an inline answer for a conversation reply. */
  completion: Promise<LocalRunResult>
  cancel: () => Promise<void>
}

export interface AgentInvocationOptions {
  onActivity?: (event: ActivityEvent) => void | Promise<void>
  onDelta?: (textSoFar: string) => void
}

export class LocalAgentExecutor {
  private readonly active = new Map<string, AbortController>()

  constructor(
    private readonly repository: LocalRunRepository,
    private readonly runner: LocalRuntimeRunner,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  async invoke(rawInput: RunInput, options: AgentInvocationOptions = {}): Promise<AgentExecutionHandle> {
    const input = this.localInput(rawInput)
    await this.repository.admitAgentRun(this.runRecord(input, null))
    return this.start(input, options)
  }

  async retry(originalRunId: string, rawInput: RunInput, options: AgentInvocationOptions = {}): Promise<AgentExecutionHandle> {
    const input = this.localInput(rawInput)
    await this.repository.retryAgentRun(originalRunId, this.runRecord(input, originalRunId))
    return this.start(input, options)
  }

  async resume(rawInput: RunInput, options: AgentInvocationOptions = {}): Promise<AgentExecutionHandle> {
    const input = this.localInput(rawInput)
    const stored = await this.repository.agentRun(input.runId)
    if (input.runtime !== 'pi-durable' || !stored || stored.snapshot.version !== 1 || stored.status !== 'queued' || stored.cancelRequestedAt || JSON.stringify(this.localInput(stored.snapshot)) !== JSON.stringify(input)) {
      throw new Error('This local run is not available for recovery.')
    }
    return this.start(input, options)
  }

  observe(runId: string, afterSequence: number, limit = 100): Promise<LocalAgentActivity[]> {
    return this.repository.agentActivityAfter(runId, afterSequence, limit)
  }

  /** The run's whole recorded activity after `afterSequence`, however many pages it spans. */
  activity(runId: string, afterSequence = 0): Promise<LocalAgentActivity[]> {
    return readRunActivity(this.repository, runId, afterSequence)
  }

  run(runId: string): Promise<LocalAgentRun | null> {
    return this.repository.agentRun(runId)
  }

  async cancel(runId: string): Promise<void> {
    await this.repository.cancelAgentRun(runId, this.now())
    this.active.get(runId)?.abort('user_cancelled')
  }

  private localInput(rawInput: RunInput): RunInput {
    const input = runInputSchema.parse(rawInput)
    if (input.executionMode !== 'local') {
      throw new Error('LocalAgentExecutor accepts only local execution snapshots.')
    }
    return input
  }

  private runRecord(input: RunInput, retryOfRunId: string | null): LocalAgentRun {
    const timestamp = this.now()
    return {
      id: input.runId,
      outlineId: input.outlineId,
      snapshot: input,
      status: 'queued',
      attemptCount: 0,
      resultIdentity: null,
      result: null,
      retryOfRunId,
      cancelRequestedAt: null,
      errorCode: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
  }

  private start(input: RunInput, options: AgentInvocationOptions): AgentExecutionHandle {
    const controller = new AbortController()
    this.active.set(input.runId, controller)
    const completion = this.execute(input, controller, options).finally(() => {
      if (this.active.get(input.runId) === controller) this.active.delete(input.runId)
    })
    return {
      runId: input.runId,
      completion,
      cancel: () => this.cancel(input.runId),
    }
  }

  private async execute(
    input: RunInput,
    controller: AbortController,
    options: AgentInvocationOptions,
  ): Promise<LocalRunResult> {
    await this.repository.beginAgentAttempt(input.runId, this.now())
    try {
      // The store numbers a run's activity. A runner counts from one in every attempt,
      // so a resumed run continues after what its earlier attempt recorded.
      // Read beside the runner's start, which must not wait: every append waits for it.
      const recorded = lastRunActivitySequence(this.repository, input.runId)
      recorded.catch(() => undefined)
      let reportedCount = 0
      const result = parseLocalRunResult(await this.runner(input, {
        signal: controller.signal,
        onActivity: async (reported) => {
          // Counted before the first await so concurrent reports keep their order.
          const position = reportedCount += 1
          const event: ActivityEvent = { ...reported, sequence: await recorded + position }
          await this.repository.appendAgentActivity(input.runId, event, this.now())
          await options.onActivity?.(event)
        },
        onDelta: options.onDelta,
      }))
      if (controller.signal.aborted) throw new DOMException('Agent run cancelled.', 'AbortError')
      if (isLocalAnswerResult(result) && (input.thread?.turn ?? 1) < 2) {
        throw new Error('Only a conversation reply can end with an inline answer.')
      }
      await this.repository.settleAgentRun(
        input.runId,
        isLocalAnswerResult(result) || input.runtime !== 'pi-durable' ? 'completed' : 'completed_unplaced',
        `result:${input.runId}`,
        result,
        null,
        this.now(),
      )
      return result
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) {
        await this.repository.settleAgentRun(input.runId, 'cancelled', null, null, null, this.now())
        throw new DOMException('Agent run cancelled.', 'AbortError')
      }
      await this.repository.settleAgentRun(
        input.runId,
        'failed',
        null,
        null,
        'execution_failed',
        this.now(),
      )
      throw error
    }
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}
