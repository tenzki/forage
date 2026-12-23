import { createHash } from 'node:crypto'
import { parsePersistedOutcome, type PiTurnOutcome } from './persisted-outcome'
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'
import { withAbortSignal } from '@earendil-works/chord/context'
import {
  AssistantEntry, Harness, MemoryStorage,
  type Conversation, type JsonObject, type Storage,
} from '@earendil-works/pi-durable'
import {
  AgentRuntimeError, isAbortError, runInputSchema,
  type ActivityEvent, type RunInput, type RunThread, type RuntimeTool, type UntrustedSourceMaterial,
} from '@forage/agent-contracts'
import { ActivityMapper } from './activity'
import { CONVERSATION_UNAVAILABLE, type ConversationStore, type ConversationTurn } from './conversation-store'
import { EMIT_OUTLINE_TOOL, type ImageReferences } from './emit-outline'
import { toolRoundLimit } from './limits'
import { composeTaskMessage } from './prompt'
import type { ModelRuntime } from './runtime-auth'
import { VerifiedSources } from './sources'
import { redactValue } from './redaction'
import { redactedModels } from './redacted-models'
import type { PiSessionEvent, ToolDefinition } from './tools'
import { bridgeTurnEvents, type TurnEventBridge } from './turn/events'
import { journaledLifecycle, type LifecycleHook } from './turn/lifecycle'
import { allEntries, captureEntries, openOrRecoverRun } from './turn/recovery'
import { CallDoc, RunDoc, abortError, context } from './turn/state'
import { activityLabels, createTurnExtension, restoreImages, selectTurnTools, type TurnRuntime } from './turn/tools'

export interface PiTurnRequest {
  runId: string
  /** Digest of non-secret environment-specific admission, including tool/configuration snapshots. */
  admissionFingerprint?: string
  executionMode: 'local' | 'server'
  instructions: string[]
  prompt: string
  context: string[]
  invocationOutline?: string[]
  thread?: RunThread
  effectiveToolIds: string[]
  requiredToolIds: string[]
  sources?: UntrustedSourceMaterial[]
}

export function turnRequestFromRunInput(rawInput: RunInput, sources: UntrustedSourceMaterial[] = []): PiTurnRequest {
  const input = runInputSchema.parse(rawInput)
  return {
    runId: input.runId, admissionFingerprint: fingerprintAdmission(input), executionMode: input.executionMode,
    instructions: [input.agent.systemPrompt, input.skill.systemPrompt], prompt: input.prompt, context: input.context,
    ...(input.invocationOutline ? { invocationOutline: input.invocationOutline } : {}),
    ...(input.thread ? { thread: input.thread } : {}),
    effectiveToolIds: input.effectiveToolIds, requiredToolIds: input.skill.requiredToolIds,
    ...(sources.length ? { sources } : {}),
  }
}

export interface TurnToolContext { sources: VerifiedSources }
export interface PiTurnAdapters {
  modelRuntime: ModelRuntime
  model: Model<Api>
  runtimeTools?: readonly RuntimeTool[]
  piTools?: (context: TurnToolContext) => readonly ToolDefinition[]
  images: ImageReferences
  conversation?: ConversationStore
  onActivity?: (event: ActivityEvent) => void
  onDelta?: (text: string) => void
  onSessionEvent?: (event: PiSessionEvent) => void
  /** Resolved at every use, including newly obtained MCP access tokens. */
  secrets?: () => readonly string[]
  /** Fenced server lease check before model requests and external tool effects. */
  assertOwnership?: () => Promise<void>
  beforeRun?: () => Promise<void>
  afterRun?: (outcome: 'completed' | 'failed' | 'cancelled') => Promise<void>
}
export interface PiTurnOptions {
  signal?: AbortSignal
  /** Process shutdown closes the Harness without aborting durable tasks. */
  suspendSignal?: AbortSignal
  maxToolRounds?: number
}
export type { PiTurnOutcome } from './persisted-outcome'

/**
 * Execute or recover an admitted run. Durable owns execution; Forage owns result placement.
 *
 * The turn is assembled from four parts, each in `./turn`: tool and extension construction
 * (`tools`), run open-or-recover (`recovery`), event bridging (`events`) and lifecycle
 * journaling (`lifecycle`). This function only sequences them and settles the outcome.
 */
