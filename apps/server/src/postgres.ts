import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Pool, PoolClient, QueryResultRow } from 'pg'
import { canonicalJson, parseEventEnvelope, sha256Hex, type EventEnvelope, type OutlineState } from '@forage/domain'
import type { NotesCreateRequest, NotesCreateResponse } from '@forage/protocol'
import { createOutlineSchema, findSystemNode, queryCanonicalOutline } from '@forage/document'
import {
  type AgentResultCommit,
  type BootstrapResult,
  type AssetRecord,
  type CreateNoteResult,
  type Principal,
  type PushOutcome,
  type ServerRepository,
  type TokenScope,
  type BoundPrincipal,
} from './repository.js'
import { RepositoryError, hiddenResourceError } from './errors.js'
import { PostgresAgentStore } from './postgresAgentStore.js'
import type { AgentRunResult, CallTurnEntries } from './agentStore.js'
import { isLocalAnswerResult, localAnswerResultSchema, type LocalRunResult, type McpConnection } from '@forage/agent-contracts'
import { planCapture, planCaptureReplay } from './domain/capture.js'
import { planAutomationAdmissions } from './domain/automation.js'
import { assetIdsReferencedBy, planEventAcceptance } from './domain/acceptance.js'
import {
  placeableResult, planPlacement, planResultCommit, requireCommitOwnership, resultImageAssetIds, type OutlineHead,
} from './domain/result.js'
import {
  NOTE_PROJECTOR_SCHEMA_VERSION, noteProjectionsFromState, referencedAssetIds, requireLiveCanonicalNode,
} from './domain/outline.js'

/** How many read-written checkpoints an outline keeps besides its seed checkpoint. */
const RETAINED_READ_CHECKPOINTS = 1

export class PostgresServerRepository implements ServerRepository {
  readonly instanceId: string
  readonly agentStore: PostgresAgentStore
  private readonly supportedAgentToolIds: string[]
  private readonly mcpInventory: McpConnection[]
  private readonly agentMaxAttempts: number

  constructor(
    private readonly pool: Pool,
    options: {
      instanceId: string; supportedAgentToolIds?: string[]; agentMaxAttempts?: number
      mcpInventory?: McpConnection[]
    },
  ) {
    this.instanceId = options.instanceId
    this.agentStore = new PostgresAgentStore(pool)
    this.supportedAgentToolIds = options.supportedAgentToolIds ?? []
    this.mcpInventory = options.mcpInventory ?? []
    this.agentMaxAttempts = options.agentMaxAttempts ?? 3
  }

