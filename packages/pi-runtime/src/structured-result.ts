import {
  AgentRuntimeError,
  parseStructuredResult,
  requireStructuredResultV1,
  type StructuredResult,
  type StructuredResultNode,
} from '@forage/agent-contracts'

import type { EmittedOutline, MaterializedOutline } from './emit-outline'

/**
 * The committed result for an emitted outline. Server and sidecar both use this, so
 * the same outline yields the same result and hits the same limits on either side.
 * Image nodes reference their asset by the materialized image source.
 */
export function structuredResultFromOutline(outline: EmittedOutline): StructuredResult {
  try {
    return requireStructuredResultV1(parseStructuredResult({
      version: 1,
      nodes: outline.nodes.map(resultNode),
      sources: outline.sources,
    }))
  } catch {
    throw new AgentRuntimeError('invalid_output', 'The emitted outline is not a valid structured result.')
  }
}

function resultNode(node: MaterializedOutline): StructuredResultNode {
  if ('type' in node) return { type: 'image', assetId: node.image.src, alt: node.image.alt }
  return {
    type: 'text',
    text: node.text,
    ...(node.children?.length ? { children: node.children.map(resultNode) } : {}),
  }
}

/** True when the outline contains an image node at any depth. */
export function outlineHasImages(nodes: readonly MaterializedOutline[]): boolean {
  return nodes.some((node) => 'type' in node || outlineHasImages(node.children ?? []))
}
