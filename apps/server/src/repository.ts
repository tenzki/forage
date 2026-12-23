import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { canonicalJson, sha256Hex, type EventEnvelope, type OutlineState } from '@forage/domain'
import type { NotesCreateRequest, NotesCreateResponse } from '@forage/protocol'
import { createOutlineSchema, findSystemNode, queryCanonicalOutline } from '@forage/document'
import { InMemoryAgentStore, type AgentRunResult, type AgentStore, type CallTurnEntries } from './agentStore.js'
import {
  isLocalAnswerResult, localAnswerResultSchema, type LocalRunResult, type McpConnection,
} from '@forage/agent-contracts'
import { RepositoryError, hiddenResourceError } from './errors.js'
import { planCapture, planCaptureReplay } from './domain/capture.js'
import { planAutomationAdmissions } from './domain/automation.js'
import { assetIdsReferencedBy, planEventAcceptance, type Acknowledgement } from './domain/acceptance.js'
import {
  placeableResult, planPlacement, planResultCommit, requireCommitOwnership, resultImageAssetIds,
} from './domain/result.js'
import {
  NOTE_PROJECTOR_SCHEMA_VERSION, noteProjectionsFromState, referencedAssetIds, requireLiveCanonicalNode,
} from './domain/outline.js'

export { RepositoryError } from './errors.js'
export {
  NOTE_PROJECTOR_SCHEMA_VERSION, noteProjectionsFromState, referencedAssetIds, requireCompatibleEvent, sameEventContent,
} from './domain/outline.js'

export type TokenScope = 'notes:create' | 'sync' | 'agents:read' | 'agents:execute' | 'agents:manage'

/** Everything a desktop needs to connect in server mode. */
export const DEVICE_TOKEN_SCOPES: TokenScope[] = ['sync', 'agents:read', 'agents:execute', 'agents:manage']

export interface Principal {
  tokenId: string
  ownerId: string
  outlineId: string | null
  scopes: TokenScope[]
  kind: 'api' | 'device'
}

/** A principal whose credential has been bound to an outline by claiming it. */
export type BoundPrincipal = Principal & { outlineId: string }

export function requireBoundOutline(principal: Principal): BoundPrincipal {
  if (!principal.outlineId) {
    throw new RepositoryError('conflict', 'This credential is not bound to an outline yet.')
  }
  return principal as BoundPrincipal
}

export interface BootstrapResult {
  ownerId: string
  apiToken: string
  deviceToken: string
}

export interface CreateNoteResult {
  response: NotesCreateResponse
  replayed: boolean
}

export interface AssetRecord {
  assetId: string
  ownerId: string
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp'
  byteSize: number
  storageKey: string | null
  completed: boolean
}

/**
 * The outcome of a push, decided under the outline lock. `replayed` means every event was
 * accepted earlier and nothing was written; `rebase_required` means the batch is stale.
 */
export type PushOutcome =
  | { status: 'accepted' | 'replayed'; acknowledgements: Acknowledgement[]; currentRevision: number }
  | { status: 'rebase_required'; currentRevision: number }

export type AgentResultCommit =
  | ({ placement: 'placed' } & AgentRunResult)
  | { placement: 'unplaced'; reason: string }
  | { placement: 'answered' }

/** Resolves a bearer secret to the principal it authenticates, for one required scope. */
export interface TokenAuthenticator {
  authenticate(secret: string, scope: TokenScope): Promise<Principal>
}

