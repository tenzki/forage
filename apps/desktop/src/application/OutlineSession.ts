import {
  buildDocumentRepairEvent,
  createInitialOutlineState,
  reduceOutlineEvent,
  replayOutlineEvents,
  sha256Hex,
  type OutlineState,
} from '@forage/domain'
import type { EventEnvelope } from '@forage/domain'
import { EMPTY_DOC, normalizeOutlinerDoc } from '../editor/emptyDoc'
import { finalizeDocumentEvent, rebaseCapturedEvents, type CapturedEditorEvent } from '../editor/eventCapture'
import {
  loadPersistentHistory,
  type PersistentHistoryState,
} from '../editor/persistentHistory'
import type {
  LocalAgentRun,
  LocalAgentRunHistory,
  LocalIdentity,
  ReplayInput,
  ServerConnectionInfo,
  StoredEventRecord,
} from '../persistence/eventStore'
import { NativeEventRepository } from '../persistence/eventStore'
import { createAssetReferenceEvents } from '../persistence/domainEvents'
import {
  NativeSyncTransport,
  DesktopSyncEngine,
  type SyncRepository,
  type StreamedBatch,
  type SyncState,
  type SyncTransport,
} from '../sync/syncEngine'
import type { JsonValue } from '../types/tree'

export type StorageBackend = { kind: 'local' } | { kind: 'server'; origin: string }

export interface OutlineSessionRepository extends SyncRepository {
  eventsBefore(outlineId: string, localSequence: number, limit: number): Promise<StoredEventRecord[]>
  identity(): Promise<LocalIdentity>
  serverConnection(): Promise<ServerConnectionInfo | null>
  interruptUnfinishedAgentRuns(interruptedAt: string): Promise<number>
  recentAgentRuns(outlineId: string, limit?: number): Promise<LocalAgentRunHistory[]>
  clearAgentRuns(outlineId: string): Promise<number>
  agentRun(runId: string): Promise<LocalAgentRun | null>
  placeAgentRunResult(runId: string, placedAt: string): Promise<void>
}

export interface OutlineSessionStatus {
  syncState: SyncState
  storageBackend: StorageBackend
  saveError: string | null
  maintenanceError: string | null
  /** Edits made during a synchronization that no longer had a place in the outline. */
  discardedEditError: string | null
  streamSupported: boolean | null
}

export interface OutlineEventContext extends LocalIdentity {
  baseRevision: number
  nextEventId: () => string
  now: () => string
}

export interface OpenedOutline {
  state: OutlineState
  storageBackend: StorageBackend
  history: Promise<PersistentHistoryState>
  createdLocalOutline?: boolean
}

const EMPTY_HISTORY: PersistentHistoryState = { undo: [], redo: [] }

export interface SynchronizedOutline {
  state: OutlineState
  historyInvalidated: boolean
  appliedEvents: EventEnvelope[]
}

export interface SessionSyncEngine {
  state: SyncState
  historyInvalidated: boolean
  appliedEvents?: EventEnvelope[]
  /** The stored outline changed, whatever state the synchronization ended in. */
  outlineChanged?: boolean
  streamSupported?: boolean | null
  sync(streamed?: StreamedBatch): Promise<void>
}

/** An edit waiting to be stored. A synchronization may rebase or discard a captured one. */
type QueuedEdit = { captured: CapturedEditorEvent | null } | { event: EventEnvelope }

export type ProjectionListener = (projection: SynchronizedOutline) => void | Promise<void>

/** What the synchronization schedule needs from its host; `window` satisfies the first four. */
export interface SyncScheduleEnvironment {
  setTimeout(handler: () => void, delay: number): number
  clearTimeout(handle: number): void
  addEventListener(type: 'focus' | 'online', listener: () => void): void
  removeEventListener(type: 'focus' | 'online', listener: () => void): void
  /** True while the server stream delivers changes, so polling is only a safety net. */
  streamLive(): boolean
}

