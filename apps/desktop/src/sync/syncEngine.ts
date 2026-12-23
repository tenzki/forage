import { hasErrorCode, invoke, NativeCommandError } from '../native/invoke'
import {
  canonicalJson,
  parseEventEnvelope,
  sha256Hex,
  replayOutlineEvents,
  reduceOutlineEvent,
  type EventEnvelope,
  type OutlineState,
} from '@forage/domain'
import {
  captureStepBatch,
  createReplayOutlineSchema,
  documentRegionSteps,
  repairSystemNodes,
  rebaseSerializedSteps,
  type SerializedStepBatch,
} from '@forage/document'
import {
  checkpointBootstrapResponseSchema,
  pullEventsResponseSchema,
  pushEventsResponseSchema,
  serverStatusSchema,
  type ServerStatus,
} from '@forage/protocol'
import type {
  RebaseCommit,
  ReplayInput,
  StoredCheckpoint,
  StoredEventRecord,
} from '../persistence/eventStore'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { EditorState } from '@tiptap/pm/state'

export type SyncState =
  | { kind: 'local-only' }
  | { kind: 'offline' }
  | { kind: 'connecting' }
  | { kind: 'syncing' }
  | { kind: 'up-to-date'; revision: number }
  | { kind: 'conflict'; message: string; eventIds: string[] }
  | { kind: 'authentication-required' }
  | { kind: 'upgrade-required'; message: string }
  | { kind: 'server-unavailable'; message: string }

export interface SyncRepository {
  storageMode(): Promise<'local' | 'server'>
  loadReplayInput(outlineId: string): Promise<ReplayInput | null>
  eventsAfter(outlineId: string, localSequence: number): Promise<StoredEventRecord[]>
  commitRebase(outlineId: string, commit: RebaseCommit): Promise<void>
  saveCheckpoint(checkpoint: StoredCheckpoint): Promise<void>
  append(event: unknown): Promise<number>
  pending(outlineId: string, limit?: number): Promise<StoredEventRecord[]>
  acknowledge(outlineId: string, acknowledgements: Array<[string, number]>): Promise<void>
  supersede(eventId: string, replacementId: string): Promise<void>
  syncState(outlineId: string): Promise<{ lastAckedRevision: number; lastPulledRevision: number }>
  recordPulled(outlineId: string, revision: number): Promise<void>
}

export interface SyncTransport {
  status(): Promise<ServerStatus>
  /** The server's current outline, optionally with its images stored on this device. */
  checkpoint(withAssets?: boolean): Promise<unknown>
  pull(afterRevision: number, limit?: number): Promise<{
    events: EventEnvelope[]; currentRevision: number; nextAfterRevision: number | null
  }>
  push(baseRevision: number, events: EventEnvelope[]): Promise<
    | { status: 'accepted'; acknowledgements: Array<{ eventId: string; revision: number }>; currentRevision: number }
    | { status: 'rebase_required'; currentRevision: number; pullAfterRevision: number }
  >
}

/** The protocol accepts at most this many events in one push. */
const PUSH_PAGE_SIZE = 100
/** The native store returns at most this many pending events in one call. */
const PENDING_READ_LIMIT = 1_000
/** Consecutive rebases before giving up until the next synchronization. */
const MAX_REBASES = 5

/** The outline stream protocol version this client speaks. */
export const STREAM_VERSION = 1

/**
 * A contiguous run of authoritative events delivered over the server stream.
 * `fromRevision` is the revision the batch follows, not its first event.
 */
export interface StreamedBatch {
  outlineId: string
  fromRevision: number
  toRevision: number
  events: EventEnvelope[]
}

export class NativeSyncTransport implements SyncTransport {
  async status(): Promise<ServerStatus> {
    return serverStatusSchema.parse(await invoke('server_test_connection'))
  }
  async checkpoint(withAssets = false): Promise<unknown> {
    return withAssets ? invoke('server_checkpoint', { withAssets }) : invoke('server_checkpoint')
  }
  async pull(afterRevision: number, limit = 100) {
    return pullEventsResponseSchema.parse(await invoke('server_pull_events', { afterRevision, limit }))
  }
  async push(baseRevision: number, events: EventEnvelope[]) {
    return pushEventsResponseSchema.parse(await invoke('server_push_events', { baseRevision, events }))
  }
}

