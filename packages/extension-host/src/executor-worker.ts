import {
  extensionCatalogEntrySchema,
  extensionExecutorIdSchema,
  extensionToolIdSchema,
  extensionJsonObjectSchema,
  extensionSkillAdmittedPlanSchema,
  extensionSkillContextSnapshotSchema,
  extensionSourceConfigurationSchema,
  runtimeIdSchema,
  type ExtensionCatalogEntry,
  type ExtensionJsonObject,
  type ExtensionSkillAdmittedPlan,
  type ExtensionSkillContextSnapshot,
  type ExtensionSourceConfiguration,
} from '@forage/agent-contracts'
import type {
  ExtensionSkillConfigurationValidation,
  ExtensionSkillPreparedPlan,
  ExtensionSkillResult,
  ExtensionToolInputSchema,
  ExtensionToolResult,
} from '@forage/extension-api'
import { sanitizeExtensionText } from './redaction'
import {
  ExtensionRuntimeError,
  loadForageExtension,
  type ExtensionRuntimeLog,
  type LoadedForageExtension,
} from './runtime'

/**
 * The worker protocol. One worker process serves one extension installation and nothing else.
 *
 * `validate`, `prepare` and `execute` run a skill executor. `load`, `run:start`, `tool` and
 * `run:end` serve an agent run: the worker stays warm between them, so the extension's module
 * state spans the run exactly as it did when it was imported in-process. Requests are JSON, one
 * per line; a `cancel` control line aborts an operation in flight.
 */
export type ExtensionExecutorWorkerOperation = 'validate' | 'prepare' | 'execute' | ExtensionRunWorkerOperation
export type ExtensionRunWorkerOperation = 'load' | 'run:start' | 'tool' | 'run:end'
export type ExtensionRunOutcome = 'completed' | 'failed' | 'cancelled'

interface ExtensionWorkerRequestBase {
  requestId: string
  entry: ExtensionCatalogEntry
  sourceConfiguration: ExtensionSourceConfiguration
}

interface ExtensionExecutorWorkerRequestBase extends ExtensionWorkerRequestBase {
  operation: 'validate' | 'prepare' | 'execute'
  executorId: string
}

/** Run operations always carry the installation's declared secrets, and only those. */
interface ExtensionRunWorkerRequestBase extends ExtensionWorkerRequestBase {
  secrets: Readonly<Record<string, string | undefined>>
}

export type ExtensionRunWorkerRequest =
  | ExtensionRunWorkerRequestBase & { operation: 'load' }
  | ExtensionRunWorkerRequestBase & { operation: 'run:start'; input: { runId: string } }
  | ExtensionRunWorkerRequestBase & { operation: 'tool'; toolId: string; input: { arguments: unknown } }
  | ExtensionRunWorkerRequestBase & {
    operation: 'run:end'
    /** `aborted` hands the hook an already-aborted signal, as a cancelled run did in-process. */
    input: { runId: string; outcome: ExtensionRunOutcome; aborted?: boolean }
  }

export type ExtensionExecutorWorkerRequest =
  | ExtensionExecutorWorkerRequestBase & {
    operation: 'validate'
    input: { configuration: ExtensionJsonObject }
  }
  | ExtensionExecutorWorkerRequestBase & {
    operation: 'prepare'
    input: {
      runId: string
      configuration: ExtensionJsonObject
      context: ExtensionSkillContextSnapshot
    }
  }
  | ExtensionExecutorWorkerRequestBase & {
    operation: 'execute'
    input: {
      runId: string
      configuration: ExtensionJsonObject
      context: ExtensionSkillContextSnapshot
      plan: ExtensionSkillAdmittedPlan
    }
    secrets: Readonly<Record<string, string | undefined>>
  }
  | ExtensionRunWorkerRequest

/** Aborts the operation `targetRequestId` if it is still running. Never answered. */
export interface ExtensionWorkerCancel { operation: 'cancel'; targetRequestId: string }

/** What a loaded extension contributes to a run, without any of its code. */
export interface ExtensionToolDescriptor {
  id: string
  name: string
  description: string
  inputSchema: ExtensionToolInputSchema
}
export interface ExtensionRunWorkerLoadResult {
  tools: ExtensionToolDescriptor[]
  hooks: Array<'run:start' | 'run:end'>
}

