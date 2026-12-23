import type { Api, Model } from '@earendil-works/pi-ai'
import type { EmittedOutline, PiSessionEvent, ModelRuntime } from '@forage/pi-runtime'
import { AgentRuntimeError, isAbortError, type StructuredResult } from '@forage/agent-contracts'
import { mcpSecretValues, openMcpTools, type McpAuthorization } from '@forage/mcp-host'
import {
  ExtensionConfigurationStore,
  ExtensionRunWorker,
  acquireManagedRevisionLeases,
  inventoryExtensions,
  runExtensionEndHooks,
  runExtensionStartHooks,
  sanitizeExtensionText,
  sanitizeExtensionValue,
  verifyLocalExtensionSnapshot,
  type ExtensionRuntimeLog,
} from '@forage/extension-host'
import { conversationDirectory, createFileConversationStore, outlineHasImages, runPiTurn, RunSuspended, structuredResultFromOutline } from '@forage/pi-runtime'

import {
  createCustomHttpTool,
  createSearchOutlineTool,
  createWebFetchTool,
  createWebSearchTool,
  type OutlineSnapshotNode,
} from './tools'
import { decodePayload, turnRequest, type RunPayload } from './payload'
import { adaptExtensionTools } from './extension-tools'
import { sidecarExtensionRunWorkerOptions } from './executor-process'

export interface RunCommandDependencies {
  modelRuntime: ModelRuntime
  model: Model<Api>
  /** The model credential, redacted from reported errors. */
  accessToken: string
  /** Pi agent directory; call conversations are stored under it. */
  agentDir: string
  signal: AbortSignal
  suspendSignal?: AbortSignal
  emit: (value: unknown) => void
  mcpAuthorization?: McpAuthorization
}

type ExtensionOutcome = 'completed' | 'failed' | 'cancelled'

/**
 * Run one encoded sidecar payload as a shared Pi turn and report it over the JSONL
 * protocol. Always ends with exactly one `agent_settled` or `process_error` event.
 */
