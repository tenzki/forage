import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import type { Transaction } from '@tiptap/pm/state'
import {
  applySerializedSteps,
  captureStepBatch,
  createOutlineSchema,
  documentRegionSteps,
  rebaseStepBatches,
  type SerializedStepBatch,
} from '@forage/document'
import {
  canonicalJson,
  parseEventEnvelope,
  sha256Hex,
  type EventEnvelope,
} from '@forage/domain'
import {
  compensationMeta,
  domainMutationMeta,
  isUpdateSuppressed,
  projectionMeta,
  remoteMeta,
} from './transactionMeta'

export interface DocumentEventContext {
  outlineId: string
  actorId: string
  deviceId: string
  baseRevision: number
  nextEventId: () => string
  nextChangeGroupId: () => string
  now?: () => string
  origin?: 'desktop' | 'server' | 'migration'
}

export type { CompensationMetadata, EditorDomainMutation } from './transactionMeta'

/** Raw key for callers that set the metadata themselves; prefer `domainMutationMeta`. */
export const DOMAIN_MUTATION_META = domainMutationMeta.key

export interface CapturedDocumentEvent {
  id: string
  outlineId: string
  actorId: string
  deviceId: string
  type: 'document.steps_applied' | 'document.undo_applied' | 'document.redo_applied'
  eventVersion: 1
  documentVersion: 1
  schemaEpoch: 1
  baseRevision: number
  origin: 'desktop' | 'server' | 'migration'
  occurredAt: string
  changeGroupId: string
  payload: SerializedStepBatch & { targetEventIds?: string[] }
  before: Record<string, unknown>
  after: Record<string, unknown>
}

export type CapturedTrashEvent = Omit<CapturedDocumentEvent, 'type' | 'payload'> & (
  | {
    type: 'trash.entry_added'
    payload: { entry: Record<string, unknown>; document: SerializedStepBatch }
  }
  | {
    type: 'trash.entry_restored'
    payload: { entryId: string; document: SerializedStepBatch }
  }
)

export type CapturedEditorEvent = CapturedDocumentEvent | CapturedTrashEvent

/** Counts full-document hashes, so tests can hold capture to one per transaction. */
export const documentHashMetrics = { computed: 0 }

// A ProseMirror document is immutable and the editor state hands the very same
// node to the next transaction as its `before`. Hashing by node identity
// therefore chains events for free: the document an event leaves behind is
// hashed once, and the next event finds that hash as its starting hash. A
// document that changed without a captured event (a remote projection) is a
// different node and is hashed on first use.
const documentHashes = new WeakMap<ProseMirrorNode, Promise<string>>()

function documentHash(doc: ProseMirrorNode): Promise<string> {
  const cached = documentHashes.get(doc)
  if (cached) return cached
  documentHashMetrics.computed += 1
  const hash = sha256Hex(canonicalJson(doc.toJSON()))
  documentHashes.set(doc, hash)
  hash.catch(() => { documentHashes.delete(doc) })
  return hash
}

interface CapturedDocuments {
  before: ProseMirrorNode
  after: ProseMirrorNode
}

/** The documents behind an event captured here; absent for an event assembled elsewhere. */
const capturedDocuments = new WeakMap<CapturedEditorEvent, CapturedDocuments>()

/**
 * Attach `before` and `after` as lazily serialized properties. Capture itself
 * serializes nothing; the hash at finalization is the only full-document pass.
 */
function withDocuments<Event extends Omit<CapturedEditorEvent, 'before' | 'after'>>(
  event: Event,
  documents: CapturedDocuments,
): Event & Pick<CapturedDocumentEvent, 'before' | 'after'> {
  let before: Record<string, unknown> | undefined
  let after: Record<string, unknown> | undefined
  const captured = Object.defineProperties(event, {
    before: {
      enumerable: true,
      configurable: true,
      get: () => (before ??= documents.before.toJSON() as Record<string, unknown>),
    },
    after: {
      enumerable: true,
      configurable: true,
      get: () => (after ??= documents.after.toJSON() as Record<string, unknown>),
    },
  }) as Event & Pick<CapturedDocumentEvent, 'before' | 'after'>
  capturedDocuments.set(captured as unknown as CapturedEditorEvent, documents)
  return captured
}