export type ExtensionExecutorWorkerEvent =
  | { requestId: string; type: 'log'; value: ExtensionRuntimeLog }
  | { requestId: string; type: 'progress'; value: unknown }
  | {
    requestId: string
    type: 'result'
    operation: 'validate'
    value: ExtensionSkillConfigurationValidation
  }
  | {
    requestId: string
    type: 'result'
    operation: 'prepare'
    value: ExtensionSkillPreparedPlan
  }
  | {
    requestId: string
    type: 'result'
    operation: 'execute'
    value: ExtensionSkillResult
  }
  | { requestId: string; type: 'result'; operation: 'load'; value: ExtensionRunWorkerLoadResult }
  | { requestId: string; type: 'result'; operation: 'tool'; value: ExtensionToolResult }
  | { requestId: string; type: 'result'; operation: 'run:start' | 'run:end'; value: null }
  | { requestId: string; type: 'error'; code: string; message: string }

const RUN_OUTCOMES: readonly ExtensionRunOutcome[] = ['completed', 'failed', 'cancelled']

export function parseExtensionWorkerCancel(value: unknown): ExtensionWorkerCancel | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const request = value as Record<string, unknown>
  if (request.operation !== 'cancel') return undefined
  return { operation: 'cancel', targetRequestId: runtimeIdSchema.parse(request.targetRequestId) }
}

export function parseExtensionExecutorWorkerRequest(value: unknown): ExtensionExecutorWorkerRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Executor worker request must be an object.')
  const request = value as Record<string, unknown>
  const requestId = runtimeIdSchema.parse(request.requestId)
  const operation = request.operation
  const entry = extensionCatalogEntrySchema.parse(request.entry)
  const sourceConfiguration = extensionSourceConfigurationSchema.parse(request.sourceConfiguration)
  if (operation === 'load' || operation === 'run:start' || operation === 'tool' || operation === 'run:end') {
    const base = { requestId, entry, sourceConfiguration, secrets: parseSecrets(request.secrets) }
    if (operation === 'load') return { ...base, operation }
    const input = parseObject(request.input, 'Executor worker input must be an object.')
    if (operation === 'tool') {
      return { ...base, operation, toolId: extensionToolIdSchema.parse(request.toolId), input: { arguments: input.arguments } }
    }
    const runId = runtimeIdSchema.parse(input.runId)
    if (operation === 'run:start') return { ...base, operation, input: { runId } }
    if (!RUN_OUTCOMES.includes(input.outcome as ExtensionRunOutcome)) throw new Error('Run end outcome is invalid.')
    return { ...base, operation, input: { runId, outcome: input.outcome as ExtensionRunOutcome, aborted: input.aborted === true } }
  }
  if (operation !== 'validate' && operation !== 'prepare' && operation !== 'execute') {
    throw new Error('Executor worker request has an unsupported operation.')
  }
  const executorId = extensionExecutorIdSchema.parse(request.executorId)
  const input = parseObject(request.input, 'Executor worker input must be an object.')
  const configuration = extensionJsonObjectSchema.parse(input.configuration)
  if (operation === 'validate') {
    return { requestId, operation, entry, sourceConfiguration, executorId, input: { configuration } }
  }
  const runId = runtimeIdSchema.parse(input.runId)
  const context = extensionSkillContextSnapshotSchema.parse(input.context)
  if (operation === 'prepare') {
    return { requestId, operation, entry, sourceConfiguration, executorId, input: { runId, configuration, context } }
  }
  const plan = extensionSkillAdmittedPlanSchema.parse(input.plan)
  return {
    requestId,
    operation,
    entry,
    sourceConfiguration,
    executorId,
    input: { runId, configuration, context, plan },
    secrets: parseSecrets(request.secrets),
  }
}

function parseObject(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message)
  return value as Record<string, unknown>
}

function parseSecrets(value: unknown): Record<string, string | undefined> {
  const raw = parseObject(value, 'Executor execution secrets must be an object.')
  return Object.fromEntries(Object.entries(raw).map(([key, secret]) => {
    if (typeof secret !== 'string' && secret !== undefined) throw new Error('Executor secrets must be strings.')
    return [key, secret]
  }))
}

export interface ExtensionWorkerSession {
  /** Run one request or apply one `cancel` control line. Rejects only for a request that cannot be parsed. */
  handle(rawRequest: unknown): Promise<void>
  /** Abort every operation in flight. */
  abortAll(reason?: Error): void
  /** Resolves once no operation is in flight. */
  idle(): Promise<void>
}

/**
 * The worker side of the protocol. The extension entry is imported once, on the first request,
 * and reused: a session serves a single installation at a single revision and refuses any other.
 */
