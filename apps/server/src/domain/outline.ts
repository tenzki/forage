import { canonicalJson, type EventEnvelope, type OutlineState } from '@forage/domain'
import type { queryCanonicalOutline } from '@forage/document'
import { RepositoryError } from '../errors.js'

export type CanonicalOutlineQuery = ReturnType<typeof queryCanonicalOutline>

export function requireLiveCanonicalNode(query: CanonicalOutlineQuery, nodeId: string, kind: 'source' | 'target') {
  const resolution = query.resolve(nodeId)
  if (resolution.state !== 'live') {
    const code = `${kind}_${resolution.state}` as 'source_missing' | 'source_trashed' | 'target_missing' | 'target_trashed'
    throw new RepositoryError(
      code, `The ${kind} node is ${resolution.state}.`,
      resolution.state === 'trashed' ? 'restore_or_choose_another' : 'choose_another',
    )
  }
  return resolution.node
}

/** Every `assetId` a document state or event payload refers to. */
export function referencedAssetIds(value: unknown): string[] {
  const found = new Set<string>()
  const visit = (candidate: unknown): void => {
    if (Array.isArray(candidate)) return candidate.forEach(visit)
    if (!candidate || typeof candidate !== 'object') return
    for (const [key, child] of Object.entries(candidate)) {
      if (key === 'assetId' && typeof child === 'string') found.add(child)
      else visit(child)
    }
  }
  visit(value)
  return [...found]
}

export function requireCompatibleEvent(event: EventEnvelope, documentVersion = 1, schemaEpoch = 1): void {
  if (event.eventVersion !== 1 || event.documentVersion !== documentVersion || event.schemaEpoch !== schemaEpoch) {
    throw new RepositoryError('upgrade_required', 'The event or document version is not supported by this server.')
  }
}

export function sameEventContent(left: EventEnvelope, right: EventEnvelope): boolean {
  const content = (event: EventEnvelope) => canonicalJson({
    id: event.id, outlineId: event.outlineId, actorId: event.actorId, deviceId: event.deviceId,
    type: event.type, eventVersion: event.eventVersion, documentVersion: event.documentVersion,
    schemaEpoch: event.schemaEpoch, origin: event.origin, occurredAt: event.occurredAt,
    changeGroupId: event.changeGroupId, payload: event.payload,
    agentProvenance: event.agentProvenance,
  })
  return content(left) === content(right)
}

interface DocumentNodeJson {
  type?: string
  text?: string
  attrs?: Record<string, unknown>
  content?: DocumentNodeJson[]
}

function paragraphText(node: DocumentNodeJson): string {
  const paragraph = (node.content ?? []).find((child) => child.type === 'paragraph')
  return (paragraph?.content ?? []).map((child) => (typeof child.text === 'string' ? child.text : '')).join('')
}

/**
 * Derives the flat note projection from a document state. Server mode keeps this
 * projection beside the document so the notes API can resolve parents without
 * replaying ProseMirror.
 */
export function noteProjectionsFromState(
  state: OutlineState,
): Array<{ id: string; parentId: string | null; text: string }> {
  const notes: Array<{ id: string; parentId: string | null; text: string }> = []
  const visit = (node: DocumentNodeJson, parentId: string | null): void => {
    const nodeId = node.attrs?.nodeId
    if (node.type === 'listItem' && typeof nodeId === 'string') {
      notes.push({ id: nodeId, parentId, text: paragraphText(node) })
      for (const child of node.content ?? []) visit(child, nodeId)
      return
    }
    for (const child of node.content ?? []) visit(child, parentId)
  }
  visit(state.doc as DocumentNodeJson, null)
  return notes
}

export const NOTE_PROJECTOR_SCHEMA_VERSION = 1