/** Interval between synchronizations while changes arrive on their own. */
export const SAFETY_SYNC_INTERVAL_MS = 5 * 60_000
/** Interval between synchronizations of a server outline with no live stream. */
export const UNSTREAMED_SYNC_INTERVAL_MS = 15_000

interface OutlineSessionOptions {
  nextId?: () => string
  now?: () => string
  createSyncEngine?: (onState: (state: SyncState) => void) => SessionSyncEngine
}

export class OutlineSession {
  private readonly nextId: () => string
  private readonly now: () => string
  private identityValue: LocalIdentity | null = null
  private localSequence = 0
  private serverRevision = 0
  private appendQueue: Promise<void> = Promise.resolve()
  private readonly queuedEdits = new Set<QueuedEdit>()
  private failedOperations: Array<() => Promise<void>> = []
  private persistenceBlocked = false
  private checkpointInProgress = false
  private background: Promise<void> = Promise.resolve()
  private runningSynchronization: Promise<SynchronizedOutline | null> | null = null
  private queuedSynchronization: Promise<SynchronizedOutline | null> | null = null
  private stopSchedule: (() => void) | null = null
  private readonly listeners = new Set<() => void>()
  private readonly projectionListeners = new Set<ProjectionListener>()
  private readonly syncEngineFactory: (onState: (state: SyncState) => void) => SessionSyncEngine
  private status: OutlineSessionStatus = {
    syncState: { kind: 'offline' },
    storageBackend: { kind: 'local' },
    saveError: null,
    maintenanceError: null,
    discardedEditError: null,
    streamSupported: null,
  }

  constructor(
    private readonly repository: OutlineSessionRepository = new NativeEventRepository(),
    private readonly transport: SyncTransport = new NativeSyncTransport(),
    options: OutlineSessionOptions = {},
  ) {
    this.nextId = options.nextId ?? (() => crypto.randomUUID())
    this.now = options.now ?? (() => new Date().toISOString())
    this.syncEngineFactory = options.createSyncEngine
      ?? ((onState) => new DesktopSyncEngine(this.repository, this.transport, onState))
  }

  getSnapshot = (): OutlineSessionStatus => this.status