export function createExtensionWorkerSession(emit: (event: ExtensionExecutorWorkerEvent) => void): ExtensionWorkerSession {
  const controllers = new Map<string, AbortController>()
  const secretValues = new Set<string>()
  const idleWaiters: Array<() => void> = []
  let loaded: { key: string; extension: Promise<LoadedForageExtension> } | undefined

  const load = (request: ExtensionExecutorWorkerRequest): Promise<LoadedForageExtension> => {
    const key = `${request.entry.source.installationId}:${request.entry.provenance?.entryDigest ?? ''}`
    if (loaded && loaded.key !== key) {
      throw new ExtensionRuntimeError('executor_worker_scope', 'An extension worker serves exactly one installation and revision.')
    }
    loaded ??= {
      key,
      extension: loadForageExtension(request.entry, {
        configuration: request.sourceConfiguration,
        cacheKey: request.entry.provenance?.entryDigest,
        stderr: (line) => process.stderr.write(`${sanitizeExtensionText(line, [...secretValues])}\n`),
      }),
    }
    return loaded.extension
  }

  return {
    async handle(rawRequest) {
      let request: ExtensionExecutorWorkerRequest
      try {
        const cancel = parseExtensionWorkerCancel(rawRequest)
        if (cancel) {
          controllers.get(cancel.targetRequestId)?.abort(new Error('Extension operation was cancelled.'))
          return
        }
        request = parseExtensionExecutorWorkerRequest(rawRequest)
      } catch (error) {
        throw new ExtensionRuntimeError('invalid_executor_worker_request', boundedMessage(error))
      }
      const { requestId } = request
      const secrets = 'secrets' in request ? request.secrets : {}
      for (const value of Object.values(secrets)) if (value) secretValues.add(value)
      const controller = new AbortController()
      controllers.set(requestId, controller)
      const options = {
        signal: controller.signal,
        ...('secrets' in request ? { secrets } : {}),
        onLog: (value: ExtensionRuntimeLog) => emit({ requestId, type: 'log', value }),
        onProgress: (value: unknown) => emit({ requestId, type: 'progress', value }),
      }
      try {
        const extension = await load(request)
        if (request.operation === 'validate') {
          const value = await extension.validateExecutorConfiguration(request.executorId, request.input, options)
          emit({ requestId, type: 'result', operation: request.operation, value })
        } else if (request.operation === 'prepare') {
          const value = await extension.prepareExecutor(request.executorId, request.input, options)
          emit({ requestId, type: 'result', operation: request.operation, value })
        } else if (request.operation === 'execute') {
          const value = await extension.executeExecutor(request.executorId, request.input, options)
          emit({ requestId, type: 'result', operation: request.operation, value })
        } else if (request.operation === 'load') {
          emit({ requestId, type: 'result', operation: request.operation, value: {
            tools: [...extension.tools.values()].map(({ id, name, description, inputSchema }) => ({ id, name, description, inputSchema })),
            hooks: [...extension.hookNames],
          } })
        } else if (request.operation === 'tool') {
          const value = await extension.executeTool(request.toolId, request.input.arguments, options)
          emit({ requestId, type: 'result', operation: request.operation, value })
        } else if (request.operation === 'run:start') {
          await extension.runStart(request.input.runId, options)
          emit({ requestId, type: 'result', operation: request.operation, value: null })
        } else {
          if (request.input.aborted) controller.abort(new Error('Agent run cancelled.'))
          await extension.runEnd(request.input.runId, request.input.outcome, options)
          emit({ requestId, type: 'result', operation: request.operation, value: null })
        }
      } catch (error) {
        emit({
          requestId,
          type: 'error',
          code: error instanceof ExtensionRuntimeError ? error.code : 'executor_worker_failed',
          message: sanitizeExtensionText(boundedMessage(error), [...secretValues]),
        })
      } finally {
        controllers.delete(requestId)
        if (!controllers.size) for (const resolve of idleWaiters.splice(0)) resolve()
      }
    },
    abortAll(reason = new Error('Executor worker cancelled.')) {
      for (const controller of controllers.values()) controller.abort(reason)
    },
    idle() {
      return controllers.size ? new Promise((resolve) => { idleWaiters.push(resolve) }) : Promise.resolve()
    },
  }
}

/** Run a single request to completion. Kept for hosts that start one worker per operation. */
export async function runExtensionExecutorWorkerRequest(
  rawRequest: unknown,
  signal: AbortSignal,
  emit: (event: ExtensionExecutorWorkerEvent) => void,
): Promise<void> {
  const session = createExtensionWorkerSession(emit)
  const abort = () => session.abortAll(signal.reason instanceof Error ? signal.reason : undefined)
  signal.addEventListener('abort', abort, { once: true })
  try {
    const running = session.handle(rawRequest)
    if (signal.aborted) abort()
    await running
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

function boundedMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 2_000) || 'Extension executor worker failed.'
}
