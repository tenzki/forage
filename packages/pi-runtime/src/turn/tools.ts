import {
  GenerationTask, ToolTask, createRegistry, defineExtension, defineTool as durableTool, hook, section,
  type EntryId, type Harness, type JsonObject, type Registry, type ToolRegistration,
} from '@earendil-works/pi-durable'
import { createEmitOutlineTool, EMIT_OUTLINE_TOOL, isEmittedOutline, type ImageReferences, type OutlineImage } from '../emit-outline'
import { CALL_LIMIT_MESSAGE, MAX_CALLS_PER_RESPONSE } from '../limits'
import { composeSystemPrompt } from '../prompt'
import { adaptRuntimeTool } from '../runtime-tools'
import type { VerifiedSources } from '../sources'
import { selectEffectiveTools, UNAUTHORIZED_TOOL_MESSAGE } from '../tool-policy'
import type { ToolDefinition } from '../tools'
import type { PiTurnAdapters, PiTurnRequest } from '../run-turn'
import { RunDoc, abortError, type Clean } from './state'

/** The tools this turn may call: authorized environment tools plus the output tool. */
export function selectTurnTools(request: PiTurnRequest, adapters: PiTurnAdapters, sources: VerifiedSources): ToolDefinition[] {
  return selectEffectiveTools({
    tools: [...(adapters.piTools?.({ sources }) ?? []), ...(adapters.runtimeTools ?? []).map((tool) => adaptRuntimeTool(tool, sources))],
    authorizedToolIds: new Set(request.effectiveToolIds), requiredToolIds: request.requiredToolIds,
    outputTool: createEmitOutlineTool(adapters.images, sources),
  })
}

/** MCP tools have opaque names; activity shows the label their provider declared. */
export function activityLabels(tools: readonly ToolDefinition[]): Map<string, string> {
  return new Map(tools.filter((tool) => tool.origin === 'mcp').map((tool) => [tool.name, tool.label]))
}

/** Handles that exist only once the Harness is open; hooks read them when they run. */
export interface TurnRuntime {
  harness?: Harness
  /** Abort the run's conversation in the background. */
  abort: () => void
}

/**
 * The single durable extension a turn installs: its tools (with their declared replay policy),
 * the system prompt, and the hooks enforcing authorization, the round budget and the per-response
 * call limit.
 */
export function createTurnExtension(options: {
  tools: readonly ToolDefinition[]
  promptInput: Parameters<typeof composeSystemPrompt>[0]
  adapters: PiTurnAdapters
  sources: VerifiedSources
  clean: Clean
  maxRounds: number
  runtime: TurnRuntime
}): { registry: Registry; durableTools: ToolRegistration[] } {
  const { tools, adapters, sources, clean, maxRounds, runtime } = options
  const authorized = new Set(tools.map((tool) => tool.name))
  const registry = createRegistry()
  const durableTools: ToolRegistration[] = tools.map((tool) => durableTool({
    name: tool.name, description: tool.description, parameters: tool.parameters,
    // A tool that does not declare its replay policy is never repeated during recovery.
    replay: tool.replay ?? 'unsafe', callers: ['model'],
    execute: async (args, api, callContext) => {
      await adapters.assertOwnership?.()
      const result = clean(await tool.execute(api.callId, args, callContext.abortSignal))
      await api.commit(async (tx) => {
        const state = await tx.doc(RunDoc, api.conversationId)
        state.sources = clean(sources.values())
        state.images = clean(imageSnapshot(adapters.images))
        if (tool.name === EMIT_OUTLINE_TOOL && isEmittedOutline(result.details)) {
          state.outcome = { type: 'outline', outline: result.details } as unknown as JsonObject
        }
      }, callContext)
      return {
        output: result.content, ...(result.details === undefined ? {} : { details: result.details as JsonObject }),
        ...(result.terminate ? { control: { terminate: true as const } } : {}),
      }
    },
  }))
  registry.install(defineExtension({
    name: 'forage', tools: durableTools,
    sections: [section('forage', () => clean(composeSystemPrompt(options.promptInput)), { tag: false })],
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async (input, api, callContext) => {
          await adapters.assertOwnership?.()
          const state = await api.snapshot(RunDoc, api.conversationId, callContext)
          if ((state?.rounds ?? 0) >= maxRounds) {
            await runtime.harness!.commit(async (tx) => { (await tx.doc(RunDoc, api.conversationId)).limitReached = true }, callContext)
            runtime.abort()
            // Abort is asynchronous and joins this invocation. Wait only for its signal, never for the join.
            await new Promise<never>((_, reject) => {
              if (callContext.abortSignal?.aborted) reject(abortError())
              else callContext.abortSignal?.addEventListener('abort', () => reject(abortError()), { once: true })
            })
          }
          return { messages: input.messages.map((message) => message.role === 'toolResult' && !authorized.has(message.toolName)
            ? { ...message, content: [{ type: 'text' as const, text: UNAUTHORIZED_TOOL_MESSAGE }], isError: true } : message) }
        },
        afterResponse: async (message, api, callContext) => {
          if (!message.content.some((part) => part.type === 'toolCall')) return
          await runtime.harness!.commit(async (tx) => {
            const state = await tx.doc(RunDoc, api.conversationId)
            if (!state.counted[String(api.taskId)]) {
              state.counted[String(api.taskId)] = true
              state.rounds += 1
            }
          }, callContext)
        },
      }),
      hook(ToolTask, {
        beforeTool: async (call, api, callContext) => {
          if (!authorized.has(call.name)) return { block: UNAUTHORIZED_TOOL_MESSAGE }
          const task = await runtime.harness!.getTask(api.taskId, callContext)
          const input = task?.input as { assistant?: number } | undefined
          const assistant = input?.assistant
            ? await runtime.harness!.commit((tx) => tx.entry(input.assistant as EntryId), callContext) : undefined
          const message = assistant?.model?.find((message) => message.role === 'assistant')
          const calls = message?.role === 'assistant' ? message.content.filter((part) => part.type === 'toolCall') : []
          if (calls.findIndex((candidate) => candidate.id === call.id) >= MAX_CALLS_PER_RESPONSE) return { block: CALL_LIMIT_MESSAGE }
          return { arguments: clean(call.arguments) as JsonObject }
        },
      }),
    ],
  }))
  return { registry, durableTools }
}

export function imageSnapshot(images: ImageReferences): Record<string, OutlineImage> {
  return images instanceof Map ? Object.fromEntries(images) : images.snapshot?.() ?? {}
}

export function restoreImages(images: ImageReferences, saved: Record<string, OutlineImage>): void {
  if (images instanceof Map) for (const [id, image] of Object.entries(saved)) images.set(id, image)
  else images.restore?.(saved)
}