/** The authoritative outline: its event stream, document state, and the writes agents make to it. */
export interface OutlineSyncStore {
  readonly instanceId: string
  ready(): Promise<boolean>
  claimOutline(principal: Principal, input: { outlineId: string; name: string }): Promise<{ outlineId: string; state: 'seeding' | 'ready' }>
  seedOutline(principal: BoundPrincipal, state: OutlineState): Promise<{ outlineId: string; revision: number; integrityHash: string }>
  outlineState(outlineId: string): Promise<'seeding' | 'ready'>
  currentRevision(outlineId: string): Promise<number>
  eventsAfter(outlineId: string, revision: number, limit: number): Promise<EventEnvelope[]>
  checkpoint(outlineId: string): Promise<{
    id: string; outlineId: string; documentVersion: number; schemaEpoch: number
    revision: number; integrityHash: string; state: OutlineState
  }>
  /** Accepts a pushed batch, or reports that it replays earlier events or is stale. */
  acceptEvents(principal: BoundPrincipal, baseRevision: number, events: EventEnvelope[]): Promise<PushOutcome>
  runAdmissionContext(principal: BoundPrincipal, sourceNodeId: string, targetParentId: string): Promise<{
    sourceText: string; context: string[]; baseRevision: number
  }>
  /** The canonical outline for admission checks that need more than the invocation's ancestors. */
  canonicalOutline(outlineId: string): Promise<ReturnType<typeof queryCanonicalOutline>>
  searchOutline(outlineId: string, query: string, limit?: number): Promise<Array<{ nodeId: string; text: string }>>
  noteIndexStatus(outlineId: string): Promise<{ ready: boolean; sourceRevision: number; schemaVersion: number }>
  /**
   * Settle a run: place a structured result (replacing the call's previous version for a
   * later turn), retain it unplaced, or store a reply's answer. A call's turn entries are
   * stored in the same transaction as the outcome.
   */
  commitAgentResult(runId: string, workerId: string, result: LocalRunResult, turn?: CallTurnEntries): Promise<AgentResultCommit>
  placeAgentResult(principal: BoundPrincipal, runId: string, targetNodeId: string): Promise<AgentRunResult>
}

/** Metadata for content-addressed assets; the bytes live in `AssetStorage`. */
export interface AssetCatalog {
  initiateAsset(principal: BoundPrincipal, input: Omit<AssetRecord, 'ownerId' | 'storageKey' | 'completed'>): Promise<AssetRecord>
  completeAsset(principal: BoundPrincipal, assetId: string, storageKey: string): Promise<AssetRecord>
  asset(principal: BoundPrincipal, assetId: string): Promise<AssetRecord>
}

/** External note capture. */
export interface NotesStore {
  createNote(principal: BoundPrincipal, key: string, input: NotesCreateRequest): Promise<CreateNoteResult>
}

/** Everything one server backend provides. Consumers should depend on the narrowest port they need. */
export interface ServerRepository extends TokenAuthenticator, OutlineSyncStore, AssetCatalog, NotesStore {
  readonly agentStore: AgentStore
}

interface TokenRecord extends Omit<Principal, 'outlineId'> {
  outlineId: string | null
  secretHash: string
  revokedAt: string | null
  expiresAt: string | null
  lastUsedAt: string | null
}

interface IdempotencyRecord {
  requestHash: string
  response: NotesCreateResponse
}

interface NoteProjection {
  id: string
  parentId: string | null
  text: string
  deleted: boolean
}

export class InMemoryServerRepository implements ServerRepository {
  readonly instanceId: string
  readonly agentStore: AgentStore
  private ownerId = ''
  private outlineId = ''
  private outlineStateValue: 'seeding' | 'ready' = 'seeding'
  private seedIntegrityHash: string | null = null
  private revision = 0
  private state: OutlineState | null = null
  private readonly tokens = new Map<string, TokenRecord>()
  private readonly events: EventEnvelope[] = []
  private readonly notes = new Map<string, NoteProjection>()
  private noteProjectorRevision = 0
  private readonly idempotency = new Map<string, IdempotencyRecord>()
  private readonly assets = new Map<string, AssetRecord>()
  private readonly supportedAgentToolIds: string[]
  private readonly mcpInventory: McpConnection[]
  private readonly credentialAvailable: (ownerId: string, outlineId: string, credentialId: string) => Promise<boolean>
  private readonly agentMaxAttempts: number