function outlineStateFromCheckpoint(value: Record<string, unknown>): OutlineState {
  if (!value.doc || typeof value.doc !== 'object' || Array.isArray(value.doc)
    || !Array.isArray(value.trash) || !Array.isArray(value.shortcuts)
    || typeof value.schemaEpoch !== 'number') {
    throw new Error('Server checkpoint contains an invalid outline projection.')
  }
  return {
    doc: value.doc as Record<string, unknown>,
    trash: value.trash as Record<string, unknown>[],
    shortcuts: value.shortcuts as Record<string, unknown>[],
    schemaEpoch: value.schemaEpoch,
  }
}

/** Stores the server's current outline as this device's starting point for it. */
async function storeServerOutline(
  repository: Pick<SyncRepository, 'saveCheckpoint'>,
  transport: Pick<SyncTransport, 'checkpoint'>,
): Promise<{ stored: StoredCheckpoint; state: OutlineState }> {
  const { checkpoint } = checkpointBootstrapResponseSchema.parse(await transport.checkpoint(true))
  const state = outlineStateFromCheckpoint(checkpoint.state)
  if (await sha256Hex(canonicalJson(state)) !== checkpoint.integrityHash) {
    throw new Error('Server checkpoint integrity verification failed.')
  }
  const stateJson = JSON.stringify(checkpoint.state)
  const stored: StoredCheckpoint = {
    id: checkpoint.id, outlineId: checkpoint.outlineId,
    documentVersion: checkpoint.documentVersion, schemaEpoch: checkpoint.schemaEpoch,
    localSequence: 0, serverRevision: checkpoint.revision, stateJson,
    integrityHash: await sha256Hex(stateJson), createdAt: new Date().toISOString(),
  }
  await repository.saveCheckpoint(stored)
  return { stored, state }
}

/**
 * Makes sure this device holds a copy of the connected server's outline before it switches
 * to it, so that the next start does not depend on the network.
 */
export async function loadServerOutline(
  repository: Pick<SyncRepository, 'loadReplayInput' | 'saveCheckpoint'>,
  transport: Pick<SyncTransport, 'checkpoint'>,
  outlineId: string,
): Promise<void> {
  if (!await repository.loadReplayInput(outlineId)) await storeServerOutline(repository, transport)
}

export class DesktopSyncEngine {
  state: SyncState = { kind: 'offline' }
  historyInvalidated = false
  appliedEvents: EventEnvelope[] = []
  /**
   * Whether the stored outline changed beneath the editor. It can be true in any final state:
   * remote events stay stored when a later request fails.
   */
  outlineChanged = false
  /**
   * Whether the server offers an outline stream this client understands, or
   * `null` when no synchronization has reached the status endpoint yet.
   */
  streamSupported: boolean | null = null

  constructor(
    private readonly repository: SyncRepository,
    private readonly transport: SyncTransport,
    private readonly onState: (state: SyncState) => void = () => undefined,
    private readonly clientVersion = '0.1.0',
  ) {}

  async sync(streamed?: StreamedBatch): Promise<void> {
    this.historyInvalidated = false
    this.appliedEvents = []
    this.outlineChanged = false
    if (await this.repository.storageMode() === 'local') {
      this.transition({ kind: 'local-only' })
      return
    }
    try {
      if (streamed && await this.ingestStreamed(streamed)) return
      this.transition({ kind: 'connecting' })
      const status = await this.transport.status()
      this.streamSupported = (status.streamVersions ?? []).includes(STREAM_VERSION)
      if (!status.apiVersions.includes(1) || status.documentSchemaVersion !== 1 || compareVersions(this.clientVersion, status.minimumClientVersion) < 0) {
        this.transition({ kind: 'upgrade-required', message: 'This server requires a newer Forage client.' })
        return
      }
      if (!status.agentOriginVersions.includes(1) || compareVersions(this.clientVersion, status.minimumAgentClientVersion) < 0) {
        this.transition({ kind: 'upgrade-required', message: 'This server requires a newer client for agent-generated outline events.' })
        return
      }
      this.transition({ kind: 'syncing' })
      const bootstrap = checkpointBootstrapResponseSchema.parse(await this.transport.checkpoint()).checkpoint
      const outlineId = bootstrap.outlineId
      let replay = await this.repository.loadReplayInput(outlineId)
      let revision = 0
      if (!replay) {
        const { stored: storedCheckpoint, state: bootstrapState } = await storeServerOutline(this.repository, this.transport)
        revision = storedCheckpoint.serverRevision
        replay = await this.repository.loadReplayInput(outlineId) ?? {
          checkpoint: storedCheckpoint,
          state: bootstrapState,
          events: [],
        }
      } else {
        revision = Math.max(replay.checkpoint.serverRevision, ...replay.events.map((event) => event.revision ?? 0))
      }

      const outbox = await this.readOutbox(outlineId)
      if (outbox.length > 0) {
        const pushed = await this.pushOutbox(outlineId, revision, outbox)
        if (pushed === null) return
        revision = pushed.serverAhead ? await this.pullAll(outlineId, pushed.revision) : pushed.revision
      } else {
        revision = await this.pullAll(outlineId, revision, replay)
      }
      this.transition({ kind: 'up-to-date', revision })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (hasErrorCode(error, 'authentication_required')) this.transition({ kind: 'authentication-required' })
      else if (hasErrorCode(error, 'upgrade_required')) this.transition({ kind: 'upgrade-required', message })
      else this.transition({ kind: 'server-unavailable', message })
    }
  }