export async function runCommand(encodedPayload: string, dependencies: RunCommandDependencies): Promise<void> {
  const { emit: emitEvent, signal } = dependencies
  // The desktop may terminate this sidecar as soon as it sees a terminal event.
  // Release MCP subprocesses before publishing that event.
  let terminalEvent: unknown
  const emit = (value: unknown) => {
    const type = (value as { type?: string } | null)?.type
    if (type === 'agent_settled' || type === 'process_error') terminalEvent = value
    else emitEvent(value)
  }
  let currentSecrets: string[] = [dependencies.accessToken]
  let releaseExtensions: (() => Promise<void>) | undefined
  let mcp: Awaited<ReturnType<typeof openMcpTools>> | undefined

  try {
    const payload = decodePayload(encodedPayload)
    currentSecrets = currentSecrets.concat(Object.values(payload.extensionSecrets).flatMap((secrets) => Object.values(secrets)))
    currentSecrets.push(...(payload.mcpConnections ?? []).flatMap(({ config }) => mcpSecretValues(config)))
    const knownSecrets = currentSecrets
    const outlineSnapshot = parseOutlineSnapshot(payload.outlineSnapshot)
    const generatedImages = new Map<string, { src: string; prompt: string }>()

    const toolSet = new Set(payload.enabledToolIds)
    const customToolConfigs = payload.customTools.filter((t) => toolSet.has(t.name))
    const admittedExtensions = await openAdmittedExtensions(payload, customToolConfigs.map((tool) => tool.name), knownSecrets, signal)
    const extensions = admittedExtensions.extensions
    releaseExtensions = () => admittedExtensions.release()
    const extensionToolOwners = new Map(extensions.flatMap((extension) => (
      [...extension.tools.keys()].map((toolId) => [toolId, {
        installationId: extension.entry.source.installationId,
        extensionId: extension.entry.manifest!.id,
      }] as const)
    )))
    const snapshottedExtensionTools = new Set(payload.extensionSnapshot?.sources.flatMap((source) => source.toolIds) ?? [])
    const authorizedExtensionTools = new Set([...toolSet].filter((toolId) => snapshottedExtensionTools.has(toolId)))
    const emitLog = (entry: ExtensionRuntimeLog) => emit({
      type: 'extension_log',
      ...entry,
      message: sanitizeExtensionText(entry.message, knownSecrets),
      ...(entry.data === undefined ? {} : { data: sanitizeExtensionValue(entry.data, knownSecrets) }),
    })
    const extensionTools = adaptExtensionTools(extensions, authorizedExtensionTools, {
      images: generatedImages,
      signal,
      onProgress: (installationId, extensionId, toolId, progress) => emit({
        type: 'extension_progress', installationId, extensionId, toolName: toolId, progress,
      }),
      onLog: emitLog,
    })

    const extensionExecution = { signal, onLog: emitLog }

    const forwardSessionEvent = (event: PiSessionEvent) => {
      if (event.type === 'message_update') {
        emit(event)
      } else if (event.type === 'tool_execution_start') {
        emit({
          type: 'tool_execution_start',
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
          ...(extensionToolOwners.get(event.toolName) ?? {}),
        })
      } else if (event.type === 'tool_execution_end') {
        emit({
          type: 'tool_execution_end',
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          result: event.result,
          isError: event.isError,
          ...(extensionToolOwners.get(event.toolName) ?? {}),
        })
      }
    }

    mcp = await openMcpTools(payload.mcpConnections ?? [], payload.enabledToolIds, signal, dependencies.mcpAuthorization ? {
      accessToken: async (id, resource, tokenSignal) => {
        const token = await dependencies.mcpAuthorization!.accessToken(id, resource, tokenSignal)
        currentSecrets.push(token)
        return token
      }, unauthorized: dependencies.mcpAuthorization.unauthorized,
    } : undefined)
    const outcome = await runPiTurn(turnRequest(payload), {
      modelRuntime: dependencies.modelRuntime,
      model: dependencies.model,
      piTools: ({ sources }) => [
        createWebSearchTool(),
        createWebFetchTool(sources),
        createSearchOutlineTool(() => outlineSnapshot),
        ...customToolConfigs.map(createCustomHttpTool),
        ...extensionTools,
      ],
      images: generatedImages,
      secrets: () => currentSecrets,
      ...(extensions.length ? {
        beforeRun: () => runExtensionStartHooks(extensions, payload.runId, extensionExecution),
        afterRun: async (outcome: ExtensionOutcome) => {
          try { await runExtensionEndHooks(extensions, payload.runId, outcome, extensionExecution) }
          catch (error) { process.stderr.write(`[forage-extension] run:end failed: ${sanitizeExtensionText(errorMessage(error), currentSecrets)}\n`) }
        },
      } : {}),
      runtimeTools: mcp.tools,
      conversation: createFileConversationStore(conversationDirectory(dependencies.agentDir)),
      onSessionEvent: forwardSessionEvent,
    }, { signal, suspendSignal: dependencies.suspendSignal })

    emit(outcome.type === 'outline'
      ? { type: 'agent_settled', outcome: 'outline', ...settledResult(outcome.outline) }
      : { type: 'agent_settled', outcome: 'text', text: outcome.text })
  } catch (error) {
    if (error instanceof RunSuspended) return
    if (signal.aborted || isAbortError(error)) {
      emit({ type: 'agent_settled', outcome: 'text' })
    } else if (error instanceof AgentRuntimeError && error.code === 'empty_response') {
      // The desktop retries an empty turn once; Durable retains its tool receipts.
      emit({ type: 'agent_settled', outcome: 'text' })
    } else {
      emit({ type: 'process_error', error: sanitizeExtensionText(errorMessage(error), currentSecrets) })
    }
  } finally {
    await mcp?.close()
    if (releaseExtensions) {
      try { await releaseExtensions() } catch (error) {
        process.stderr.write(`[forage-extension] release failed: ${sanitizeExtensionText(errorMessage(error), currentSecrets)}\n`)
      }
    }
    if (terminalEvent) emitEvent(terminalEvent)
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseOutlineSnapshot(value: string | undefined): OutlineSnapshotNode[] {
  if (!value) return []
  try { return JSON.parse(value) as OutlineSnapshotNode[] } catch { return [] }
}

/**
 * Start one isolated worker per admitted extension and load its entry there. This process holds
 * the model credential and every installation's secrets, so it never imports extension code: each
 * worker is sent only the secrets its own manifest declares and stays warm until the run ends.
 */
async function openAdmittedExtensions(
  payload: RunPayload,
  customToolIds: string[],
  knownSecrets: readonly string[],
  signal: AbortSignal,
): Promise<{ extensions: ExtensionRunWorker[]; release: () => Promise<void> }> {
  if (!payload.extensionSnapshot) return { extensions: [], release: async () => undefined }
  const store = new ExtensionConfigurationStore({ root: process.env.FORAGE_CONFIGURATION_ROOT })
  const configuration = await store.read()
  const catalog = await inventoryExtensions({
    configurationRoot: store.root,
    configuration,
    customHttpToolIds: customToolIds,
  })
  verifyLocalExtensionSnapshot(payload.extensionSnapshot, catalog, configuration)
  const lease = await acquireManagedRevisionLeases(store.root, payload.extensionSnapshot, catalog)
  const workerOptions = sidecarExtensionRunWorkerOptions()
  const opening = payload.extensionSnapshot.sources.map(async (source) => {
    const entry = catalog.entries.find((candidate) => candidate.source.installationId === source.installationId)
    const configured = configuration.sources.find((candidate) => candidate.installationId === source.installationId)
    if (!entry || !configured) throw new Error(`Admitted extension ${source.installationId} is unavailable.`)
    const secrets = payload.extensionSecrets[source.installationId] ?? {}
    for (const setting of entry.manifest?.contributes.settings ?? []) {
      if (setting.type === 'secret' && setting.required && !secrets[setting.key]) {
        throw new Error(`Required secret ${setting.key} is unavailable for extension ${source.extensionId}.`)
      }
    }
    return ExtensionRunWorker.open(workerOptions, { entry, sourceConfiguration: configured }, secrets, {
      signal,
      onStderr: (line) => process.stderr.write(`[forage-extension:${source.extensionId}] ${sanitizeExtensionText(line, knownSecrets)}\n`),
    })
  })
  const opened = await Promise.allSettled(opening)
  const extensions = opened.flatMap((result) => result.status === 'fulfilled' ? [result.value] : [])
  const release = async () => {
    await Promise.allSettled(extensions.map((extension) => extension.close()))
    await lease.release()
  }
  const failed = opened.find((result) => result.status === 'rejected')
  if (failed) {
    await release()
    throw failed.reason
  }
  return { extensions, release }
}

/**
 * The validated structured result of a text-only outline, converted by the same function
 * the server uses. Outlines with generated images carry local image data, which only the
 * desktop can turn into assets, so they settle without a result and the desktop places
 * them from the `emit_outline` tool result as before.
 */
function settledResult(outline: EmittedOutline): { result?: StructuredResult } {
  if (outlineHasImages(outline.nodes)) return {}
  return { result: structuredResultFromOutline(outline) }
}