  constructor(options: {
    instanceId?: string
    supportedAgentToolIds?: string[]
    mcpInventory?: McpConnection[]
    credentialAvailable?: (ownerId: string, outlineId: string, credentialId: string) => Promise<boolean>
    agentMaxAttempts?: number
  } = {}) {
    this.instanceId = options.instanceId ?? `instance_${randomUUID()}`
    this.agentStore = new InMemoryAgentStore()
    this.supportedAgentToolIds = options.supportedAgentToolIds ?? []
    this.mcpInventory = options.mcpInventory ?? []
    this.credentialAvailable = options.credentialAvailable ?? (async () => false)
    this.agentMaxAttempts = options.agentMaxAttempts ?? 3
  }

  async ready(): Promise<boolean> { return true }

  async bootstrapOwner(_email: string): Promise<BootstrapResult> {
    if (this.ownerId) throw new Error('The one-owner server is already bootstrapped.')
    this.ownerId = `owner_${randomUUID()}`
    const apiToken = this.issueToken('api', ['notes:create'])
    const deviceToken = this.issueToken('device', DEVICE_TOKEN_SCOPES)
    return { ownerId: this.ownerId, apiToken, deviceToken }
  }

  async claimOutline(
    principal: Principal,
    input: { outlineId: string; name: string },
  ): Promise<{ outlineId: string; state: 'seeding' | 'ready' }> {
    if (principal.ownerId !== this.ownerId) {
      throw new RepositoryError('authorization_denied', 'The requested resource is unavailable.')
    }
    if (this.outlineId) {
      if (this.outlineId !== input.outlineId || principal.outlineId !== this.outlineId) {
        throw new RepositoryError('outline_already_seeded', 'This server already holds an outline.')
      }
      return { outlineId: this.outlineId, state: this.outlineStateValue }
    }
    this.outlineId = input.outlineId
    this.outlineStateValue = 'seeding'
    // Every credential the owner already holds attaches to the outline they have just
    // claimed. Binding only the claiming device would strand the capture token forever.
    for (const record of this.tokens.values()) {
      if (record.ownerId === this.ownerId && record.outlineId === null) record.outlineId = this.outlineId
    }
    return { outlineId: this.outlineId, state: 'seeding' }
  }

  async outlineState(outlineId: string): Promise<'seeding' | 'ready'> {
    this.requireOutline(outlineId)
    return this.outlineStateValue
  }

  async seedOutline(
    principal: BoundPrincipal,
    state: OutlineState,
  ): Promise<{ outlineId: string; revision: number; integrityHash: string }> {
    this.requireOutline(principal.outlineId)
    const integrityHash = await sha256Hex(canonicalJson(state))
    if (this.outlineStateValue === 'ready') {
      if (this.seedIntegrityHash === integrityHash) {
        return { outlineId: this.outlineId, revision: 0, integrityHash }
      }
      throw new RepositoryError('outline_already_seeded', 'This outline has already been seeded.')
    }
    const inbox = findSystemNode(createOutlineSchema().nodeFromJSON(state.doc), 'inbox')
    if (!inbox) throw new RepositoryError('conflict', 'The seed document has no Inbox node.')
    for (const assetId of referencedAssetIds(state)) {
      const asset = this.assets.get(assetId)
      if (!asset?.completed) {
        throw new RepositoryError('conflict', `The seed references an asset that is not uploaded: ${assetId}`)
      }
    }
    this.state = state
    this.revision = 0
    this.notes.clear()
    for (const note of noteProjectionsFromState(state)) {
      this.notes.set(note.id, { id: note.id, parentId: note.parentId, text: note.text, deleted: false })
    }
    this.outlineStateValue = 'ready'
    this.noteProjectorRevision = 0
    this.seedIntegrityHash = integrityHash
    return { outlineId: this.outlineId, revision: 0, integrityHash }
  }

  private issueToken(kind: 'api' | 'device', scopes: TokenScope[]): string {
    const secret = `fg_${kind}_${randomBytes(32).toString('base64url')}`
    const tokenId = `token_${randomUUID()}`
    this.tokens.set(hashSecret(secret), {
      tokenId, ownerId: this.ownerId, outlineId: this.outlineId || null, scopes, kind,
      secretHash: hashSecret(secret), revokedAt: null, expiresAt: null, lastUsedAt: null,
    })
    return secret
  }