  /**
   * Applies stream-delivered events without contacting the server.
   *
   * Returns false when the batch cannot be trusted to stand alone - a gap, an
   * unsynchronized local edit, or a missing checkpoint - leaving the caller to
   * run a full synchronization instead.
   */
  private async ingestStreamed(batch: StreamedBatch): Promise<boolean> {
    if (batch.events.length === 0) return false
    const pending = await this.repository.pending(batch.outlineId, 1)
    if (pending.length > 0) return false
    const replay = await this.repository.loadReplayInput(batch.outlineId)
    if (!replay) return false
    const localRevision = Math.max(
      replay.checkpoint.serverRevision,
      ...replay.events.map((event) => event.revision ?? 0),
    )
    if (batch.fromRevision !== localRevision) return false
    this.transition({ kind: 'syncing' })
    const projected = replayOutlineEvents(replay.state, replay.events)
    const applied = await this.applyRemoteEvents(batch.outlineId, localRevision, projected, batch.events)
    this.transition({ kind: 'up-to-date', revision: Math.max(applied.cursor, batch.toRevision) })
    return true
  }

  /** The single validate, project, and persist path for authoritative remote events. */
  private async applyRemoteEvents(
    outlineId: string,
    after: number,
    state: OutlineState,
    events: EventEnvelope[],
  ): Promise<{ cursor: number; projected: OutlineState }> {
    let cursor = after
    let projected = state
    for (const event of events) {
      const parsed = parseEventEnvelope(event)
      requireSupportedAgentEvent(parsed)
      projected = reduceOutlineEvent(projected, parsed)
      await this.repository.append(parsed)
      this.appliedEvents.push(parsed)
      this.outlineChanged = true
      if (invalidatesDocumentHistory(parsed)) this.historyInvalidated = true
      cursor = Math.max(cursor, parsed.revision ?? cursor)
    }
    await this.repository.recordPulled(outlineId, cursor)
    return { cursor, projected }
  }

  private async pullAll(outlineId: string, after: number, replayInput?: ReplayInput): Promise<number> {
    let cursor = after
    const replay = replayInput ?? await this.repository.loadReplayInput(outlineId)
    if (!replay) throw new Error('A local checkpoint is required before pulling events.')
    let projected = replayOutlineEvents(replay.state, replay.events)
    for (;;) {
      const page = await this.transport.pull(cursor, 100)
      const applied = await this.applyRemoteEvents(outlineId, cursor, projected, page.events)
      cursor = applied.cursor
      projected = applied.projected
      if (page.nextAfterRevision === null) return Math.max(cursor, page.currentRevision)
      cursor = page.nextAfterRevision
    }
  }

  /** Every event the server has not acknowledged, in order. */
  private async readOutbox(outlineId: string): Promise<EventEnvelope[]> {
    let records = await this.repository.pending(outlineId, PENDING_READ_LIMIT)
    if (records.length >= PENDING_READ_LIMIT) {
      records = (await this.repository.eventsAfter(outlineId, records[0].localSequence - 1))
        .filter((record) => record.status === 'pending' && !record.supersededBy)
    }
    return records.map((record) => parseEventEnvelope(record.envelope))
  }

