import {
  activityEventSchema,
  MAX_ANSWER_CHARS,
  parseLocalRunResult,
  parseStructuredResult,
  type ActivityEvent as RuntimeActivityEvent,
  type RunInput,
  type McpRunConnection,
  type StructuredResultNode,
} from '@forage/agent-contracts'
import type { CodexAuthConfig } from './client'
import { generateWithPi, type PiGenerateOptions, type PiOutlineNode, type PiSourceReference } from './piGeneration'
import type { LocalRuntimeRunner } from './localExecutor'
import { NativeAssetRepository } from '../persistence/assetStore'
import type { GeneratedAssetIngestor } from './insertIntoEditor'

type PiGenerate = typeof generateWithPi

export interface PiLocalRunnerDependencies {
  resolveCredential: (reference: string) => Promise<CodexAuthConfig>
  generate?: PiGenerate
  assets?: GeneratedAssetIngestor
  resolveExtensionSecrets?: (snapshot: NonNullable<RunInput['localExtensionSnapshot']>) => Promise<Record<string, Record<string, string>>>
  resolveMcpConnections?: (snapshot: NonNullable<RunInput['mcpSnapshot']>) => Promise<McpRunConnection[]>
}

export function createPiLocalRunner(dependencies: PiLocalRunnerDependencies): LocalRuntimeRunner {
  const generate = dependencies.generate ?? generateWithPi
  const assets = dependencies.assets ?? new NativeAssetRepository()
  return async (input, options) => {
    let sequence = 0
    let outline: PiOutlineNode[] | null = null
    let sources: PiSourceReference[] = []
    let text = ''
    const activityWrites: Promise<void>[] = []
    const auth = await dependencies.resolveCredential(input.credentialRef)
    if (input.mcpSnapshot?.length && !dependencies.resolveMcpConnections) throw new Error('MCP connection resolution is unavailable.')
    const mcpConnections = input.mcpSnapshot?.length
      ? await dependencies.resolveMcpConnections!(input.mcpSnapshot) : undefined
    const extensionSecrets = input.localExtensionSnapshot && dependencies.resolveExtensionSecrets
      ? await dependencies.resolveExtensionSecrets(input.localExtensionSnapshot)
      : undefined
    const activity = async (event: Parameters<NonNullable<PiGenerateOptions['onActivity']>>[0]): Promise<void> => {
      sequence += 1
      const phase = event.phase
      const kind = ['thinking', 'tool', 'output', 'error'].includes(event.kind) ? event.kind : 'status'
      const status = phase === 'start' ? 'running'
        : phase === 'complete' ? 'success'
          : phase === 'cancelled' ? 'cancelled' : 'error'
      const runtimeEvent: RuntimeActivityEvent = activityEventSchema.parse({
        id: safeId(event.id, sequence),
        sequence,
        ...(event.callId ? { callId: safeId(event.callId, sequence) } : {}),
        phase,
        kind,
        label: event.label.slice(0, 200),
        ...(event.detail ? { detail: event.detail.slice(0, 2_000) } : {}),
        status,
        ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
      })
      await options.onActivity(runtimeEvent)
    }
    const finalText = await generate({ ...auth, modelId: input.agent.modelId || auth.modelId }, {
      runId: input.runId,
      skill: input.skill,
      agent: input.agent,
      prompt: input.prompt,
      context: input.context,
      enabledToolIds: input.effectiveToolIds,
      customTools: input.customTools ?? [],
      outlineSnapshot: input.outlineSnapshot,
      extensionSnapshot: input.localExtensionSnapshot,
      extensionSecrets,
      mcpConnections,
      ...(input.thread ? { thread: input.thread } : {}),
      ...(input.invocationOutline ? { invocationOutline: input.invocationOutline } : {}),
    }, {
      signal: options.signal,
      onDelta: (nextText) => {
        text = nextText
        options.onDelta?.(nextText)
      },
      onOutline: async (nodes, verifiedSources) => {
        outline = nodes
        sources = verifiedSources
      },
      onActivity: (event) => { activityWrites.push(activity(event)) },
    })
    await Promise.all(activityWrites)
    if (options.signal.aborted) throw new DOMException('Agent run cancelled.', 'AbortError')
    // A reply that ends without an outline answers inline; it never becomes bullets.
    if (!outline && (input.thread?.turn ?? 1) > 1) {
      return parseLocalRunResult({ version: 1, type: 'answer', text: answerText(text || finalText) })
    }
    if (!outline) return parseStructuredResult({ version: 1, nodes: textNodes(text || finalText), sources: [] })
    return parseStructuredResult({ version: 1, nodes: await materializeNodes(outline, assets), sources })
  }
}

function answerText(text: string): string {
  const trimmed = text.trim()
  return trimmed.length > MAX_ANSWER_CHARS ? `${trimmed.slice(0, MAX_ANSWER_CHARS - 1).trimEnd()}…` : trimmed
}

function textNodes(text: string): StructuredResultNode[] {
  return text.split('\n').map((line) => line.trim()).filter(Boolean)
    .map((line) => ({ type: 'text', text: line }))
}

async function materializeNodes(
  nodes: PiOutlineNode[],
  assets: GeneratedAssetIngestor,
): Promise<StructuredResultNode[]> {
  return Promise.all(nodes.map(async (node): Promise<StructuredResultNode> => {
    if ('image' in node) {
      const image = await assets.ingestGeneratedImage(node.image)
      return { type: 'image', assetId: image.assetId, alt: image.alt }
    }
    const children = node.children?.length ? await materializeNodes(node.children, assets) : undefined
    return { type: 'text', text: node.text, ...(children?.length ? { children } : {}) }
  }))
}

function safeId(value: string, fallback: number): string {
  const safe = value.trim().replace(/[^A-Za-z0-9._:-]/g, '-').slice(0, 128)
  return safe && /^[A-Za-z0-9]/.test(safe) ? safe : `activity-${fallback}`
}