  async authenticate(secret: string, scope: TokenScope): Promise<Principal> {
    const record = this.tokens.get(hashSecret(secret))
    const now = new Date()
    if (!record || record.revokedAt || (record.expiresAt && new Date(record.expiresAt) <= now)) {
      throw new RepositoryError('authentication_required', 'Authentication is required.')
    }
    if (!record.scopes.includes(scope)) {
      throw new RepositoryError('authorization_denied', 'The token does not have the required scope.')
    }
    record.lastUsedAt = now.toISOString()
    return { tokenId: record.tokenId, ownerId: record.ownerId, outlineId: record.outlineId, scopes: [...record.scopes], kind: record.kind }
  }

  async currentRevision(outlineId: string): Promise<number> {
    this.requireOutline(outlineId)
    return this.revision
  }

  async createNote(principal: BoundPrincipal, key: string, input: NotesCreateRequest): Promise<CreateNoteResult> {
    this.requireOutline(principal.outlineId)
    const requestHash = await sha256Hex(canonicalJson(input))
    const recordKey = `${principal.tokenId}:${key}`
    const replay = planCaptureReplay(this.idempotency.get(recordKey), requestHash)
    if (replay) return { response: replay, replayed: true }
    const plan = planCapture({
      state: this.state!, currentRevision: this.revision, documentVersion: 1, schemaEpoch: 1,
      principal, request: input, noteId: `note_${randomUUID()}`, eventId: `event_${randomUUID()}`,
      createdAt: new Date().toISOString(),
    })
    const context = plan.inboxCapture ? await this.agentStore.automationContext(this.outlineId) : null
    const automation = planAutomationAdmissions({
      context, capture: { noteId: plan.noteId, text: input.text, ...(input.source ? { source: input.source } : {}) },
      baseRevision: plan.revision,
      environment: {
        ownerId: this.ownerId, outlineId: this.outlineId, supportedToolIds: this.supportedAgentToolIds,
        mcpInventory: this.mcpInventory, maxAttempts: this.agentMaxAttempts,
        credentialConnected: context ? await this.credentialAvailable(this.ownerId, this.outlineId, context.compute.credentialRef) : false,
        newRunId: () => `run_${randomUUID()}`,
      },
    })
    // The note, its fixed-skill runs and any classification job land together.
    for (const admission of automation.admissions) await this.agentStore.admitRun(admission)
    if (automation.classification) {
      await this.agentStore.enqueueClassification({
        ownerId: this.ownerId, outlineId: this.outlineId, noteId: plan.noteId,
        capture: { text: input.text, ...(input.source ? { source: input.source } : {}) },
        policyRevision: automation.classification.policyRevision, baseRevision: plan.revision,
        maxAttempts: this.agentMaxAttempts,
      })
    }
    this.applyEvents([plan.event], plan.state, plan.revision)
    this.idempotency.set(recordKey, { requestHash, response: structuredClone(plan.response) })
    return { response: plan.response, replayed: false }
  }

  private applyEvents(events: EventEnvelope[], state: OutlineState, revision: number): void {
    this.events.push(...events)
    this.state = state
    this.revision = revision
    this.rebuildNoteIndex()
  }

  private completedAssetIds(ownerId: string, assetIds: string[]): Set<string> {
    return new Set(assetIds.filter((assetId) => {
      const record = this.assets.get(assetId)
      return Boolean(record?.completed && record.ownerId === ownerId)
    }))
  }

  private head() {
    return { state: this.state!, currentRevision: this.revision, documentVersion: 1, schemaEpoch: 1 }
  }

  async eventsAfter(outlineId: string, revision: number, limit: number): Promise<EventEnvelope[]> {
    this.requireOutline(outlineId)
    return this.events.filter((event) => (event.revision ?? 0) > revision).slice(0, limit).map((event) => structuredClone(event))
  }