  /**
   * Push the outbox in pages, rebasing what remains whenever the server is ahead. Returns the
   * last revision known locally, or null when a conflict stopped the push.
   */
  private async pushOutbox(
    outlineId: string,
    baseRevision: number,
    events: EventEnvelope[],
  ): Promise<{ revision: number; serverAhead: boolean } | null> {
    let outbox = events
    let revision = baseRevision
    let serverRevision = baseRevision
    let rebases = 0
    while (outbox.length > 0) {
      const page = outbox.slice(0, PUSH_PAGE_SIZE)
      const response = await this.transport.push(revision, page)
      if (response.status === 'accepted') {
        await this.repository.acknowledge(
          outlineId,
          response.acknowledgements.map((item) => [item.eventId, item.revision]),
        )
        // A retried page is acknowledged at its original revisions, which may precede changes
        // this device has not pulled.
        revision = Math.max(revision, ...response.acknowledgements.map((item) => item.revision))
        serverRevision = response.currentRevision
        outbox = outbox.slice(page.length)
        continue
      }
      if (response.currentRevision < revision) {
        throw new Error('The outline on this server is older than the one this device last synchronized with.')
      }
      rebases += 1
      if (rebases > MAX_REBASES) throw new Error('The server kept changing during synchronization.')
      const rebased = await this.rebaseOutbox(outlineId, outbox, response)
      if (!rebased) return null
      outbox = rebased.outbox
      revision = rebased.revision
      serverRevision = Math.max(serverRevision, revision)
    }
    return { revision, serverAhead: serverRevision > revision }
  }