export async function runPiTurn(request: PiTurnRequest, adapters: PiTurnAdapters, options: PiTurnOptions = {}): Promise<PiTurnOutcome> {
  const signal = options.signal
  const suspendSignal = options.suspendSignal
  if (suspendSignal?.aborted) throw new RunSuspended()
  if (signal?.aborted) throw abortError()
  const followUp = (request.thread?.turn ?? 1) > 1
  if (followUp && !adapters.conversation) throw new AgentRuntimeError('conversation_unavailable', CONVERSATION_UNAVAILABLE)
  const maxRounds = toolRoundLimit(options.maxToolRounds)
  const secrets = adapters.secrets ?? (() => [])
  const clean = <T>(value: T) => redactValue(value, secrets())
  const sources = new VerifiedSources()
  const tools = selectTurnTools(request, adapters, sources)
  const activity = new ActivityMapper(request.runId, adapters.onActivity, activityLabels(tools))
  let opened: ConversationTurn | undefined
  let root: Conversation | undefined
  let events: TurnEventBridge | undefined
  let lifecycle: ((key: LifecycleHook, callback?: () => Promise<void>) => Promise<void>) | undefined
  let aborting: Promise<void> | undefined
  let suspending: Promise<void> | undefined
  const emit = (event: PiSessionEvent) => { if (signal?.aborted) return; activity.handle(event); adapters.onSessionEvent?.(event) }
  const runtime: TurnRuntime = {
    abort: () => {
      if (root && !aborting) aborting = root.abort(context, { background: true }).then(() => undefined)
      void aborting?.catch(() => undefined)
    },
  }
  const abort = runtime.abort
  const suspend = () => {
    if (runtime.harness && !suspending) suspending = runtime.harness.close(context)
    void suspending?.catch(() => undefined)
  }
  const replayOutcome = (outcome: PiTurnOutcome) => {
    if (outcome.type === 'answer') {
      const streamed = events?.streamedAnswer() ?? ''
      const delta = outcome.text.startsWith(streamed) ? outcome.text.slice(streamed.length) : ''
      if (delta) {
        emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } })
        adapters.onDelta?.(delta)
      }
      activity.answered()
    }
    else if (!events?.outlineEmitted()) emit({ type: 'tool_execution_end', toolCallId: `result-${request.runId}`, toolName: EMIT_OUTLINE_TOOL,
      result: { content: [{ type: 'text', text: 'Response ready.' }], details: outcome.outline }, isError: false })
  }
  try {
    const thread = request.thread ?? { callId: request.runId, turn: 1 }
    opened = adapters.conversation ? await adapters.conversation.openTurn(thread)
      : { storage: new MemoryStorage(), close: async () => undefined }
    const storage: Storage = opened.storage
    const promptInput = { ...request, followUp }
    const { registry, durableTools } = createTurnExtension({ tools, promptInput, adapters, sources, clean, maxRounds, runtime })
    const harness = runtime.harness = await Harness.open(storage, {
      models: redactedModels(adapters.modelRuntime, secrets, adapters.assertOwnership), registry,
      settings: {
        extensions: [], toolExecution: 'sequential', retry: { enabled: false },
        stream: { timeoutMs: 120_000, maxRetries: 0 },
        progress: { partialIntervalMs: 100, outputIntervalMs: 100 },
      },
    }, context)
    suspendSignal?.addEventListener('abort', suspend, { once: true })
    if (suspendSignal?.aborted) suspend()

    const key = `${request.runId}:${thread.turn}`
    const recovered = await openOrRecoverRun({
      harness, storage, opened, thread, followUp, key, clean,
      fingerprint: fingerprintAdmission(clean({ request, model: { provider: adapters.model.provider, id: adapters.model.id }, maxRounds })),
      agent: () => ({
        model: { provider: adapters.model.provider, modelId: adapters.model.id }, thinkingLevel: 'low' as const,
        extensions: [registry.snapshot().extension('forage')!], tools: durableTools,
      }),
    })
    if (recovered.status === 'completed') {
      await captureEntries(recovered.root, opened)
      replayOutcome(recovered.outcome)
      return recovered.outcome
    }
    const conversation = root = recovered.root
    let run = recovered.run
    for (const url of run?.sources ?? []) sources.register(url)
    restoreImages(adapters.images, run?.images ?? {})

    lifecycle = journaledLifecycle(harness, conversation.id)
    await lifecycle('startHook', adapters.beforeRun)
    events = await bridgeTurnEvents(harness, conversation.id, { emit, onDelta: adapters.onDelta })
    emit({ type: 'agent_start' })
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    const content = recovered.resumed
      ? 'Continue the admitted task using the completed tool results above. Do not repeat a completed or interrupted external operation.'
      : clean(composeTaskMessage(promptInput))
    const submission = await conversation.submit({ type: 'input', content, requestId: recovered.submissionKey }, context)
    const waitSignal = signal && suspendSignal ? AbortSignal.any([signal, suspendSignal]) : signal ?? suspendSignal
    const settled = await submission.wait(waitSignal ? withAbortSignal(waitSignal, context) : context)
    await conversation.waitForIdle(context)
    await events.stop()
    run = await harness.snapshot(RunDoc, conversation.id, context)
    if (signal?.aborted) throw abortError()
    if (run?.limitReached) throw new AgentRuntimeError('tool_round_limit', `Model exceeded the ${maxRounds}-round tool limit`)
    if (settled.status !== 'done' || settled.type !== 'input') {
      const entries = await allEntries(conversation)
      const error = [...entries].reverse().flatMap((entry) => entry.model ?? []).find((message) => message.role === 'assistant' && message.errorMessage)
      throw new ModelProviderError(error?.role === 'assistant' ? error.errorMessage || 'Model request failed.' : 'Model request failed.')
    }
    let outcome = run?.outcome ? parsePersistedOutcome(run.outcome) : undefined
    if (!outcome) {
      const entry = await conversation.commit((tx) => tx.entry(AssistantEntry, settled.answer), context)
      const message = entry?.model?.find((message) => message.role === 'assistant')
      const text = message?.role === 'assistant' ? assistantText(message) : ''
      if (!followUp && request.executionMode === 'server') throw new AgentRuntimeError('structured_result_required', 'Model did not return a structured result')
      if (!text) throw new AgentRuntimeError('empty_response', 'The agent finished without a response.')
      outcome = { type: 'answer', text }
    }
    await lifecycle('endHook', adapters.afterRun ? () => adapters.afterRun!('completed') : undefined)
    const completed = outcome
    await harness.commit(async (tx) => {
      const runState = await tx.doc(RunDoc, conversation.id)
      runState.outcome = completed as unknown as JsonObject
      runState.completed = true
      const state = await tx.doc(CallDoc)
      state.head = conversation.id
      state.completedTurn = thread.turn
    }, context)
    await captureEntries(conversation, opened)
    replayOutcome(outcome)
    return outcome
  } catch (error) {
    if (suspendSignal?.aborted && !signal?.aborted) throw new RunSuspended()
    if (lifecycle) {
      await lifecycle('endHook', adapters.afterRun ? () => adapters.afterRun!(signal?.aborted || isAbortError(error) ? 'cancelled' : 'failed') : undefined).catch(() => undefined)
    }
    if (signal?.aborted || isAbortError(error)) {
      activity.cancelled()
      throw abortError()
    }
    activity.failed()
    throw error
  } finally {
    signal?.removeEventListener('abort', abort)
    suspendSignal?.removeEventListener('abort', suspend)
    if (aborting) await aborting.catch(() => undefined)
    await events?.stop().catch(() => undefined)
    if (suspending) await suspending
    else if (runtime.harness) await runtime.harness.close(context)
    else await opened?.close()
  }
}

function assistantText(message: AssistantMessage): string {
  return message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('').trim()
}
export class ModelProviderError extends Error {
  constructor(message: string) { super(message); this.name = 'ModelProviderError' }
}

/** Canonical hashing keeps recovery independent of JSON key order and never stores admission secrets. */
export function fingerprintAdmission(value: unknown): string {
  const sorted = (input: unknown): unknown => Array.isArray(input) ? input.map(sorted)
    : input && typeof input === 'object' ? Object.fromEntries(Object.entries(input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => [key, sorted(item)])) : input
  return createHash('sha256').update(JSON.stringify(sorted(value)) ?? 'null').digest('hex')
}

/** Suspension is not a terminal run outcome; the same submission resumes on reopen. */
export class RunSuspended extends Error {
  constructor() { super('Agent execution was suspended for process shutdown.'); this.name = 'RunSuspended' }
}
