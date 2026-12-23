import { AgentRuntimeError } from '@forage/agent-contracts'

import type { EmittedOutline, MaterializedOutline } from './emit-outline'
import type { SourceReference } from './sources'

/** What a finished turn produced. Stored in the run document and replayed on recovery. */
export type PiTurnOutcome = { type: 'outline'; outline: EmittedOutline } | { type: 'answer'; text: string }

const MAX_DEPTH = 32

function corrupt(detail: string): never {
  throw new AgentRuntimeError(
    'corrupt_run_state',
    `The stored outcome of this run is unreadable (${detail}); the run cannot be recovered.`,
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseNode(value: unknown, depth: number): MaterializedOutline {
  if (!isRecord(value) || depth > MAX_DEPTH) corrupt('invalid outline node')
  if (value.type === 'image') {
    const image = value.image
    if (!isRecord(image) || typeof image.src !== 'string' || typeof image.alt !== 'string') corrupt('invalid image node')
    return { type: 'image', image: { src: image.src, alt: image.alt } }
  }
  if (typeof value.text !== 'string') corrupt('invalid text node')
  if (value.children === undefined) return { text: value.text }
  if (!Array.isArray(value.children)) corrupt('invalid node children')
  return { text: value.text, children: value.children.map((child) => parseNode(child, depth + 1)) }
}

function parseSource(value: unknown): SourceReference {
  if (!isRecord(value) || typeof value.url !== 'string' || typeof value.label !== 'string') corrupt('invalid source')
  return { url: value.url, label: value.label }
}

/**
 * Validates an outcome read back from durable storage. Storage is written by this
 * module, but it can be truncated, hand-edited or written by another version, so a
 * recovered outcome is parsed like any other external input instead of cast.
 */
export function parsePersistedOutcome(value: unknown): PiTurnOutcome {
  if (!isRecord(value)) corrupt('not an object')
  if (value.type === 'answer') {
    if (typeof value.text !== 'string') corrupt('answer without text')
    return { type: 'answer', text: value.text }
  }
  if (value.type !== 'outline') corrupt('unknown outcome type')
  const outline = value.outline
  if (!isRecord(outline) || outline.action !== 'emit_outline' || !Array.isArray(outline.nodes) || !Array.isArray(outline.sources)) {
    corrupt('invalid outline')
  }
  return {
    type: 'outline',
    outline: {
      action: 'emit_outline',
      nodes: outline.nodes.map((node) => parseNode(node, 0)),
      sources: outline.sources.map(parseSource),
    },
  }
}