  async checkpoint(outlineId: string) {
    this.requireOutline(outlineId)
    const state = structuredClone(this.state!)
    return {
      id: `checkpoint_${randomUUID()}`, outlineId, documentVersion: 1, schemaEpoch: 1,
      revision: this.revision, integrityHash: await sha256Hex(canonicalJson(state)), state,
    }
  }

  async acceptEvents(principal: BoundPrincipal, baseRevision: number, events: EventEnvelope[]): Promise<PushOutcome> {
    this.requireOutline(principal.outlineId)
    const ids = new Set(events.map((event) => event.id))
    const plan = planEventAcceptance({
      outlineId: principal.outlineId, ...this.head(), baseRevision, candidates: events,
      existing: new Map(this.events.filter((event) => ids.has(event.id)).map((event) => [event.id, event])),
      completedAssetIds: this.completedAssetIds(principal.ownerId, assetIdsReferencedBy(events)),
    })
    if (plan.status !== 'accepted') return plan
    if (plan.accepted.length) this.applyEvents(plan.accepted, plan.state, plan.currentRevision)
    return { status: 'accepted', acknowledgements: plan.acknowledgements, currentRevision: plan.currentRevision }
  }

  async initiateAsset(
    principal: BoundPrincipal,
    input: Omit<AssetRecord, 'ownerId' | 'storageKey' | 'completed'>,
  ): Promise<AssetRecord> {
    this.requireOutline(principal.outlineId)
    const existing = this.assets.get(input.assetId)
    if (existing) {
      if (existing.ownerId !== principal.ownerId) throw hiddenAssetError()
      if (existing.mediaType !== input.mediaType || existing.byteSize !== input.byteSize) {
        throw new RepositoryError('conflict', 'Asset metadata does not match the existing upload.')
      }
      return structuredClone(existing)
    }
    const record: AssetRecord = { ...input, ownerId: principal.ownerId, storageKey: null, completed: false }
    this.assets.set(input.assetId, record)
    return structuredClone(record)
  }

  async completeAsset(principal: BoundPrincipal, assetId: string, storageKey: string): Promise<AssetRecord> {
    const record = this.assets.get(assetId)
    if (!record || record.ownerId !== principal.ownerId) throw hiddenAssetError()
    record.storageKey = storageKey
    record.completed = true
    return structuredClone(record)
  }

  async asset(principal: BoundPrincipal, assetId: string): Promise<AssetRecord> {
    const record = this.assets.get(assetId)
    if (!record || record.ownerId !== principal.ownerId || !record.completed) throw hiddenAssetError()
    return structuredClone(record)
  }

  async runAdmissionContext(principal: BoundPrincipal, sourceNodeId: string, targetParentId: string) {
    this.requireOutline(principal.outlineId)
    const canonical = queryCanonicalOutline(this.state!)
    const source = requireLiveCanonicalNode(canonical, sourceNodeId, 'source')
    const target = requireLiveCanonicalNode(canonical, targetParentId, 'target')
    return {
      sourceText: source.text,
      context: canonical.ancestors(target.id).map((node) => node.text),
      baseRevision: this.revision,
    }
  }

  async canonicalOutline(outlineId: string) {
    this.requireOutline(outlineId)
    return queryCanonicalOutline(this.state!)
  }

  async searchOutline(outlineId: string, query: string, limit = 20) {
    this.requireOutline(outlineId)
    const needle = query.trim().toLowerCase()
    if (!needle) return []
    if (this.noteProjectorRevision !== this.revision) this.rebuildNoteIndex()
    return [...this.notes.values()].filter((note) => !note.deleted && note.text.toLowerCase().includes(needle))
      .slice(0, Math.max(1, Math.min(limit, 50))).map((note) => ({ nodeId: note.id, text: note.text.slice(0, 2_000) }))
  }

  async noteIndexStatus(outlineId: string) {
    this.requireOutline(outlineId)
    return { ready: this.noteProjectorRevision === this.revision, sourceRevision: this.noteProjectorRevision, schemaVersion: NOTE_PROJECTOR_SCHEMA_VERSION }
  }