  /**
   * Rebase the entire outbox over the server's changes and store the outcome in one
   * transaction before anything is pushed. Rebasing only part of it would leave later events
   * built on a document that no longer exists, and pushing first would lose the replacement
   * ids with the response, so that a retry applied the edits again.
   */
  private async rebaseOutbox(
    outlineId: string,
    outbox: EventEnvelope[],
    response: { currentRevision: number; pullAfterRevision: number },
  ): Promise<{ outbox: EventEnvelope[]; revision: number } | null> {
    const replayBeforeRemote = await this.repository.loadReplayInput(outlineId)
    if (!replayBeforeRemote) throw new Error('A local checkpoint is required before rebase.')
    const [firstPending] = await this.repository.pending(outlineId, 1)
    if (firstPending && firstPending.localSequence <= replayBeforeRemote.checkpoint.localSequence) {
      this.transition({
        kind: 'conflict',
        message: 'Edits made while this device was disconnected cannot be combined with the changes on the server. They are still saved on this device.',
        eventIds: outbox.map((event) => event.id),
      })
      return null
    }
    const outboxIds = new Set(outbox.map((event) => event.id))
    let baseState = replayOutlineEvents(
      replayBeforeRemote.state,
      replayBeforeRemote.events.filter((event) => !outboxIds.has(event.id)),
    )
    const missingEvents: EventEnvelope[] = []
    const acknowledgements: Array<[string, number]> = []
    let pending = outbox
    let validatedRemoteState = baseState
    let cursor = response.pullAfterRevision
    let replacementBase = response.currentRevision
    for (;;) {
      const page = await this.transport.pull(cursor, 100)
      for (const event of page.events) {
        const parsed = parseEventEnvelope(event)
        requireSupportedAgentEvent(parsed)
        validatedRemoteState = reduceOutlineEvent(validatedRemoteState, parsed)
        cursor = Math.max(cursor, parsed.revision ?? cursor)
        if (!outboxIds.has(parsed.id)) {
          missingEvents.push(parsed)
          continue
        }
        // The server accepted this event earlier, but its response never arrived. It was
        // accepted on the revision this device knew, so nothing can precede it.
        if (missingEvents.length > 0 || pending[0]?.id !== parsed.id || parsed.revision === undefined) {
          throw new Error('The server returned local events out of order.')
        }
        acknowledgements.push([parsed.id, parsed.revision])
        pending = pending.slice(1)
        baseState = validatedRemoteState
      }
      replacementBase = page.currentRevision
      if (page.nextAfterRevision === null) break
      cursor = page.nextAfterRevision
    }
    let originalState = baseState
    let rebasedState = replayOutlineEvents(baseState, missingEvents)
    const replacements: EventEnvelope[] = []
    for (const event of pending) {
      if (event.type === 'note.created' || isPositionIndependent(event)) {
        const replacement = parseEventEnvelope({
          ...withoutDuplicateShortcut(event, rebasedState),
          id: crypto.randomUUID(),
          baseRevision: replacementBase,
          revision: undefined,
        })
        originalState = reduceOutlineEvent(originalState, event)
        rebasedState = reduceOutlineEvent(rebasedState, replacement)
        replacements.push(replacement)
        continue
      }
      const documentPayload = eventDocumentPayload(event)
      if (!documentPayload) {
        this.transition({
          kind: 'conflict',
          message: 'A pending domain change could not be safely transformed automatically.',
          eventIds: pending.map((candidate) => candidate.id),
        })
        return null
      }
      const schema = createReplayOutlineSchema(originalState.schemaEpoch)
      const originalDocument = schema.nodeFromJSON(originalState.doc)
      const remoteDocument = schema.nodeFromJSON(rebasedState.doc)
      let rebasingEvent: EventEnvelope
      let rebased
      try {
        if (event.type === 'trash.entry_added' && event.payload.document) {
          const refreshed = refreshTrashSnapshot(event, remoteDocument)
          rebasingEvent = refreshed.event
          const resolved = remoteDocument.resolve(refreshed.pos)
          const removesOnlyNestedChild = resolved.parent.type.name === 'bulletList'
            && resolved.parent.childCount === 1
            && resolved.depth > 0
            && resolved.node(resolved.depth - 1).type.name === 'listItem'
          const deleteFrom = removesOnlyNestedChild
            ? resolved.before(resolved.depth)
            : refreshed.pos
          const deleteTo = removesOnlyNestedChild
            ? deleteFrom + resolved.parent.nodeSize
            : refreshed.pos + refreshed.node.nodeSize
          const transaction = EditorState.create({ schema, doc: remoteDocument }).tr
            .delete(deleteFrom, deleteTo)
          rebased = { ...captureStepBatch(remoteDocument, transaction.steps), doc: transaction.doc }
        } else {
          rebasingEvent = event
          const rebasingDocumentPayload = eventDocumentPayload(rebasingEvent)
          if (!rebasingDocumentPayload) throw new Error('The rebased event lost its document payload.')
          rebased = rebaseSerializedSteps(originalDocument, rebasingDocumentPayload, documentRegionSteps(originalDocument, remoteDocument))
        }
      } catch {
        this.transition({ kind: 'conflict', message: 'The local edit overlaps a remote edit and could not be preserved.', eventIds: [event.id] })
        return null
      }
      if (rebased.steps.length === 0) {
        this.transition({ kind: 'conflict', message: 'The local edit was removed by a conflicting remote edit.', eventIds: [event.id] })
        return null
      }
      const rebasedProjection = event.origin === 'migration'
        ? repairSystemNodes(rebased.doc.toJSON() as Record<string, unknown>, () => {
          throw new Error('A rebased migration unexpectedly requires a new node id.')
        }).doc
        : rebased.doc.toJSON()
      const provisionalReplacement = parseEventEnvelope({
        ...rebasingEvent,
        id: crypto.randomUUID(),
        baseRevision: replacementBase,
        revision: undefined,
        payload: replaceEventDocumentPayload(rebasingEvent, {
          steps: rebased.steps,
          inverseSteps: rebased.inverseSteps,
          beforeHash: await sha256Hex(canonicalJson(remoteDocument.toJSON())),
          afterHash: await sha256Hex(canonicalJson(rebasedProjection)),
        }),
      })
      const nextOriginalState = reduceOutlineEvent(originalState, event)
      const nextRebasedState = reduceOutlineEvent(rebasedState, provisionalReplacement)
      const projectedAfter = schema.nodeFromJSON(nextRebasedState.doc)
      const replacement = parseEventEnvelope({
        ...provisionalReplacement,
        payload: replaceEventDocumentPayload(provisionalReplacement, {
          afterHash: await sha256Hex(canonicalJson(projectedAfter.toJSON())),
        }),
      })
      originalState = nextOriginalState
      rebasedState = nextRebasedState
      replacements.push(replacement)
    }
    await this.repository.commitRebase(outlineId, {
      pulledEvents: missingEvents,
      replacements: replacements.map((event, index) => ({ originalId: pending[index].id, event })),
      pulledRevision: cursor,
      acknowledgements,
    })
    this.outlineChanged = true
    this.appliedEvents.push(...missingEvents)
    if (missingEvents.some(invalidatesDocumentHistory) || pending.some(invalidatesDocumentHistory)) {
      this.historyInvalidated = true
    }
    return { outbox: replacements, revision: cursor }
  }

  private transition(state: SyncState): void {
    this.state = state
    this.onState(state)
  }
}

function requireSupportedAgentEvent(event: EventEnvelope): void {
  // Version 2 is an agent result that replaces a call's previous version.
  const supported = event.type === 'agent.result_committed' ? [1, 2] : [1]
  if (event.origin === 'agent' && !supported.includes(event.eventVersion)) throw new NativeCommandError('upgrade_required', 'upgrade_required: unsupported agent event version')
}