  async ready(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1')
      return true
    } catch {
      return false
    }
  }

  async bootstrapOwner(email: string): Promise<BootstrapResult> {
    return this.transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [0x464f5241])
      const existing = await client.query('SELECT id FROM owners LIMIT 1')
      if (existing.rowCount) throw new Error('The one-owner server is already bootstrapped.')

      const ownerId = `owner_${randomUUID()}`
      await client.query('INSERT INTO owners(id, email) VALUES ($1, $2)', [ownerId, email])
      const apiToken = await this.issueToken(client, ownerId, null, 'api', 'External note capture', ['notes:create'])
      const deviceToken = await this.issueToken(
        client, ownerId, null, 'device', 'Initial desktop',
        ['sync', 'agents:read', 'agents:execute', 'agents:manage'],
      )
      return { ownerId, apiToken, deviceToken }
    })
  }

  async claimOutline(
    principal: Principal,
    input: { outlineId: string; name: string },
  ): Promise<{ outlineId: string; state: 'seeding' | 'ready' }> {
    return this.transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [0x464f5242])
      const existing = await client.query<{ id: string; state: 'seeding' | 'ready' }>(
        'SELECT id, state FROM outlines WHERE owner_id = $1', [principal.ownerId],
      )
      const current = existing.rows[0]
      if (current) {
        if (current.id !== input.outlineId || principal.outlineId !== current.id) {
          throw new RepositoryError('outline_already_seeded', 'This server already holds an outline.')
        }
        return { outlineId: current.id, state: current.state }
      }
      await client.query(
        `INSERT INTO outlines(id, owner_id, name, api_inbox_id, state) VALUES ($1, $2, $3, NULL, 'seeding')`,
        [input.outlineId, principal.ownerId, input.name],
      )
      // Every credential the owner already holds attaches to the outline they have just
      // claimed. Binding only the claiming device would strand the capture token forever.
      await client.query(
        'UPDATE credentials SET outline_id = $2 WHERE owner_id = $1 AND outline_id IS NULL',
        [principal.ownerId, input.outlineId],
      )
      return { outlineId: input.outlineId, state: 'seeding' as const }
    })
  }

  async outlineState(outlineId: string): Promise<'seeding' | 'ready'> {
    const result = await this.pool.query<{ state: 'seeding' | 'ready' }>(
      'SELECT state FROM outlines WHERE id = $1', [outlineId],
    )
    if (!result.rows[0]) throw hiddenResourceError()
    return result.rows[0].state
  }

  async seedOutline(
    principal: BoundPrincipal,
    state: OutlineState,
  ): Promise<{ outlineId: string; revision: number; integrityHash: string }> {
    const outlineId = principal.outlineId
    const integrityHash = await sha256Hex(canonicalJson(state))
    return this.transaction(async (client) => {
      const outline = await client.query<{ state: 'seeding' | 'ready'; document_version: number }>(
        'SELECT state, document_version FROM outlines WHERE id = $1 AND owner_id = $2 FOR UPDATE',
        [outlineId, principal.ownerId],
      )
      if (!outline.rows[0]) throw hiddenResourceError()
      if (outline.rows[0].state === 'ready') {
        const existing = await client.query<{ integrity_hash: string }>(
          'SELECT integrity_hash FROM outline_checkpoints WHERE outline_id = $1 AND revision = 0',
          [outlineId],
        )
        if (existing.rows[0]?.integrity_hash === integrityHash) {
          return { outlineId, revision: 0, integrityHash }
        }
        throw new RepositoryError('outline_already_seeded', 'This outline has already been seeded.')
      }

      const referenced = [...referencedAssetIds(state)]
      if (referenced.length) {
        const complete = await client.query<{ asset_id: string }>(
          'SELECT asset_id FROM assets WHERE owner_id = $1 AND completed_at IS NOT NULL AND asset_id = ANY($2::text[])',
          [principal.ownerId, referenced],
        )
        const uploaded = new Set(complete.rows.map((row) => row.asset_id))
        const missing = referenced.filter((assetId) => !uploaded.has(assetId))
        if (missing.length) {
          throw new RepositoryError('conflict', `The seed references assets that are not uploaded: ${missing.join(', ')}`)
        }
      }

      const inbox = findSystemNode(createOutlineSchema().nodeFromJSON(state.doc), 'inbox')
      if (!inbox) throw new RepositoryError('conflict', 'The seed document has no Inbox node.')

      await client.query(
        'INSERT INTO outline_projections(outline_id, revision, state) VALUES ($1, 0, $2)',
        [outlineId, state],
      )
      await client.query(
        `INSERT INTO outline_checkpoints
         (id, outline_id, revision, document_version, schema_epoch, state, integrity_hash)
         VALUES ($1, $2, 0, $3, $4, $5, $6)`,
        [`checkpoint_${randomUUID()}`, outlineId, outline.rows[0].document_version, state.schemaEpoch, state, integrityHash],
      )
      await client.query(
        `UPDATE outlines SET state = 'ready', api_inbox_id = $2, schema_epoch = $3 WHERE id = $1`,
        [outlineId, inbox.id, state.schemaEpoch],
      )
      await this.rebuildNoteIndex(client, outlineId, state, 0)
      return { outlineId, revision: 0, integrityHash }
    })
  }

  private async issueToken(
    client: PoolClient,
    ownerId: string,
    outlineId: string | null,
    kind: 'api' | 'device',
    name: string,
    scopes: TokenScope[],
  ): Promise<string> {
    const secret = `fg_${kind}_${randomBytes(32).toString('base64url')}`
    await client.query(
      `INSERT INTO credentials(id, owner_id, outline_id, kind, name, secret_hash, scopes)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [`token_${randomUUID()}`, ownerId, outlineId, kind, name, hashSecret(secret), scopes],
    )
    return secret
  }

  async authenticate(secret: string, scope: TokenScope): Promise<Principal> {
    const result = await this.pool.query<CredentialRow>(
      `UPDATE credentials SET last_used_at = now()
       WHERE secret_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
       RETURNING id, owner_id, outline_id, kind, scopes`,
      [hashSecret(secret)],
    )
    const row = result.rows[0]
    if (!row) throw new RepositoryError('authentication_required', 'Authentication is required.')
    if (!row.scopes.includes(scope)) {
      throw new RepositoryError('authorization_denied', 'The token does not have the required scope.')
    }
    return {
      tokenId: row.id, ownerId: row.owner_id, outlineId: row.outline_id,
      kind: row.kind, scopes: row.scopes,
    }
  }

  async currentRevision(outlineId: string): Promise<number> {
    const result = await this.pool.query<{ current_revision: string }>(
      'SELECT current_revision FROM outlines WHERE id = $1', [outlineId],
    )
    if (!result.rows[0]) throw hiddenResourceError()
    return Number(result.rows[0].current_revision)
  }

  async createNote(principal: BoundPrincipal, key: string, input: NotesCreateRequest): Promise<CreateNoteResult> {
    // The whole capture is one transaction that makes no outbound call: a policy that needs a
    // dispatcher model only records a classification job here, which a worker runs later.
    return this.transaction(async (client) => {
      await this.recheckCredential(client, principal)
      const outline = await this.lockOutlineRow(client, principal.outlineId)
      const requestHash = await sha256Hex(canonicalJson(input))
      const previous = await client.query<{ request_hash: string; response: NotesCreateResponse }>(
        `SELECT request_hash, response FROM idempotency_records
         WHERE credential_id = $1 AND key = $2 FOR UPDATE`,
        [principal.tokenId, key],
      )
      const replay = planCaptureReplay(
        previous.rows[0] ? { requestHash: previous.rows[0].request_hash, response: previous.rows[0].response } : undefined,
        requestHash,
      )
      if (replay) return { response: replay, replayed: true }

      const head = await this.lockedHead(client, principal.outlineId, outline)
      const plan = planCapture({
        ...head, principal, request: input, noteId: `note_${randomUUID()}`, eventId: `event_${randomUUID()}`,
        createdAt: new Date().toISOString(),
      })
      await this.persistEvents(client, principal.outlineId, [plan.event], plan.state, plan.revision)
      await client.query(
        `INSERT INTO idempotency_records(credential_id, key, request_hash, response)
         VALUES ($1, $2, $3, $4)`,
        [principal.tokenId, key, requestHash, plan.response],
      )
      if (plan.inboxCapture) {
        const context = await this.agentStore.automationContextIn(client, principal.outlineId)
        const capture = { text: input.text, ...(input.source ? { source: input.source } : {}) }
        const automation = planAutomationAdmissions({
          context, capture: { noteId: plan.noteId, ...capture }, baseRevision: plan.revision,
          environment: {
            ownerId: principal.ownerId, outlineId: principal.outlineId, supportedToolIds: this.supportedAgentToolIds,
            mcpInventory: this.mcpInventory, maxAttempts: this.agentMaxAttempts,
            credentialConnected: context ? await this.agentStore.providerCredentialConnectedIn(client, {
              id: context.compute.credentialRef, ownerId: principal.ownerId, outlineId: principal.outlineId,
              provider: context.compute.provider,
            }) : false,
            newRunId: () => `run_${randomUUID()}`,
          },
        })
        for (const admission of automation.admissions) await this.agentStore.admitRunIn(client, admission)
        if (automation.classification) {
          await this.agentStore.enqueueClassificationIn(client, {
            ownerId: principal.ownerId, outlineId: principal.outlineId, noteId: plan.noteId, capture,
            policyRevision: automation.classification.policyRevision, baseRevision: plan.revision,
            maxAttempts: this.agentMaxAttempts,
          })
        }
      }
      return { response: plan.response, replayed: false }
    })
  }

  async eventsAfter(outlineId: string, revision: number, limit: number): Promise<EventEnvelope[]> {
    const result = await this.pool.query<EventRow>(
      `SELECT * FROM outline_events WHERE outline_id = $1 AND revision > $2
       ORDER BY revision ASC LIMIT $3`,
      [outlineId, revision, limit],
    )
    return result.rows.map(eventFromRow)
  }

  async checkpoint(outlineId: string) {
    const result = await this.pool.query<{ revision: string; state: OutlineState; document_version: number; schema_epoch: number }>(
      `SELECT p.revision, p.state, o.document_version, o.schema_epoch
       FROM outline_projections p JOIN outlines o ON o.id = p.outline_id WHERE p.outline_id = $1`,
      [outlineId],
    )
    const row = result.rows[0]
    if (!row) throw hiddenResourceError()
    const checkpoint = {
      id: `checkpoint_${randomUUID()}`, outlineId, revision: Number(row.revision),
      documentVersion: row.document_version, schemaEpoch: row.schema_epoch,
      integrityHash: await sha256Hex(canonicalJson(row.state)), state: row.state,
    }
    await this.pool.query(
      `INSERT INTO outline_checkpoints
       (id, outline_id, revision, document_version, schema_epoch, state, integrity_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (outline_id, revision, schema_epoch) DO NOTHING`,
      [checkpoint.id, outlineId, checkpoint.revision, checkpoint.documentVersion,
        checkpoint.schemaEpoch, checkpoint.state, checkpoint.integrityHash],
    )
    // Every read at a new revision writes a checkpoint. Keep the seed checkpoint, which makes
    // re-seeding idempotent, and the newest ones; drop the rest so reads cannot grow the table.
    await this.pool.query(
      `DELETE FROM outline_checkpoints WHERE outline_id = $1 AND revision > 0 AND revision NOT IN (
         SELECT revision FROM outline_checkpoints WHERE outline_id = $1 AND revision > 0
         ORDER BY revision DESC LIMIT $2
       )`,
      [outlineId, RETAINED_READ_CHECKPOINTS],
    )
    return checkpoint
  }

  async acceptEvents(principal: BoundPrincipal, baseRevision: number, events: EventEnvelope[]): Promise<PushOutcome> {
    return this.transaction(async (client) => {
      await this.recheckCredential(client, principal)
      // Staleness is decided here, under the outline lock, so a competing writer cannot land
      // between the check and the write.
      const outline = await this.lockOutlineRow(client, principal.outlineId)
      const existing = events.length
        ? await client.query<EventRow>('SELECT * FROM outline_events WHERE id = ANY($1::text[])', [events.map((event) => event.id)])
        : { rows: [] as EventRow[] }
      const head = await this.lockedHead(client, principal.outlineId, outline)
      const plan = planEventAcceptance({
        outlineId: principal.outlineId, ...head, baseRevision, candidates: events,
        existing: new Map(existing.rows.map((row) => [row.id, eventFromRow(row)])),
        completedAssetIds: await this.completedAssetIds(client, principal.ownerId, assetIdsReferencedBy(events)),
      })
      if (plan.status !== 'accepted') return plan
      if (plan.accepted.length) {
        await this.persistEvents(client, principal.outlineId, plan.accepted, plan.state, plan.currentRevision)
      }
      return { status: 'accepted' as const, acknowledgements: plan.acknowledgements, currentRevision: plan.currentRevision }
    })
  }

  async initiateAsset(
    principal: BoundPrincipal,
    input: Omit<AssetRecord, 'ownerId' | 'storageKey' | 'completed'>,
  ): Promise<AssetRecord> {
    const result = await this.pool.query<AssetRow>(
      `INSERT INTO assets(asset_id, owner_id, media_type, byte_size, storage_key)
       VALUES ($1, $2, $3, $4, $1)
       ON CONFLICT (asset_id) DO UPDATE SET asset_id = assets.asset_id
       RETURNING asset_id, owner_id, media_type, byte_size, storage_key, completed_at`,
      [input.assetId, principal.ownerId, input.mediaType, input.byteSize],
    )
    const record = assetFromRow(result.rows[0])
    if (record.ownerId !== principal.ownerId) throw hiddenResourceError()
    if (record.mediaType !== input.mediaType || record.byteSize !== input.byteSize) {
      throw new RepositoryError('conflict', 'Asset metadata does not match the existing upload.')
    }
    return record
  }

  async completeAsset(principal: BoundPrincipal, assetId: string, storageKey: string): Promise<AssetRecord> {
    const result = await this.pool.query<AssetRow>(
      `UPDATE assets SET storage_key = $3, completed_at = COALESCE(completed_at, now())
       WHERE asset_id = $1 AND owner_id = $2
       RETURNING asset_id, owner_id, media_type, byte_size, storage_key, completed_at`,
      [assetId, principal.ownerId, storageKey],
    )
    if (!result.rows[0]) throw hiddenResourceError()
    return assetFromRow(result.rows[0])
  }

  async asset(principal: BoundPrincipal, assetId: string): Promise<AssetRecord> {
    const result = await this.pool.query<AssetRow>(
      `SELECT asset_id, owner_id, media_type, byte_size, storage_key, completed_at
       FROM assets WHERE asset_id = $1 AND owner_id = $2 AND completed_at IS NOT NULL`,
      [assetId, principal.ownerId],
    )
    if (!result.rows[0]) throw hiddenResourceError()
    return assetFromRow(result.rows[0])
  }

  async runAdmissionContext(principal: BoundPrincipal, sourceNodeId: string, targetParentId: string) {
    const projection = await this.canonicalProjection(this.pool, principal.outlineId)
    const canonical = queryCanonicalOutline(projection.state)
    const source = requireLiveCanonicalNode(canonical, sourceNodeId, 'source')
    const target = requireLiveCanonicalNode(canonical, targetParentId, 'target')
    return {
      sourceText: source.text,
      context: canonical.ancestors(target.id).map((note) => note.text),
      baseRevision: projection.revision,
    }
  }

  async canonicalOutline(outlineId: string) {
    return queryCanonicalOutline((await this.canonicalProjection(this.pool, outlineId)).state)
  }

  async searchOutline(outlineId: string, query: string, limit = 20) {
    const status = await this.noteIndexStatus(outlineId)
    if (!status.ready) {
      const projection = await this.canonicalProjection(this.pool, outlineId)
      const needle = query.trim().toLocaleLowerCase()
      return queryCanonicalOutline(projection.state).nodes()
        .filter((node) => node.text.toLocaleLowerCase().includes(needle))
        .slice(0, Math.max(1, Math.min(limit, 50)))
        .map((node) => ({ nodeId: node.id, text: node.text.slice(0, 2_000) }))
    }
    const result = await this.pool.query<{ id: string; text_content: string }>(
      `SELECT id,text_content FROM note_projections WHERE outline_id=$1 AND deleted=false
       AND text_content ILIKE $2 ORDER BY created_at DESC LIMIT $3`,
      [outlineId, `%${query.trim().replace(/[\\%_]/g, '\\$&')}%`, Math.max(1, Math.min(limit, 50))],
    )
    return result.rows.map((row) => ({ nodeId: row.id, text: row.text_content.slice(0, 2_000) }))
  }

  async noteIndexStatus(outlineId: string) {
    const result = await this.pool.query<{ source_revision: string; schema_version: number; current_revision: string; rebuild_status: string }>(
      `SELECT s.source_revision,s.schema_version,s.rebuild_status,o.current_revision
       FROM outlines o LEFT JOIN note_projection_status s ON s.outline_id=o.id WHERE o.id=$1`,
      [outlineId],
    )
    const row = result.rows[0]
    if (!row) throw hiddenResourceError()
    const sourceRevision = Number(row.source_revision ?? -1)
    return {
      ready: row.rebuild_status === 'ready' && row.schema_version === NOTE_PROJECTOR_SCHEMA_VERSION && sourceRevision === Number(row.current_revision),
      sourceRevision,
      schemaVersion: row.schema_version ?? 0,
    }
  }

  async reconcileNoteProjections(): Promise<number> {
    const outlines = await this.pool.query<{
      outline_id: string; revision: string; current_revision: string; state: OutlineState
      source_revision: string | null; schema_version: number | null; rebuild_status: string | null; note_count: string
    }>(
      `SELECT p.outline_id,p.revision,p.state,o.current_revision,
          s.source_revision,s.schema_version,s.rebuild_status,
          (SELECT count(*) FROM note_projections n WHERE n.outline_id=p.outline_id AND n.deleted=false) AS note_count
       FROM outline_projections p
       JOIN outlines o ON o.id=p.outline_id
       LEFT JOIN note_projection_status s ON s.outline_id=p.outline_id`,
    )
    const stale = outlines.rows.filter((outline) => {
      const expectedCount = noteProjectionsFromState(outline.state).length
      return outline.rebuild_status !== 'ready'
        || outline.schema_version !== NOTE_PROJECTOR_SCHEMA_VERSION
        || Number(outline.source_revision ?? -1) !== Number(outline.revision)
        || Number(outline.revision) !== Number(outline.current_revision)
        || Number(outline.note_count) !== expectedCount
    })
    for (const outline of stale) {
      await this.transaction(async (client) => {
        const current = await this.canonicalProjection(client, outline.outline_id, true)
        await this.rebuildNoteIndex(client, outline.outline_id, current.state, current.revision)
      })
    }
    return stale.length
  }

  async commitAgentResult(runId: string, workerId: string, rawResult: LocalRunResult, turn?: CallTurnEntries): Promise<AgentResultCommit> {
    if (isLocalAnswerResult(rawResult)) {
      if (!turn) throw new RepositoryError('conflict', 'An answer settles a conversation turn.')
      await this.agentStore.completeAnswer(runId, workerId, localAnswerResultSchema.parse(rawResult), turn)
      return { placement: 'answered' }
    }
    const result = placeableResult(rawResult)
    await this.agentStore.persistOutput(runId, workerId, `result:${runId}`, result)
    const committed = await this.transaction(async (client): Promise<AgentResultCommit> => {
      const locked = await this.agentStore.lockRunForCommitIn(client, runId)
      if (!locked) throw hiddenResourceError()
      const { run } = locked
      if (locked.existing) return { placement: 'placed', ...locked.existing }
      requireCommitOwnership(run, workerId)
      const outline = await this.lockOutlineRow(client, run.outlineId)
      const head = await this.lockedHead(client, run.outlineId, outline)
      // A call's later revision replaces the version before it in the same event.
      const replaces = run.callId && run.callTurn && run.callTurn > 1
        ? await this.agentStore.latestCallVersionIn(client, run.outlineId, run.callId, run.callTurn)
        : null
      const plan = planResultCommit({
        run: resultRun(run), result, targetNodeId: run.input.target.parentId, head,
        instanceId: this.instanceId, eventId: `event_${randomUUID()}`, occurredAt: new Date().toISOString(),
        completedAssetIds: await this.completedAssetIds(client, run.ownerId, resultImageAssetIds(result)), replaces,
      })
      if (plan.placement === 'unplaced') return plan
      await this.persistEvents(client, run.outlineId, [plan.event], plan.state, plan.settled.lastRevision)
      await this.agentStore.settlePlacedIn(client, run, `result:${runId}`, plan.settled, turn)
      return { placement: 'placed', ...plan.settled }
    })
    if (committed.placement === 'unplaced') {
      await this.agentStore.completeUnplaced(runId, workerId, committed.reason, turn)
    }
    return committed
  }

  async placeAgentResult(principal: BoundPrincipal, runId: string, targetNodeId: string): Promise<AgentRunResult> {
    return this.transaction(async (client) => {
      const locked = await this.agentStore.lockRunForPlacementIn(client, principal.outlineId, runId)
      if (!locked) throw hiddenResourceError()
      const { run, output } = locked
      const outline = await this.lockOutlineRow(client, run.outlineId)
      const head = await this.lockedHead(client, run.outlineId, outline)
      const plan = planPlacement({
        run: { ...resultRun(run), status: run.status, result: locked.existing }, output, targetNodeId, head,
        instanceId: this.instanceId, eventId: `event_${randomUUID()}`, occurredAt: new Date().toISOString(),
        completedAssetIds: await this.completedAssetIds(
          client, run.ownerId, output ? referencedAssetIds(output.result) : [],
        ),
      })
      if (plan.kind === 'already_placed') return plan.result
      await this.persistEvents(client, run.outlineId, [plan.event], plan.state, plan.settled.lastRevision)
      await this.agentStore.markPlacedIn(client, runId, plan.resultIdentity, plan.settled, targetNodeId)
      return plan.settled
    })
  }

  /** The referenced assets this owner has finished uploading. */
  private async completedAssetIds(client: PoolClient, ownerId: string, assetIds: string[]): Promise<Set<string>> {
    if (assetIds.length === 0) return new Set()
    const result = await client.query<{ asset_id: string }>(
      `SELECT asset_id FROM assets WHERE owner_id = $1 AND completed_at IS NOT NULL
       AND asset_id = ANY($2::text[])`,
      [ownerId, assetIds],
    )
    return new Set(result.rows.map((row) => row.asset_id))
  }

  /** The canonical document state, locked for a writer that already holds the outline row. */
  private async lockedHead(
    client: PoolClient, outlineId: string,
    outline: { current_revision: string; document_version: number; schema_epoch: number },
  ): Promise<OutlineHead> {
    const projection = await this.canonicalProjection(client, outlineId, true)
    return {
      state: projection.state, currentRevision: Number(outline.current_revision),
      documentVersion: outline.document_version, schemaEpoch: outline.schema_epoch,
    }
  }

  /** Append accepted events and move the projection, revision and note index to the planned state. */
  private async persistEvents(
    client: PoolClient, outlineId: string, events: EventEnvelope[], state: OutlineState, revision: number,
  ): Promise<void> {
    for (const event of events) await this.insertEvent(client, event)
    await client.query(
      `UPDATE outline_projections SET revision = $2, state = $3, updated_at = now() WHERE outline_id = $1`,
      [outlineId, revision, state],
    )
    await client.query('UPDATE outlines SET current_revision = $2 WHERE id = $1', [outlineId, revision])
    await this.rebuildNoteIndex(client, outlineId, state, revision)
  }

  private async recheckCredential(client: PoolClient, principal: Principal): Promise<void> {
    const result = await client.query(
      `SELECT id FROM credentials WHERE id = $1 AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > now()) FOR SHARE`,
      [principal.tokenId],
    )
    if (!result.rowCount) throw new RepositoryError('authentication_required', 'Authentication is required.')
  }

  private async insertEvent(client: PoolClient, event: EventEnvelope): Promise<void> {
    await client.query(
      `INSERT INTO outline_events
       (id, outline_id, revision, base_revision, event_type, event_version, document_version,
        schema_epoch, actor_id, device_id, origin, change_group_id, payload, occurred_at, agent_provenance)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [event.id, event.outlineId, event.revision, event.baseRevision, event.type, event.eventVersion,
        event.documentVersion, event.schemaEpoch, event.actorId, event.deviceId, event.origin,
        event.changeGroupId ?? null, event.payload, event.occurredAt, event.agentProvenance ?? null],
    )
  }

  private async rebuildNoteIndex(client: PoolClient, outlineId: string, state: OutlineState, revision: number): Promise<void> {
    const notes = noteProjectionsFromState(state).map((note) => ({ id: note.id, parent_id: note.parentId, text_content: note.text }))
    await client.query(
      `INSERT INTO note_projection_status(outline_id,source_revision,schema_version,rebuild_status,updated_at)
       VALUES ($1,$2,$3,'rebuilding',now())
       ON CONFLICT (outline_id) DO UPDATE SET rebuild_status='rebuilding',updated_at=now()`,
      [outlineId, revision, NOTE_PROJECTOR_SCHEMA_VERSION],
    )
    await client.query('DELETE FROM note_projections WHERE outline_id=$1', [outlineId])
    await client.query(
      `INSERT INTO note_projections(outline_id, id, parent_id, text_content, deleted, created_at)
       SELECT $1, note.id, note.parent_id, note.text_content, false, now()
       FROM jsonb_to_recordset($2::jsonb) AS note(id text, parent_id text, text_content text)
       ON CONFLICT (outline_id, id) DO UPDATE SET
         parent_id = EXCLUDED.parent_id,
         text_content = EXCLUDED.text_content,
         deleted = false`,
      [outlineId, JSON.stringify(notes)],
    )
    await client.query(
      `UPDATE note_projection_status SET source_revision=$2,schema_version=$3,rebuild_status='ready',updated_at=now()
       WHERE outline_id=$1`,
      [outlineId, revision, NOTE_PROJECTOR_SCHEMA_VERSION],
    )
  }

  /**
   * Every outline writer takes the outline row before the projection row. Taking them in the
   * opposite order deadlocks against a concurrent push or capture.
   */
  private async lockOutlineRow(
    client: PoolClient, outlineId: string,
  ): Promise<{ current_revision: string; document_version: number; schema_epoch: number }> {
    const outline = await client.query<{ current_revision: string; document_version: number; schema_epoch: number }>(
      'SELECT current_revision, document_version, schema_epoch FROM outlines WHERE id = $1 FOR UPDATE', [outlineId],
    )
    if (!outline.rows[0]) throw hiddenResourceError()
    return outline.rows[0]
  }

  private async canonicalProjection(
    connection: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>,
    outlineId: string,
    lock = false,
  ): Promise<{ state: OutlineState; revision: number }> {
    const result = await connection.query<{ state: OutlineState; revision: string }>(
      `SELECT p.state, p.revision FROM outline_projections p
       JOIN outlines o ON o.id=p.outline_id AND o.current_revision=p.revision
       WHERE p.outline_id=$1${lock ? ' FOR UPDATE OF p' : ''}`,
      [outlineId],
    )
    if (!result.rows[0]) {
      throw new RepositoryError('outline_not_synchronized', 'The canonical outline projection is not synchronized.', 'synchronize_outline')
    }
    return { state: result.rows[0].state, revision: Number(result.rows[0].revision) }
  }

  private async transaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const result = await operation(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }
}