  async commitAgentResult(runId: string, workerId: string, result: LocalRunResult, turn?: CallTurnEntries): Promise<AgentResultCommit> {
    if (isLocalAnswerResult(result)) {
      if (!turn) throw new RepositoryError('conflict', 'An answer settles a conversation turn.')
      await this.agentStore.completeAnswer(runId, workerId, localAnswerResultSchema.parse(result), turn)
      return { placement: 'answered' }
    }
    const materializable = placeableResult(result)
    await this.agentStore.persistOutput(runId, workerId, `result:${runId}`, materializable)
    const run = await this.agentStore.getRun(this.outlineId, runId)
    if (!run) throw hiddenResourceError()
    if (run.result) return { placement: 'placed', ...run.result }
    requireCommitOwnership({ status: run.status, leaseOwner: run.leaseOwner, cancelRequested: run.cancelRequestedAt !== null }, workerId)
    const replaces = run.callId && run.callTurn && run.callTurn > 1
      ? await this.agentStore.latestCallVersion(run.outlineId, run.callId, run.callTurn)
      : null
    const plan = planResultCommit({
      run: this.resultRun(run), result: materializable, targetNodeId: run.input.target.parentId, head: this.head(),
      instanceId: this.instanceId, eventId: `event_${randomUUID()}`, occurredAt: new Date().toISOString(),
      completedAssetIds: this.completedAssetIds(this.ownerId, resultImageAssetIds(materializable)), replaces,
    })
    if (plan.placement === 'unplaced') {
      await this.agentStore.completeUnplaced(runId, workerId, plan.reason, turn)
      return plan
    }
    await this.agentStore.complete(runId, workerId, `result:${runId}`, plan.settled, turn)
    this.applyEvents([plan.event], plan.state, plan.settled.lastRevision)
    return { placement: 'placed', ...plan.settled }
  }

  async placeAgentResult(principal: BoundPrincipal, runId: string, targetNodeId: string): Promise<AgentRunResult> {
    this.requireOutline(principal.outlineId)
    const run = await this.agentStore.getRun(principal.outlineId, runId)
    if (!run) throw hiddenResourceError()
    const output = await this.agentStore.output(principal.outlineId, runId)
    const plan = planPlacement({
      run: { ...this.resultRun(run), status: run.status, result: run.result }, output, targetNodeId, head: this.head(),
      instanceId: this.instanceId, eventId: `event_${randomUUID()}`, occurredAt: new Date().toISOString(),
      completedAssetIds: this.completedAssetIds(this.ownerId, output ? resultImageAssetIds(output.result) : []),
    })
    if (plan.kind === 'already_placed') return plan.result
    const placed = await this.agentStore.placeOutput(principal.outlineId, runId, plan.resultIdentity, plan.settled)
    this.applyEvents([plan.event], plan.state, plan.settled.lastRevision)
    return placed
  }

  private resultRun(run: { id: string; outlineId: string; skillId: string; input: { source: { nodeId?: string } } }) {
    // This repository holds one owner, who owns every asset and is the actor of every agent event.
    return {
      id: run.id, outlineId: run.outlineId, ownerId: this.ownerId, skillId: run.skillId,
      ...(run.input.source.nodeId ? { sourceNodeId: run.input.source.nodeId } : {}),
    }
  }

  private rebuildNoteIndex(): void {
    const visible = new Set<string>()
    for (const note of noteProjectionsFromState(this.state!)) {
      visible.add(note.id)
      this.notes.set(note.id, { ...note, deleted: false })
    }
    for (const [id, note] of this.notes) {
      if (!visible.has(id)) this.notes.set(id, { ...note, deleted: true })
    }
    this.noteProjectorRevision = this.revision
  }

  private requireOutline(outlineId: string): void {
    if (!this.outlineId || outlineId !== this.outlineId) {
      throw new RepositoryError('authorization_denied', 'The requested resource is unavailable.')
    }
  }
}

function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}

function hiddenAssetError(): RepositoryError {
  return hiddenResourceError()
}