export function captureDocumentEvent(
  root: Transaction,
  appendedTransactions: readonly Transaction[],
  context: DocumentEventContext,
): CapturedEditorEvent | null {
  const transactions = [root, ...appendedTransactions]
  if (projectionMeta.get(root) === true) return null
  if (isUpdateSuppressed(root) || remoteMeta.get(root) === true) return null
  const steps = transactions.flatMap((transaction) => transaction.steps)
  if (steps.length === 0 || !transactions.some((transaction) => transaction.docChanged)) return null

  const batch = captureStepBatch(root.before, steps)
  const replayed = applySerializedSteps(root.before, batch.steps)
  // The editor state continues from the last transaction's document; use that
  // node so the next event's `before` is the node hashed here.
  const committed = transactions[transactions.length - 1].doc
  const documents: CapturedDocuments = {
    before: root.before,
    after: replayed.eq(committed) ? committed : replayed,
  }
  const compensation = compensationMeta.get(root)
  const domainMutation = domainMutationMeta.get(root)
  const base: Omit<CapturedDocumentEvent, 'type' | 'payload' | 'before' | 'after'> = {
    id: context.nextEventId(),
    outlineId: context.outlineId,
    actorId: context.actorId,
    deviceId: context.deviceId,
    eventVersion: 1,
    documentVersion: 1,
    schemaEpoch: 1,
    baseRevision: context.baseRevision,
    origin: context.origin ?? 'desktop',
    occurredAt: (context.now ?? (() => new Date().toISOString()))(),
    changeGroupId: context.nextChangeGroupId(),
  }
  if (domainMutation?.type === 'trash.entry_added') {
    return withDocuments({
      ...base,
      type: domainMutation.type,
      payload: {
        entry: domainMutation.entry as unknown as Record<string, unknown>,
        document: batch,
      },
    }, documents)
  }
  if (domainMutation?.type === 'trash.entry_restored') {
    return withDocuments({
      ...base,
      type: domainMutation.type,
      payload: { entryId: domainMutation.entryId, document: batch },
    }, documents)
  }
  return withDocuments({
    ...base,
    type: compensation?.type ?? ('document.steps_applied' as const),
    payload: {
      ...batch,
      ...(compensation ? { targetEventIds: compensation.targetEventIds } : {}),
    },
  }, documents)
}

/**
 * Rebase consecutive captured edits that are not stored yet onto a document that replaces the
 * one they were made in. An edit whose target no longer exists yields null.
 */
export function rebaseCapturedEvents(
  events: readonly CapturedEditorEvent[],
  document: Record<string, unknown>,
): { events: Array<CapturedEditorEvent | null>; document: Record<string, unknown> } {
  if (events.length === 0) return { events: [], document }
  const base = capturedDocuments.get(events[0])?.before ?? createOutlineSchema().nodeFromJSON(events[0].before)
  let before = base.type.schema.nodeFromJSON(document)
  const batches = rebaseStepBatches(
    base,
    events.map((event) => 'document' in event.payload ? event.payload.document : event.payload),
    documentRegionSteps(base, before),
  )
  const rebased = events.map((event, index) => {
    const { doc: after, steps, inverseSteps } = batches[index]
    const documents = { before, after }
    before = after
    if (steps.length === 0) return null
    const envelope = Object.fromEntries(Object.keys(event)
      .filter((key) => key !== 'before' && key !== 'after')
      .map((key) => [key, (event as unknown as Record<string, unknown>)[key]])) as Omit<CapturedEditorEvent, 'before' | 'after'>
    const payload = event.type === 'trash.entry_added'
      ? { entry: currentTrashEntry(event.payload.entry, documents.before), document: { steps, inverseSteps } }
      : event.type === 'trash.entry_restored'
        ? { ...event.payload, document: { steps, inverseSteps } }
        : { ...event.payload, steps, inverseSteps }
    return withDocuments({ ...envelope, payload } as typeof envelope, documents) as CapturedEditorEvent
  })
  return { events: rebased, document: before.toJSON() as Record<string, unknown> }
}

/** A trashed branch keeps the text it had when it left the document, including remote edits. */
function currentTrashEntry(entry: Record<string, unknown>, document: ProseMirrorNode): Record<string, unknown> {
  const nodeId = (entry.node as { attrs?: { nodeId?: unknown } } | undefined)?.attrs?.nodeId
  let current: ProseMirrorNode | null = null
  document.descendants((node) => {
    if (node.type.name === 'listItem' && node.attrs.nodeId === nodeId) current = node
    return current === null
  })
  return current ? { ...entry, node: (current as ProseMirrorNode).toJSON() } : entry
}

export async function finalizeDocumentEvent(
  captured: CapturedEditorEvent,
): Promise<EventEnvelope> {
  const documents = capturedDocuments.get(captured)
  const [beforeHash, afterHash] = await Promise.all(documents
    ? [documentHash(documents.before), documentHash(documents.after)]
    // An event assembled outside captureDocumentEvent only carries serialized documents.
    : [sha256Hex(canonicalJson(captured.before)), sha256Hex(canonicalJson(captured.after))])
  // Copy by key: reading `before` or `after` would serialize the document.
  const envelope: Record<string, unknown> = {}
  for (const key of Object.keys(captured)) {
    if (key !== 'before' && key !== 'after' && key !== 'payload') {
      envelope[key] = (captured as unknown as Record<string, unknown>)[key]
    }
  }
  if (captured.type === 'trash.entry_added' || captured.type === 'trash.entry_restored') {
    return parseEventEnvelope({
      ...envelope,
      payload: {
        ...captured.payload,
        document: { ...captured.payload.document, beforeHash, afterHash },
      },
    })
  }
  return parseEventEnvelope({
    ...envelope,
    payload: {
      ...captured.payload,
      beforeHash,
      afterHash,
    },
  })
}

export async function buildDocumentEvent(
  root: Transaction,
  appendedTransactions: readonly Transaction[],
  context: DocumentEventContext,
): Promise<EventEnvelope | null> {
  const captured = captureDocumentEvent(root, appendedTransactions, context)
  return captured ? finalizeDocumentEvent(captured) : null
}