interface CredentialRow extends QueryResultRow {
  id: string
  owner_id: string
  outline_id: string
  kind: 'api' | 'device'
  scopes: TokenScope[]
}

interface EventRow extends QueryResultRow {
  id: string; outline_id: string; revision: string; base_revision: string; event_type: string
  event_version: number; document_version: number; schema_epoch: number; actor_id: string
  device_id: string; origin: EventEnvelope['origin']; change_group_id: string | null
  payload: Record<string, unknown>; occurred_at: Date
  agent_provenance: EventEnvelope['agentProvenance'] | null
}

interface AssetRow extends QueryResultRow {
  asset_id: string
  owner_id: string
  media_type: AssetRecord['mediaType']
  byte_size: string
  storage_key: string
  completed_at: Date | null
}

function assetFromRow(row: AssetRow): AssetRecord {
  return {
    assetId: row.asset_id,
    ownerId: row.owner_id,
    mediaType: row.media_type,
    byteSize: Number(row.byte_size),
    storageKey: row.storage_key,
    completed: row.completed_at !== null,
  }
}

function eventFromRow(row: EventRow): EventEnvelope {
  return parseEventEnvelope({
    id: row.id, outlineId: row.outline_id, revision: Number(row.revision),
    baseRevision: Number(row.base_revision), type: row.event_type,
    eventVersion: row.event_version, documentVersion: row.document_version,
    schemaEpoch: row.schema_epoch, actorId: row.actor_id, deviceId: row.device_id,
    origin: row.origin, changeGroupId: row.change_group_id ?? undefined,
    agentProvenance: row.agent_provenance ?? undefined,
    payload: row.payload, occurredAt: row.occurred_at.toISOString(),
  })
}

function resultRun(run: { id: string; outlineId: string; ownerId: string; input: { skill: { id: string }; source: { nodeId?: string } } }) {
  return {
    id: run.id, outlineId: run.outlineId, ownerId: run.ownerId, skillId: run.input.skill.id,
    ...(run.input.source.nodeId ? { sourceNodeId: run.input.source.nodeId } : {}),
  }
}

function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}