  private recordStreamSupport(engine: SessionSyncEngine): void {
    const supported = engine.streamSupported
    if (supported === undefined || supported === null) return
    this.updateStatus({ streamSupported: supported })
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  context(): OutlineEventContext | null {
    if (!this.identityValue) return null
    return {
      ...this.identityValue,
      baseRevision: this.serverRevision,
      nextEventId: this.nextId,
      now: this.now,
    }
  }

  /** Persisted agent runs for the open outline, newest first. */
  async agentRunHistory(limit = 25): Promise<LocalAgentRunHistory[]> {
    const outlineId = this.identityValue?.outlineId
    if (!outlineId) return []
    return this.repository.recentAgentRuns(outlineId, limit)
  }

  /** Forget persisted agent runs for the open outline. */
  async clearAgentRunHistory(): Promise<void> {
    const outlineId = this.identityValue?.outlineId
    if (!outlineId) return
    await this.repository.clearAgentRuns(outlineId)
  }

  async agentRun(runId: string): Promise<LocalAgentRun | null> {
    return this.repository.agentRun(runId)
  }

  async placeAgentRunResult(runId: string, placedAt: string): Promise<void> {
    await this.repository.placeAgentRunResult(runId, placedAt)
  }

  async open(): Promise<OpenedOutline> {
    await this.repository.interruptUnfinishedAgentRuns(this.now())
    const mode = await this.repository.storageMode()
    const localIdentity = await this.repository.identity()
    const connection = mode === 'server' ? await this.repository.serverConnection() : null
    const storageBackend: StorageBackend = connection
      ? { kind: 'server', origin: connection.origin }
      : { kind: 'local' }
    this.updateStatus({ storageBackend })
    const activeIdentity = connection
      ? { ...localIdentity, outlineId: connection.outlineId }
      : localIdentity
    this.identityValue = activeIdentity

    let replay = await this.repository.loadReplayInput(activeIdentity.outlineId)
    if (mode === 'server') {
      this.updateStatus({ syncState: { kind: 'connecting' } })
      if (!replay) {
        const engine = this.createSyncEngine()
        await engine.sync()
        this.recordStreamSupport(engine)
        replay = await this.repository.loadReplayInput(activeIdentity.outlineId)
        // An empty outline stored under the server's identity could never synchronize.
        if (!replay) throw new Error('The outline could not be loaded from the server. Check the connection and retry.')
      }
    } else {
      this.updateStatus({ syncState: { kind: 'local-only' } })
    }

    let state: OutlineState
    let sealRecoveredCheckpoint = false
    if (replay) {
      state = replayOutlineEvents(replay.state, replay.events)
      this.localSequence = replay.latestLocalSequence ?? replay.checkpoint.localSequence
      sealRecoveredCheckpoint = mode === 'local'
        && this.localSequence > replay.checkpoint.localSequence
      this.serverRevision = Math.max(
        replay.checkpoint.serverRevision,
        ...replay.events.map((candidate) => candidate.revision ?? 0),
      )
    } else {
      state = createInitialOutlineState(
        normalizeOutlinerDoc(EMPTY_DOC, this.nextId) as Record<string, unknown>,
      )
      await this.saveCheckpoint(state, 0, 0)
    }

    const normalizedDoc = normalizeOutlinerDoc(
      state.doc as JsonValue,
      this.nextId,
    ) as Record<string, unknown>
    const repair = await buildDocumentRepairEvent(state, normalizedDoc, {
      ...activeIdentity,
      baseRevision: this.serverRevision,
      nextEventId: this.nextId,
      now: this.now,
    })
    if (repair) {
      this.localSequence = await this.repository.append(repair.event)
      state = repair.state
      sealRecoveredCheckpoint = mode === 'local'
    }
    if (sealRecoveredCheckpoint) {
      await this.saveCheckpoint(state, this.localSequence, this.serverRevision)
    }
    if (!sealRecoveredCheckpoint && replay) {
      this.recordRecoveryCheckpoint(state, replay)
    }

    const history = replay && !repair
      ? this.readHistory(activeIdentity)
      : Promise.resolve(EMPTY_HISTORY)

    return { state, storageBackend, history, createdLocalOutline: mode === 'local' && !replay }
  }

  private readHistory(identity: LocalIdentity): Promise<PersistentHistoryState> {
    return loadPersistentHistory(
      (before, limit) => this.repository.eventsBefore(identity.outlineId, before, limit)
        .then((records) => records.map((record) => ({
          localSequence: record.localSequence,
          supersededBy: record.supersededBy,
          envelope: record.envelope as EventEnvelope,
        }))),
      this.localSequence,
      identity.deviceId,
    )
  }

  /** Wait for accepted edits, including retries, before acknowledging setup. */
  async acknowledgeEdits(): Promise<void> {
    let accepted: Promise<void>
    do { accepted = this.appendQueue; await accepted } while (accepted !== this.appendQueue)
    if (this.persistenceBlocked || this.status.saveError) throw new Error('Your outline could not be saved. Retry saving before continuing.')
  }

  backgroundWork(): Promise<void> {
    return this.background
  }

  private recordRecoveryCheckpoint(state: OutlineState, replay: ReplayInput): void {
    if (this.localSequence <= replay.checkpoint.localSequence) return
    if ((replay.acknowledgedSequence ?? -1) !== this.localSequence) return
    const revision = Math.max(
      replay.checkpoint.serverRevision,
      ...replay.events.map((candidate) => candidate.revision ?? 0),
    )
    const sequence = this.localSequence
    this.background = this.background
      .then(() => this.saveCheckpoint(state, sequence, revision))
      .catch((error) => {
        this.updateStatus({ maintenanceError: errorMessage(error) })
      })
  }

  async startEmpty(): Promise<OpenedOutline> {
    const activeIdentity = this.identityValue ?? await this.repository.identity()
    this.identityValue = activeIdentity
    const newest = await this.repository.eventsBefore(activeIdentity.outlineId, Number.MAX_SAFE_INTEGER, 1)
    this.localSequence = Math.max(0, ...newest.map((record) => record.localSequence))
    this.serverRevision = 0
    const state = createInitialOutlineState(
      normalizeOutlinerDoc(EMPTY_DOC, this.nextId) as Record<string, unknown>,
    )
    await this.saveCheckpoint(state, this.localSequence, 0)
    return {
      state,
      storageBackend: this.status.storageBackend,
      history: Promise.resolve(EMPTY_HISTORY),
    }
  }

  append(event: EventEnvelope): Promise<void> {
    return this.enqueueEdit({ event }, () => this.persistEventNow(event))
  }

  persistCaptured(captured: CapturedEditorEvent): Promise<void> {
    const edit: { captured: CapturedEditorEvent | null } = { captured }
    return this.enqueueEdit(edit, async () => {
      if (!edit.captured) return
      const event = await finalizeDocumentEvent(edit.captured)
      await this.persistEventNow(event)
      if (event.type === 'document.steps_applied') {
        for (const reference of createAssetReferenceEvents(event, this.nextId)) {
          await this.persistEventNow(reference)
        }
      }
    })
  }

  dismissSaveError(): void {
    this.updateStatus({ saveError: null })
  }

  dismissDiscardedEditError(): void {
    this.updateStatus({ discardedEditError: null })
  }

  dismissMaintenanceError(): void {
    this.updateStatus({ maintenanceError: null })
  }

  retrySave(): Promise<void> {
    const retryOperation = this.appendQueue.then(async () => {
      const retry = this.failedOperations.splice(0)
      this.persistenceBlocked = false
      for (let index = 0; index < retry.length; index += 1) {
        try {
          await retry[index]()
        } catch (error) {
          this.persistenceBlocked = true
          this.failedOperations.push(...retry.slice(index))
          this.updateStatus({ saveError: errorMessage(error) })
          return
        }
      }
      this.updateStatus({ saveError: null })
    })
    this.appendQueue = retryOperation
    return retryOperation
  }

  async retryCheckpoint(): Promise<void> {
    if (!this.identityValue) return
    const outlineId = this.identityValue.outlineId
    const retry = this.appendQueue.then(() => this.refreshRecoveryCheckpoint(outlineId))
    this.appendQueue = retry.catch(() => undefined)
    try {
      await retry
      this.updateStatus({ maintenanceError: null })
    } catch (error) {
      this.updateStatus({ maintenanceError: errorMessage(error) })
    }
  }

  /**
   * Register the receiver of synchronized outlines. Every synchronization that
   * produces a projection delivers it here, whoever requested it.
   */
  onProjection(listener: ProjectionListener): () => void {
    this.projectionListeners.add(listener)
    return () => { this.projectionListeners.delete(listener) }
  }

  /**
   * Request a synchronization. Requests run one at a time. A request made while
   * one is running is served by a single follow-up that starts as soon as the
   * running one ends, so it covers whatever the running one started too early
   * to see. The follow-up pulls in full; a streamed batch only shortens a
   * synchronization that can start at once.
   */
  synchronize(streamed?: StreamedBatch): Promise<SynchronizedOutline | null> {
    if (this.queuedSynchronization) return this.queuedSynchronization
    const running = this.runningSynchronization
    if (!running) return this.startSynchronization(streamed)
    const queued = running.then(() => {
      this.queuedSynchronization = null
      return this.startSynchronization()
    })
    this.queuedSynchronization = queued
    return queued
  }

  /**
   * The server reported a change, by stream or by a finished server run. Ignored
   * until a schedule is running: before that nothing receives the projection.
   */
  notifyRemoteChange(streamed?: StreamedBatch): Promise<SynchronizedOutline | null> {
    if (!this.stopSchedule) return Promise.resolve(null)
    return this.synchronize(streamed)
  }

  /**
   * Synchronize now, then on a timer, and whenever the window regains focus or
   * the network returns. Returns the function that stops the schedule.
   */
  startSyncSchedule(environment: SyncScheduleEnvironment): () => void {
    this.stopSchedule?.()
    let stopped = false
    let timer: number | null = null
    const schedule = () => {
      if (stopped) return
      const streamed = this.status.storageBackend.kind !== 'server' || environment.streamLive()
      timer = environment.setTimeout(() => {
        timer = null
        void this.synchronize().finally(schedule)
      }, streamed ? SAFETY_SYNC_INTERVAL_MS : UNSTREAMED_SYNC_INTERVAL_MS)
    }
    const wake = () => { void this.synchronize() }
    const stop = () => {
      if (stopped) return
      stopped = true
      if (timer !== null) environment.clearTimeout(timer)
      environment.removeEventListener('focus', wake)
      environment.removeEventListener('online', wake)
      if (this.stopSchedule === stop) this.stopSchedule = null
    }
    this.stopSchedule = stop
    void this.synchronize()
    schedule()
    environment.addEventListener('focus', wake)
    environment.addEventListener('online', wake)
    return stop
  }

  private startSynchronization(streamed?: StreamedBatch): Promise<SynchronizedOutline | null> {
    const synchronization = this.appendQueue.then(() => this.synchronizeNow(streamed))
    this.runningSynchronization = synchronization
    this.appendQueue = synchronization.then(() => undefined)
    void synchronization.then(() => {
      if (this.runningSynchronization === synchronization) this.runningSynchronization = null
    })
    return synchronization
  }

  private async synchronizeNow(streamed?: StreamedBatch): Promise<SynchronizedOutline | null> {
    if (this.persistenceBlocked || !this.identityValue) return null
    try {
      const engine = this.createSyncEngine()
      await engine.sync(streamed)
      this.recordStreamSupport(engine)
      const upToDate = engine.state.kind === 'up-to-date'
      // Later edits must build on what is stored, so it is projected even after a failure.
      if (!upToDate && !engine.outlineChanged) return null
      const replay = await this.repository.loadReplayInput(this.identityValue.outlineId)
      if (!replay) return null
      this.serverRevision = engine.state.kind === 'up-to-date'
        ? engine.state.revision
        : Math.max(replay.checkpoint.serverRevision, ...replay.events.map((event) => event.revision ?? 0))
      let state = replayOutlineEvents(replay.state, replay.events)
      const normalizedDoc = normalizeOutlinerDoc(
        state.doc as JsonValue,
        this.nextId,
      ) as Record<string, unknown>
      const repair = await buildDocumentRepairEvent(state, normalizedDoc, {
        ...this.identityValue,
        baseRevision: this.serverRevision,
        nextEventId: this.nextId,
        now: this.now,
      })
      let historyInvalidated = engine.historyInvalidated
      if (repair) {
        this.localSequence = await this.repository.append(repair.event)
        state = repair.state
        historyInvalidated = true
      }
      // Nothing may await between here and the first listener: an edit made in between would
      // still be based on the document that the projection replaces.
      state = this.carryQueuedEdits(state)
      const result = { state, historyInvalidated, appliedEvents: engine.appliedEvents ?? [] }
      for (const listener of [...this.projectionListeners]) await listener(result)
      return upToDate ? result : null
    } catch (error) {
      this.updateStatus({
        syncState: { kind: 'server-unavailable', message: errorMessage(error) },
      })
      return null
    }
  }

  /**
   * Move the edits made during this synchronization onto its outcome. They wait behind it in
   * the queue and were captured against the document it replaces. Returns the outline with
   * them applied, which is what the editor must show.
   */
  private carryQueuedEdits(synchronized: OutlineState): OutlineState {
    if (this.queuedEdits.size === 0) return synchronized
    const edits = [...this.queuedEdits]
    const captured = edits.filter((edit) => 'captured' in edit).filter((edit) => edit.captured !== null)
    let rebased: ReturnType<typeof rebaseCapturedEvents>
    try {
      rebased = rebaseCapturedEvents(captured.map((edit) => edit.captured!), synchronized.doc)
    } catch {
      rebased = { events: captured.map(() => null), document: synchronized.doc }
    }
    captured.forEach((edit, index) => { edit.captured = rebased.events[index] })
    if (rebased.events.includes(null)) {
      this.updateStatus({
        discardedEditError: 'An edit made during synchronization could not be kept, because another device changed or removed the same text.',
      })
    }
    let state: OutlineState = { ...synchronized, doc: rebased.document }
    for (const edit of edits) {
      if ('event' in edit) state = reduceOutlineEvent(state, edit.event)
      else if (edit.captured?.type === 'trash.entry_added') {
        state = { ...state, trash: [...state.trash, edit.captured.payload.entry] }
      } else if (edit.captured?.type === 'trash.entry_restored') {
        const { entryId } = edit.captured.payload
        state = { ...state, trash: state.trash.filter((entry) => entry.id !== entryId) }
      }
    }
    return state
  }

  private createSyncEngine(): SessionSyncEngine {
    return this.syncEngineFactory((syncState) => {
      if (syncState.kind === 'up-to-date') this.serverRevision = syncState.revision
      this.updateStatus({ syncState })
    })
  }

  private enqueueEdit(edit: QueuedEdit, operation: () => Promise<void>): Promise<void> {
    this.queuedEdits.add(edit)
    const queued = this.appendQueue.then(async () => {
      this.queuedEdits.delete(edit)
      if (this.persistenceBlocked) {
        this.failedOperations.push(operation)
        return
      }
      try {
        await operation()
        this.updateStatus({ saveError: null })
      } catch (error) {
        this.persistenceBlocked = true
        this.failedOperations.push(operation)
        this.updateStatus({ saveError: errorMessage(error) })
      }
    })
    this.appendQueue = queued
    return queued
  }

  private async persistEventNow(event: EventEnvelope): Promise<void> {
    this.localSequence = await this.repository.append(event)
    if (this.localSequence > 0 && this.localSequence % 100 === 0) {
      try {
        await this.refreshRecoveryCheckpoint(event.outlineId)
        this.updateStatus({ maintenanceError: null })
      } catch (error) {
        this.updateStatus({ maintenanceError: errorMessage(error) })
      }
    }
  }

  private async refreshRecoveryCheckpoint(outlineId: string): Promise<void> {
    // A server-mode checkpoint may only contain acknowledged events. Including
    // pending edits would make the pre-rebase document impossible to recover.
    if (await this.repository.storageMode() === 'server' || this.checkpointInProgress) return
    this.checkpointInProgress = true
    try {
      const replay = await this.repository.loadReplayInput(outlineId)
      if (!replay) return
      const state = replayOutlineEvents(replay.state, replay.events)
      const sequence = replay.latestLocalSequence ?? replay.checkpoint.localSequence
      const revision = Math.max(
        replay.checkpoint.serverRevision,
        ...replay.events.map((candidate) => candidate.revision ?? 0),
      )
      await this.saveCheckpoint(state, sequence, revision)
    } finally {
      this.checkpointInProgress = false
    }
  }

  private async saveCheckpoint(
    state: OutlineState,
    localSequence: number,
    serverRevision: number,
  ): Promise<void> {
    if (!this.identityValue) throw new Error('The outline session has no active identity.')
    const stateJson = JSON.stringify(state)
    await this.repository.saveCheckpoint({
      id: this.nextId(),
      outlineId: this.identityValue.outlineId,
      documentVersion: 1,
      schemaEpoch: state.schemaEpoch,
      localSequence,
      serverRevision,
      stateJson,
      integrityHash: await sha256Hex(stateJson),
      createdAt: this.now(),
    })
  }

  private updateStatus(change: Partial<OutlineSessionStatus>): void {
    const keys = Object.keys(change) as Array<keyof OutlineSessionStatus>
    if (keys.every((key) => Object.is(this.status[key], change[key]))) return
    this.status = { ...this.status, ...change }
    for (const listener of this.listeners) listener()
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