/**
 * Whether an event changes only shortcuts, Trash entries or asset references. These address
 * their target by id, so they hold after any remote change.
 */
function isPositionIndependent(event: EventEnvelope): boolean {
  switch (event.type) {
    case 'shortcut.created':
    case 'shortcut.updated':
    case 'shortcut.deleted':
    case 'shortcuts.reordered':
    case 'trash.entry_purged':
    case 'asset.reference_added':
      return true
    case 'trash.entry_added':
    case 'trash.entry_restored':
      return !event.payload.document
    default:
      return false
  }
}

/** A shortcut's id comes from its target, so another device may have added the same one. */
function withoutDuplicateShortcut(event: EventEnvelope, state: OutlineState): EventEnvelope {
  if (event.type !== 'shortcut.created') return event
  const { shortcut } = event.payload
  return state.shortcuts.some((existing) => existing.id === shortcut.id)
    ? { ...event, type: 'shortcut.updated', payload: { shortcut } }
    : event
}

function isDocumentEvent(event: EventEnvelope): event is Extract<EventEnvelope, {
  type: 'document.steps_applied' | 'document.undo_applied' | 'document.redo_applied'
}> {
  return event.type === 'document.steps_applied' || event.type === 'document.undo_applied' || event.type === 'document.redo_applied'
}

type EventDocumentPayload = SerializedStepBatch & {
  beforeHash: string
  afterHash: string
}

function eventDocumentPayload(event: EventEnvelope): EventDocumentPayload | null {
  if (isDocumentEvent(event)) return event.payload
  if ((event.type === 'trash.entry_added' || event.type === 'trash.entry_restored') && event.payload.document) {
    return event.payload.document
  }
  return null
}

function replaceEventDocumentPayload(
  event: EventEnvelope,
  patch: Partial<EventDocumentPayload>,
): EventEnvelope['payload'] {
  if (event.type === 'trash.entry_added' || event.type === 'trash.entry_restored') {
    if (!event.payload.document) throw new Error('The Trash event does not contain a document change.')
    return {
      ...event.payload,
      document: { ...event.payload.document, ...patch },
    }
  }
  if (!isDocumentEvent(event)) throw new Error('The event does not contain a document change.')
  return { ...event.payload, ...patch }
}

function refreshTrashSnapshot(
  event: Extract<EventEnvelope, { type: 'trash.entry_added' }>,
  remoteDocument: ProseMirrorNode,
): { event: EventEnvelope; node: ProseMirrorNode; pos: number } {
  const storedNode = event.payload.entry.node
  if (!storedNode || typeof storedNode !== 'object' || Array.isArray(storedNode)) {
    throw new Error('The pending Trash entry does not contain a valid branch snapshot.')
  }
  const attrs = (storedNode as Record<string, unknown>).attrs
  const nodeId = attrs && typeof attrs === 'object' && !Array.isArray(attrs)
    ? (attrs as Record<string, unknown>).nodeId
    : null
  if (typeof nodeId !== 'string') throw new Error('The pending Trash branch has no stable identity.')
  const match: { node?: ProseMirrorNode; pos: number } = { pos: -1 }
  remoteDocument.descendants((node, pos) => {
    if (node.type.name === 'listItem' && node.attrs.nodeId === nodeId) {
      match.node = node
      match.pos = pos
      return false
    }
    return undefined
  })
  if (!match.node || match.pos < 0) throw new Error('The branch moved to Trash was removed remotely.')
  const found = match.node
  const foundPos = match.pos
  const resolved = remoteDocument.resolve(foundPos)
  let originalParentId: string | null = null
  for (let depth = resolved.depth; depth >= 0; depth -= 1) {
    const ancestor = resolved.node(depth)
    if (ancestor.type.name === 'listItem') {
      originalParentId = String(ancestor.attrs.nodeId)
      break
    }
  }
  return {
    node: found,
    pos: foundPos,
    event: parseEventEnvelope({
      ...event,
      payload: {
        ...event.payload,
        entry: {
          ...event.payload.entry,
          node: found.toJSON(),
          originalParentId,
          originalIndex: resolved.index(),
        },
      },
    }),
  }
}

function invalidatesDocumentHistory(event: EventEnvelope): boolean {
  return event.type === 'note.created'
    || event.type === 'document.schema_migrated'
    || eventDocumentPayload(event) !== null
}

function compareVersions(left: string, right: string): number {
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return Math.sign(difference)
  }
  return 0
}
