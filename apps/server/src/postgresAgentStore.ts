import { openPostgresDurableExecution } from './postgresDurableStorage.js'
import type { Pool, PoolClient, QueryResultRow } from 'pg'
import { randomUUID } from 'node:crypto'
import { RETRYABLE_RUN_STATUSES, resolveMaxAttempts } from './domain/admission.js'
import type { AutomationContext } from './domain/automation.js'
import {
  activityEventSchema,
  portableAgentConfigurationSchema,
  supportedAgentConfigurationSchema,
  computeProfileSchema,
  migrateAgentConfiguration,
  runInputSchema,
  runStatusSchema,
  type ActivityEvent,
  type PortableAgentConfiguration,
  type SupportedAgentConfiguration,
  type ComputeProfile,
  type LocalAnswerResult,
  type RunInput,
  type RunStatus,
  type StructuredResult,
} from '@forage/agent-contracts'
import { automationPolicySetSchema, type AutomationPolicySet } from '@forage/protocol'
import { canonicalJson } from '@forage/domain'
import {
  AgentStoreError,
  CONVERSATION_UNAVAILABLE_MESSAGE,
  CALL_BUSY_MESSAGE,
  TURN_CONFLICT_MESSAGE,
  requireNextTurn,
  type AdmitRunInput,
  type AgentRunRecord,
  type AgentRunResult,
  type AgentStore,
  type CaptureClassificationJob,
  type NewClassificationJob,
  decodeRunCursor,
  type CallTurnEntries,
  type CallVersion,
  type PublishedAutomation,
  type PublishedConfiguration,
  type PublishedComputeProfile,
} from './agentStore.js'

export class PostgresAgentStore implements AgentStore {
  openDurableExecution(runId: string, workerId: string) {
    return openPostgresDurableExecution(this.pool, runId, workerId)
  }

  constructor(private readonly pool: Pool) {}

  async currentConfiguration(outlineId: string): Promise<PublishedConfiguration | null> {
    const result = await this.pool.query<{ configuration: unknown; published_at: Date }>(
      'SELECT configuration, published_at FROM agent_configuration_revisions WHERE outline_id = $1 ORDER BY revision DESC LIMIT 1', [outlineId],
    )
    return result.rows[0] ? { configuration: normalizeConfiguration(result.rows[0].configuration), publishedAt: result.rows[0].published_at.toISOString() } : null
  }

  async publishConfiguration(
    outlineId: string, baseRevision: number, configuration: SupportedAgentConfiguration, publishedBy?: string,
    options: { initialComputeProfile?: ComputeProfile } = {},
  ): Promise<PublishedConfiguration> {
    if (!publishedBy) throw new AgentStoreError('invalid_state', 'Publishing credential is required.')
    const parsed = normalizeConfiguration(configuration)
    return this.transaction(async (client) => {
      await lockOutline(client, outlineId)
      const current = await currentRevision(client, 'agent_configuration_revisions', outlineId)
      if (current !== baseRevision || parsed.revision !== baseRevision + 1) throw new AgentStoreError('conflict', 'Agent configuration revision conflict.')
      const result = await client.query<{ published_at: Date }>(
        `INSERT INTO agent_configuration_revisions(outline_id, revision, configuration, published_by)
         VALUES ($1,$2,$3,$4) RETURNING published_at`, [outlineId, parsed.revision, parsed, publishedBy],
      )
      if (options.initialComputeProfile) {
        const existing = await client.query('SELECT 1 FROM agent_compute_profiles WHERE outline_id=$1', [outlineId])
        if (!existing.rowCount) await this.writeComputeProfile(client, outlineId, 0, options.initialComputeProfile, publishedBy)
      }
      return { configuration: parsed, publishedAt: result.rows[0]!.published_at.toISOString() }
    })
  }

  async automationContext(outlineId: string): Promise<AutomationContext | null> {
    return this.automationContextIn(this.pool, outlineId)
  }

  /** The automation context as the caller's transaction sees it. */
  async automationContextIn(connection: Queryable, outlineId: string): Promise<AutomationContext | null> {
    const configuration = await connection.query<{ configuration: unknown }>(
      'SELECT configuration FROM agent_configuration_revisions WHERE outline_id=$1 ORDER BY revision DESC LIMIT 1', [outlineId],
    )
    const automation = await connection.query<{ policies: unknown }>(
      'SELECT policies FROM agent_automation_revisions WHERE outline_id=$1 ORDER BY revision DESC LIMIT 1', [outlineId],
    )
    const compute = await connection.query<ComputeProfileRow>(
      'SELECT revision,provider,model_id,credential_reference,updated_at FROM agent_compute_profiles WHERE outline_id=$1', [outlineId],
    )
    if (!configuration.rows[0] || !automation.rows[0] || !compute.rows[0]) return null
    return {
      configuration: normalizeConfiguration(configuration.rows[0].configuration),
      policies: automationPolicySetSchema.parse(automation.rows[0].policies),
      compute: computeProfileFromRow(compute.rows[0]),
    }
  }

  /** Whether a provider credential is connected for this owner, outline and provider. */
  async providerCredentialConnectedIn(
    connection: Queryable, credential: { id: string; ownerId: string; outlineId: string; provider: string },
  ): Promise<boolean> {
    const result = await connection.query(
      `SELECT id FROM agent_provider_credentials WHERE id=$1 AND owner_id=$2 AND outline_id=$3 AND status='connected' AND provider=$4`,
      [credential.id, credential.ownerId, credential.outlineId, credential.provider],
    )
    return Boolean(result.rowCount)
  }

  private async writeComputeProfile(
    client: PoolClient, outlineId: string, baseRevision: number, profile: ComputeProfile, publishedBy: string,
  ): Promise<PublishedComputeProfile> {
    const parsed = computeProfileSchema.parse(profile)
    const current = await client.query<{ revision: string }>('SELECT revision FROM agent_compute_profiles WHERE outline_id=$1', [outlineId])
    if (Number(current.rows[0]?.revision ?? 0) !== baseRevision || parsed.revision !== baseRevision + 1) {
      throw new AgentStoreError('conflict', 'Compute profile revision conflict.')
    }
    const result = await client.query<{ updated_at: Date }>(
      `INSERT INTO agent_compute_profiles(outline_id,revision,provider,model_id,credential_reference,updated_by)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (outline_id) DO UPDATE SET revision=EXCLUDED.revision,provider=EXCLUDED.provider,
         model_id=EXCLUDED.model_id,credential_reference=EXCLUDED.credential_reference,
         updated_by=EXCLUDED.updated_by,updated_at=now() RETURNING updated_at`,
      [outlineId, parsed.revision, parsed.provider, parsed.modelId, parsed.credentialRef, publishedBy],
    )
    return { profile: parsed, updatedAt: result.rows[0]!.updated_at.toISOString() }
  }

  async currentComputeProfile(outlineId: string): Promise<PublishedComputeProfile | null> {
    const result = await this.pool.query<ComputeProfileRow>(
      'SELECT revision,provider,model_id,credential_reference,updated_at FROM agent_compute_profiles WHERE outline_id=$1',
      [outlineId],
    )
    const row = result.rows[0]
    return row ? { profile: computeProfileFromRow(row), updatedAt: row.updated_at.toISOString() } : null
  }

  async publishComputeProfile(outlineId: string, baseRevision: number, profile: ComputeProfile, publishedBy?: string): Promise<PublishedComputeProfile> {
    if (!publishedBy) throw new AgentStoreError('invalid_state', 'Publishing credential is required.')
    const parsed = computeProfileSchema.parse(profile)
    return this.transaction(async (client) => {
      await lockOutline(client, outlineId)
      return this.writeComputeProfile(client, outlineId, baseRevision, parsed, publishedBy)
    })
  }

  async currentAutomation(outlineId: string): Promise<PublishedAutomation | null> {
    const result = await this.pool.query<{ policies: unknown; published_at: Date }>(
      'SELECT policies, published_at FROM agent_automation_revisions WHERE outline_id = $1 ORDER BY revision DESC LIMIT 1', [outlineId],
    )
    return result.rows[0] ? { policies: automationPolicySetSchema.parse(result.rows[0].policies), publishedAt: result.rows[0].published_at.toISOString() } : null
  }

  async publishAutomation(outlineId: string, baseRevision: number, policies: AutomationPolicySet, publishedBy?: string): Promise<PublishedAutomation> {
    if (!publishedBy) throw new AgentStoreError('invalid_state', 'Publishing credential is required.')
    const parsed = automationPolicySetSchema.parse(policies)
    return this.transaction(async (client) => {
      await lockOutline(client, outlineId)
      const current = await currentRevision(client, 'agent_automation_revisions', outlineId)
      if (current !== baseRevision || parsed.revision !== baseRevision + 1) throw new AgentStoreError('conflict', 'Automation policy revision conflict.')
      const result = await client.query<{ published_at: Date }>(
        `INSERT INTO agent_automation_revisions(outline_id, revision, policies, published_by)
         VALUES ($1,$2,$3,$4) RETURNING published_at`, [outlineId, parsed.revision, parsed, publishedBy],
      )
      return { policies: parsed, publishedAt: result.rows[0]!.published_at.toISOString() }
    })
  }

  async admitRun(admission: AdmitRunInput): Promise<AgentRunRecord> {
    return this.transaction((client) => this.admitRunIn(client, admission))
  }

  /** Admit a run inside the caller's transaction, once per `(outline_id, trigger_identity)`. */
  async admitRunIn(client: PoolClient, admission: AdmitRunInput): Promise<AgentRunRecord> {
    const input = runInputSchema.parse(admission.input)
    if (!admission.ownerId) throw new AgentStoreError('invalid_state', 'Run owner is required.')
    const thread = input.thread
    if (thread?.turn === 1 && thread.callId !== input.runId) {
      throw new AgentStoreError('conflict', 'A call starts with its first run as the call.')
    }
    {
      if (thread && thread.turn > 1) {
        // Replies to one call serialize on its first run, so two devices cannot both start a turn.
        const root = await client.query<{ call_id: string | null }>(
          'SELECT call_id FROM agent_runs WHERE id=$1 AND outline_id=$2 FOR UPDATE', [thread.callId, input.outlineId],
        )
        const replay = await client.query<AgentRunRow>(
          'SELECT * FROM agent_runs WHERE outline_id=$1 AND trigger_identity=$2', [input.outlineId, admission.triggerIdentity],
        )
        if (replay.rows[0]) return admitted(replay.rows[0], admission)
        if (root.rows[0]?.call_id !== thread.callId) throw new AgentStoreError('conversation_unavailable', CONVERSATION_UNAVAILABLE_MESSAGE)
        const active = await client.query(
          `SELECT 1 FROM agent_runs WHERE outline_id=$1 AND call_id=$2
           AND status NOT IN ('completed','completed_unplaced','failed','cancelled','interrupted') LIMIT 1`,
          [input.outlineId, thread.callId],
        )
        if (active.rowCount) throw new AgentStoreError('call_busy', CALL_BUSY_MESSAGE)
        const stored = await client.query<{ turns: number; bytes: string }>(
          'SELECT count(*)::int AS turns, COALESCE(sum(entry_bytes),0) AS bytes FROM agent_call_turns WHERE call_id=$1 AND outline_id=$2',
          [thread.callId, input.outlineId],
        )
        requireNextTurn(thread.turn, stored.rows[0]!.turns, Number(stored.rows[0]!.bytes), admission.conversationBudgetBytes ?? Number.POSITIVE_INFINITY)
      }
      const result = await client.query<AgentRunRow>(
        `INSERT INTO agent_runs
         (id, owner_id, outline_id, trigger_kind, trigger_identity, invocation_id, intent_hash, source_note_id, target_note_id,
          input_snapshot, definition_snapshot, configuration_revision, credential_reference, status,
          max_attempts, retry_of_run_id, call_id, call_turn)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'queued',$14,$15,$16,$17)
         ON CONFLICT (outline_id, trigger_identity)
         DO UPDATE SET id = agent_runs.id
         RETURNING *`,
        [input.runId, admission.ownerId, input.outlineId, admission.trigger, admission.triggerIdentity,
          admission.invocationId ?? null, admission.intentHash ?? null,
          input.source.nodeId ?? null, input.target.parentId, input,
          { agent: input.agent, skill: input.skill, effectiveToolIds: input.effectiveToolIds, policyId: admission.policyId ?? null },
          input.configurationRevision, input.credentialRef, resolveMaxAttempts(input, admission.maxAttempts), admission.retryOfRunId ?? null,
          thread?.callId ?? null, thread?.turn ?? null],
      )
      return admitted(result.rows[0]!, admission)
    }
  }

  async getRun(outlineId: string, runId: string): Promise<AgentRunRecord | null> {
    const result = await this.pool.query<AgentRunRow>(
      `SELECT r.*, result.first_revision, result.last_revision, result.root_note_ids,
         answer.structured_output->>'text' AS answer_text
       FROM agent_runs r LEFT JOIN agent_run_results result ON result.run_id = r.id
       LEFT JOIN agent_run_outputs answer ON answer.run_id = r.id AND answer.output_kind = 'answer'
       WHERE r.outline_id = $1 AND r.id = $2`, [outlineId, runId],
    )
    return result.rows[0] ? runFromRow(result.rows[0]) : null
  }

  async listRuns(outlineId: string, limit: number, cursor?: string, status?: RunStatus): Promise<AgentRunRecord[]> {
    const before = cursor ? decodeRunCursor(cursor) : null
    // Cursors carry millisecond timestamps, so ordering and comparison use the same precision.
    const result = await this.pool.query<AgentRunRow>(
      `SELECT r.*, result.first_revision, result.last_revision, result.root_note_ids,
         answer.structured_output->>'text' AS answer_text
       FROM agent_runs r LEFT JOIN agent_run_results result ON result.run_id = r.id
       LEFT JOIN agent_run_outputs answer ON answer.run_id = r.id AND answer.output_kind = 'answer'
       WHERE r.outline_id = $1
         AND ($2::timestamptz IS NULL OR date_trunc('milliseconds', r.created_at) < $2
           OR ($5::text IS NOT NULL AND date_trunc('milliseconds', r.created_at) = $2 AND r.id < $5))
         AND ($3::text IS NULL OR r.status = $3)
       ORDER BY date_trunc('milliseconds', r.created_at) DESC, r.id DESC LIMIT $4`,
      [outlineId, before?.admittedAt ?? null, status ?? null, Math.max(1, Math.min(limit, 100)), before?.id ?? null],
    )
    return result.rows.map(runFromRow)
  }

  async activity(outlineId: string, runId: string, afterSequence: number, limit: number): Promise<{ events: ActivityEvent[]; status: RunStatus }> {
    const [events, run] = await Promise.all([
      this.pool.query<{ event: unknown }>(
        `SELECT event.event FROM agent_run_events event JOIN agent_runs run ON run.id = event.run_id
         WHERE event.run_id = $1 AND run.outline_id = $4 AND event.sequence > $2 ORDER BY event.sequence ASC LIMIT $3`,
        [runId, afterSequence, Math.max(1, Math.min(limit, 200)), outlineId],
      ),
      this.pool.query<{ status: string }>('SELECT status FROM agent_runs WHERE id = $1 AND outline_id = $2', [runId, outlineId]),
    ])
    if (!run.rows[0]) throw new AgentStoreError('not_found', 'The requested resource is unavailable.')
    return { events: events.rows.map((row) => activityEventSchema.parse(row.event)), status: runStatusSchema.parse(run.rows[0].status) }
  }

  async appendActivity(runId: string, event: ActivityEvent): Promise<ActivityEvent> {
    return this.transaction(async (client) => {
      await client.query('SELECT id FROM agent_runs WHERE id = $1 FOR UPDATE', [runId])
      const sequenceResult = await client.query<{ sequence: string }>('SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM agent_run_events WHERE run_id = $1', [runId])
      const parsed = activityEventSchema.parse({ ...event, sequence: Number(sequenceResult.rows[0]!.sequence) })
      await client.query('INSERT INTO agent_run_events(run_id, sequence, event) VALUES ($1,$2,$3)', [runId, parsed.sequence, parsed])
      return parsed
    })
  }

  async claimNext(workerId: string, now: Date, leaseMs: number): Promise<AgentRunRecord | null> {
    return this.transaction(async (client) => {
      await client.query(
        `WITH swept AS (
           UPDATE agent_runs SET status = 'cancelled', error_code = NULL, lease_owner = NULL,
             lease_expires_at = NULL, updated_at = $1
           WHERE status = 'running' AND lease_expires_at <= $1 AND cancel_requested_at IS NOT NULL
           RETURNING id, attempt_count
         )
         UPDATE agent_run_attempts attempt SET status = 'cancelled', finished_at = $1
         FROM swept WHERE attempt.run_id = swept.id AND attempt.attempt_number = swept.attempt_count
           AND attempt.status = 'running'`, [now],
      )
      await client.query(
        `WITH swept AS (
           UPDATE agent_runs SET status = 'failed', error_code = 'attempts_exhausted', lease_owner = NULL,
             lease_expires_at = NULL, updated_at = $1
           WHERE status = 'running' AND lease_expires_at <= $1 AND attempt_count >= max_attempts
           RETURNING id, attempt_count
         )
         UPDATE agent_run_attempts attempt SET status = 'lease_lost', error_code = 'lease_lost', finished_at = $1
         FROM swept WHERE attempt.run_id = swept.id AND attempt.attempt_number = swept.attempt_count
           AND attempt.status = 'running'`, [now],
      )
      const candidate = await client.query<AgentRunRow>(
        `SELECT * FROM agent_runs
         WHERE cancel_requested_at IS NULL AND attempt_count < max_attempts
           AND ((status IN ('queued','retry_wait') AND available_at <= $1)
             OR (status = 'running' AND lease_expires_at <= $1))
         ORDER BY available_at ASC, created_at ASC FOR UPDATE SKIP LOCKED LIMIT 1`, [now],
      )
      const row = candidate.rows[0]
      if (!row) return null
      if (row.status === 'running') {
        await client.query(
          `UPDATE agent_run_attempts SET status = 'lease_lost', error_code = 'lease_lost', finished_at = $2
           WHERE run_id = $1 AND attempt_number = $3 AND status = 'running'`, [row.id, now, row.attempt_count],
        )
      }
      const claimed = await client.query<AgentRunRow>(
        `UPDATE agent_runs SET status = 'running', attempt_count = attempt_count + 1, lease_owner = $2,
          lease_expires_at = $3, updated_at = $1 WHERE id = $4 RETURNING *`,
        [now, workerId, new Date(now.getTime() + Math.max(1, leaseMs)), row.id],
      )
      await client.query(
        `INSERT INTO agent_run_attempts(run_id, attempt_number, worker_id, started_at, status)
         VALUES ($1,$2,$3,$4,'running')`, [row.id, claimed.rows[0]!.attempt_count, workerId, now],
      )
      return runFromRow(claimed.rows[0]!)
    })
  }

  async renewLease(runId: string, workerId: string, now: Date, leaseMs: number): Promise<{ owned: boolean; cancelRequested: boolean }> {
    const result = await this.pool.query<{ cancel_requested_at: Date | null }>(
      `UPDATE agent_runs SET lease_expires_at = $4, updated_at = $3
       WHERE id = $1 AND status = 'running' AND lease_owner = $2 AND lease_expires_at > $3
       RETURNING cancel_requested_at`, [runId, workerId, now, new Date(now.getTime() + Math.max(1, leaseMs))],
    )
    if (result.rows[0]) return { owned: true, cancelRequested: result.rows[0].cancel_requested_at !== null }
    const current = await this.pool.query<{ cancel_requested_at: Date | null }>('SELECT cancel_requested_at FROM agent_runs WHERE id = $1', [runId])
    return { owned: false, cancelRequested: current.rows[0]?.cancel_requested_at !== null }
  }

  async requestCancellation(outlineId: string, runId: string, now: Date): Promise<AgentRunRecord> {
    const result = await this.pool.query<AgentRunRow>(
      `UPDATE agent_runs SET cancel_requested_at = COALESCE(cancel_requested_at, $3),
        status = CASE WHEN status IN ('queued','retry_wait') THEN 'cancelled' ELSE status END,
        updated_at = $3
       WHERE outline_id = $1 AND id = $2 RETURNING *`, [outlineId, runId, now],
    )
    if (!result.rows[0]) throw new AgentStoreError('not_found', 'Run is unavailable.')
    return runFromRow(result.rows[0])
  }

  async finishCancelled(runId: string, workerId: string): Promise<void> {
    await this.settleAttempt(runId, workerId, 'cancelled', null, 'cancelled')
  }

  async fail(runId: string, workerId: string, errorCode: string, retryable: boolean, now: Date, backoffMs: number): Promise<AgentRunRecord> {
    return this.transaction(async (client) => {
      const locked = await requireLease(client, runId, workerId)
      const cancelled = locked.cancel_requested_at !== null
      const retry = !cancelled && retryable && locked.attempt_count < locked.max_attempts
      const status = cancelled ? 'cancelled' : retry ? 'retry_wait' : 'failed'
      const publicError = cancelled ? null : (!retry && locked.attempt_count >= locked.max_attempts ? 'attempts_exhausted' : errorCode)
      const result = await client.query<AgentRunRow>(
        `UPDATE agent_runs SET status = $2, error_code = $3, available_at = $4,
          lease_owner = NULL, lease_expires_at = NULL, updated_at = $5 WHERE id = $1 RETURNING *`,
        [runId, status, publicError, new Date(now.getTime() + (retry ? Math.max(0, backoffMs) : 0)), now],
      )
      await client.query(
        `UPDATE agent_run_attempts SET status = $3, error_code = $4, finished_at = $5
         WHERE run_id = $1 AND attempt_number = $2`,
        [runId, locked.attempt_count, cancelled ? 'cancelled' : 'failed', publicError, now],
      )
      return runFromRow(result.rows[0]!)
    })
  }

  async complete(runId: string, workerId: string, resultIdentity: string, result: AgentRunResult, turn?: CallTurnEntries): Promise<AgentRunResult> {
    return this.transaction(async (client) => {
      const existing = await client.query<ResultRow>('SELECT * FROM agent_run_results WHERE run_id = $1', [runId])
      if (existing.rows[0]) {
        const current = resultFromRow(existing.rows[0])
        if (existing.rows[0].result_identity === resultIdentity && JSON.stringify(current) === JSON.stringify(result)) return current
        throw new AgentStoreError('conflict', 'Run already has a different result.')
      }
      const locked = await requireLease(client, runId, workerId)
      if (locked.cancel_requested_at) throw new AgentStoreError('invalid_state', 'Run cancellation was requested.')
      if (turn) await insertCallTurn(client, locked, turn)
      await client.query(
        `INSERT INTO agent_run_results(run_id, result_identity, first_revision, last_revision, root_note_ids)
         VALUES ($1,$2,$3,$4,$5)`, [runId, resultIdentity, result.firstRevision, result.lastRevision, result.rootNoteIds],
      )
      await client.query(
        `UPDATE agent_run_attempts SET status = 'completed', finished_at = now()
         WHERE run_id = $1 AND attempt_number = $2`, [runId, locked.attempt_count],
      )
      await client.query(
        `UPDATE agent_runs SET status = 'completed', error_code = NULL, lease_owner = NULL,
          lease_expires_at = NULL, updated_at = now() WHERE id = $1`, [runId],
      )
      return structuredClone(result)
    })
  }

  async persistOutput(runId: string, workerId: string, resultIdentity: string, result: StructuredResult): Promise<void> {
    await this.transaction(async (client) => {
      const existing = await client.query<{ result_identity: string; structured_output: unknown; output_kind: string }>(
        'SELECT result_identity,structured_output,output_kind FROM agent_run_outputs WHERE run_id=$1', [runId],
      )
      const previous = existing.rows[0]
      if (previous && previous.result_identity === resultIdentity && canonicalJson(previous.structured_output) === canonicalJson(result)) return
      const locked = await requireLease(client, runId, workerId).catch((error: unknown) => {
        if (previous) throw new AgentStoreError('conflict', 'Run already has different persisted output.')
        throw error
      })
      if (previous && (previous.result_identity !== resultIdentity || previous.output_kind !== 'structured' || locked.status !== 'running')) {
        throw new AgentStoreError('conflict', 'Run already has different persisted output.')
      }
      // A later attempt of a run that was never settled replaces the earlier attempt's output.
      await client.query(
        `INSERT INTO agent_run_outputs(run_id,result_identity,structured_output) VALUES ($1,$2,$3)
         ON CONFLICT (run_id) DO UPDATE SET structured_output=EXCLUDED.structured_output, persisted_at=now()`,
        [runId, resultIdentity, result],
      )
    })
  }

  async output(outlineId: string, runId: string) {
    const result = await this.pool.query<{ result_identity: string; structured_output: StructuredResult }>(
      `SELECT output.result_identity,output.structured_output FROM agent_run_outputs output
       JOIN agent_runs run ON run.id = output.run_id
       WHERE output.run_id=$1 AND run.outline_id=$2 AND output.output_kind='structured'`, [runId, outlineId],
    )
    return result.rows[0]
      ? { resultIdentity: result.rows[0].result_identity, result: result.rows[0].structured_output }
      : null
  }

  async completeUnplaced(runId: string, workerId: string, reason: string, turn?: CallTurnEntries): Promise<void> {
    await this.transaction(async (client) => {
      const locked = await requireLease(client, runId, workerId)
      const output = await client.query('SELECT run_id FROM agent_run_outputs WHERE run_id=$1', [runId])
      if (!output.rowCount) throw new AgentStoreError('invalid_state', 'Run output has not been persisted.')
      if (turn) await insertCallTurn(client, locked, turn)
      await client.query(
        `UPDATE agent_run_attempts SET status='completed',finished_at=now()
         WHERE run_id=$1 AND attempt_number=$2`, [runId, locked.attempt_count],
      )
      await client.query(
        `UPDATE agent_runs SET status='completed_unplaced',placement_error=$2,lease_owner=NULL,
         lease_expires_at=NULL,updated_at=now() WHERE id=$1`, [runId, reason],
      )
    })
  }

  async completeAnswer(runId: string, workerId: string, answer: LocalAnswerResult, turn: CallTurnEntries): Promise<void> {
    await this.transaction(async (client) => {
      const locked = await requireLease(client, runId, workerId)
      if (locked.cancel_requested_at) throw new AgentStoreError('invalid_state', 'Run cancellation was requested.')
      await insertCallTurn(client, locked, turn)
      await client.query(
        `INSERT INTO agent_run_outputs(run_id,result_identity,structured_output,output_kind) VALUES ($1,$2,$3,'answer')
         ON CONFLICT (run_id) DO UPDATE SET result_identity=EXCLUDED.result_identity,
           structured_output=EXCLUDED.structured_output, output_kind='answer', persisted_at=now()`,
        [runId, `answer:${runId}`, answer],
      )
      await client.query(
        `UPDATE agent_run_attempts SET status='completed',finished_at=now() WHERE run_id=$1 AND attempt_number=$2`,
        [runId, locked.attempt_count],
      )
      await client.query(
        `UPDATE agent_runs SET status='completed',error_code=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=now() WHERE id=$1`,
        [runId],
      )
    })
  }

  async conversationEntries(outlineId: string, callId: string, beforeTurn: number): Promise<unknown[]> {
    const result = await this.pool.query<{ turn: number; entries: unknown[] }>(
      'SELECT turn, entries FROM agent_call_turns WHERE call_id=$1 AND outline_id=$3 AND turn < $2 ORDER BY turn ASC',
      [callId, beforeTurn, outlineId],
    )
    if (result.rows.length !== beforeTurn - 1 || result.rows.some((row, index) => row.turn !== index + 1)) return []
    return result.rows.flatMap((row) => row.entries)
  }

  async latestCallVersion(outlineId: string, callId: string, beforeTurn: number): Promise<CallVersion | null> {
    return this.latestCallVersionIn(this.pool, outlineId, callId, beforeTurn)
  }

  /** The call's latest placed version before a turn, which that turn's revision replaces. */
  async latestCallVersionIn(connection: Queryable, outlineId: string, callId: string, beforeTurn: number): Promise<CallVersion | null> {
    const result = await connection.query<{ id: string; root_note_ids: string[] }>(
      `SELECT run.id, result.root_note_ids FROM agent_runs run JOIN agent_run_results result ON result.run_id = run.id
       WHERE run.outline_id=$1 AND run.call_id=$2 AND run.call_turn < $3
       ORDER BY run.call_turn DESC LIMIT 1`,
      [outlineId, callId, beforeTurn],
    )
    return result.rows[0] ? { runId: result.rows[0].id, rootNoteIds: result.rows[0].root_note_ids } : null
  }

  /**
   * Lock a run for a worker's commit inside the outline writer's transaction, and report the
   * result it already has, if any.
   */
  async lockRunForCommitIn(client: PoolClient, runId: string): Promise<{ run: LockedRun; existing: AgentRunResult | null } | null> {
    const selected = await client.query<AgentRunRow>('SELECT * FROM agent_runs WHERE id = $1 FOR UPDATE', [runId])
    const row = selected.rows[0]
    if (!row) return null
    const existing = await client.query<ResultRow>('SELECT * FROM agent_run_results WHERE run_id = $1', [runId])
    return { run: lockedRunFromRow(row), existing: existing.rows[0] ? resultFromRow(existing.rows[0]) : null }
  }

  /** Record a placed result, the call turn and the finished attempt in the outline writer's transaction. */
  async settlePlacedIn(
    client: PoolClient, run: LockedRun, resultIdentity: string, result: AgentRunResult, turn?: CallTurnEntries,
  ): Promise<void> {
    await client.query(
      `INSERT INTO agent_run_results(run_id,result_identity,first_revision,last_revision,root_note_ids)
       VALUES ($1,$2,$3,$4,$5)`, [run.id, resultIdentity, result.firstRevision, result.lastRevision, result.rootNoteIds],
    )
    if (turn) {
      await insertCallTurn(client, {
        id: run.id, owner_id: run.ownerId, outline_id: run.outlineId, call_id: run.callId, call_turn: run.callTurn,
      }, turn)
    }
    await client.query(
      `UPDATE agent_run_attempts SET status='completed',finished_at=now() WHERE run_id=$1 AND attempt_number=$2`,
      [run.id, run.attemptCount],
    )
    await client.query(
      `UPDATE agent_runs SET status='completed',error_code=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=now() WHERE id=$1`,
      [run.id],
    )
  }

  /** Lock a run and its retained output for an explicit placement inside the outline writer's transaction. */
  async lockRunForPlacementIn(client: PoolClient, outlineId: string, runId: string): Promise<{
    run: LockedRun; existing: AgentRunResult | null; output: { resultIdentity: string; result: unknown } | null
  } | null> {
    const selected = await client.query<AgentRunRow>(
      'SELECT * FROM agent_runs WHERE id=$1 AND outline_id=$2 FOR UPDATE', [runId, outlineId],
    )
    const row = selected.rows[0]
    if (!row) return null
    const existing = await client.query<ResultRow>('SELECT * FROM agent_run_results WHERE run_id=$1', [runId])
    const output = await client.query<{ result_identity: string; structured_output: unknown }>(
      `SELECT result_identity,structured_output FROM agent_run_outputs WHERE run_id=$1 AND output_kind='structured' FOR UPDATE`, [runId],
    )
    return {
      run: lockedRunFromRow(row),
      existing: existing.rows[0] ? resultFromRow(existing.rows[0]) : null,
      output: output.rows[0] ? { resultIdentity: output.rows[0].result_identity, result: output.rows[0].structured_output } : null,
    }
  }

  /** Record an explicit placement of a retained result in the outline writer's transaction. */
  async markPlacedIn(
    client: PoolClient, runId: string, resultIdentity: string, result: AgentRunResult, targetNodeId: string,
  ): Promise<void> {
    await client.query(
      `INSERT INTO agent_run_results(run_id,result_identity,first_revision,last_revision,root_note_ids)
       VALUES ($1,$2,$3,$4,$5)`, [runId, resultIdentity, result.firstRevision, result.lastRevision, result.rootNoteIds],
    )
    await client.query(`UPDATE agent_run_outputs SET placed_at=now(),target_note_id=$2 WHERE run_id=$1`, [runId, targetNodeId])
    await client.query(
      `UPDATE agent_runs SET status='completed',placement_error=NULL,target_note_id=$2,updated_at=now() WHERE id=$1`,
      [runId, targetNodeId],
    )
  }

  async clearFinishedHistory(outlineId: string): Promise<number> {
    const result = await this.pool.query(
      `DELETE FROM agent_runs WHERE outline_id=$1 AND COALESCE(call_id, id) IN (
         SELECT COALESCE(call_id, id) FROM agent_runs WHERE outline_id=$1
         GROUP BY COALESCE(call_id, id)
         HAVING bool_and(status IN ('completed','failed','cancelled','interrupted'))
       )`,
      [outlineId],
    )
    return result.rowCount ?? 0
  }

  async pruneConversations(before: Date): Promise<number> {
    return this.transaction(async (client) => {
      const calls = await client.query<{ call_id: string }>(
        `SELECT turn.call_id FROM agent_call_turns turn
         WHERE NOT EXISTS (SELECT 1 FROM agent_runs run WHERE run.call_id=turn.call_id
           AND run.status NOT IN ('completed','completed_unplaced','failed','cancelled','interrupted'))
         GROUP BY turn.call_id HAVING max(turn.created_at) < $1`, [before],
      )
      const ids = calls.rows.map((row) => row.call_id)
      if (!ids.length) return 0
      await client.query('DELETE FROM agent_durable_calls WHERE call_id=ANY($1::text[])', [ids])
      const result = await client.query('DELETE FROM agent_call_turns WHERE call_id=ANY($1::text[])', [ids])
      return result.rowCount ?? 0
    })
  }

  async placeOutput(outlineId: string, runId: string, resultIdentity: string, result: AgentRunResult): Promise<AgentRunResult> {
    return this.transaction(async (client) => {
      const existing = await client.query<ResultRow>('SELECT * FROM agent_run_results WHERE run_id=$1', [runId])
      if (existing.rows[0]) return resultFromRow(existing.rows[0])
      const run = await client.query<{ status: string }>(
        'SELECT status FROM agent_runs WHERE outline_id=$1 AND id=$2 FOR UPDATE', [outlineId, runId],
      )
      if (!run.rows[0]) throw new AgentStoreError('not_found', 'Run is unavailable.')
      if (run.rows[0].status !== 'completed_unplaced') throw new AgentStoreError('invalid_state', 'Run output is not awaiting placement.')
      await client.query(
        `INSERT INTO agent_run_results(run_id,result_identity,first_revision,last_revision,root_note_ids)
         VALUES ($1,$2,$3,$4,$5)`, [runId, resultIdentity, result.firstRevision, result.lastRevision, result.rootNoteIds],
      )
      await client.query(
        `UPDATE agent_runs SET status='completed',placement_error=NULL,updated_at=now() WHERE id=$1`, [runId],
      )
      await client.query(
        `UPDATE agent_run_outputs SET placed_at=now(),target_note_id=(SELECT target_note_id FROM agent_runs WHERE id=$1)
         WHERE run_id=$1`, [runId],
      )
      return result
    })
  }

  async retry(outlineId: string, runId: string, input: RunInput, maxAttempts: number): Promise<AgentRunRecord> {
    return this.transaction(async (client) => {
      // The row lock serializes retries of one run, so two requests cannot both admit one.
      const selected = await client.query<AgentRunRow>(
        'SELECT * FROM agent_runs WHERE outline_id = $1 AND id = $2 FOR UPDATE', [outlineId, runId],
      )
      if (!selected.rows[0]) throw new AgentStoreError('not_found', 'Run is unavailable.')
      const previous = runFromRow(selected.rows[0])
      if (!(RETRYABLE_RUN_STATUSES as readonly string[]).includes(previous.status)) {
        throw new AgentStoreError('invalid_state', 'Only failed, cancelled, or interrupted runs can be retried.')
      }
      const pending = await client.query<AgentRunRow>(
        `SELECT * FROM agent_runs WHERE outline_id = $1 AND retry_of_run_id = $2
         AND status NOT IN ('completed','completed_unplaced','failed','cancelled','interrupted')
         ORDER BY created_at ASC LIMIT 1`, [outlineId, runId],
      )
      if (pending.rows[0]) return runFromRow(pending.rows[0])
      return this.admitRunIn(client, {
        input, trigger: previous.trigger, triggerIdentity: `retry:${runId}:${input.runId}`,
        policyId: previous.policyId ?? undefined, maxAttempts, retryOfRunId: runId, ownerId: previous.ownerId,
      })
    })
  }

  async enqueueClassification(job: NewClassificationJob): Promise<void> {
    await this.enqueueClassificationIn(this.pool, job)
  }

  /** Record a classification job in the capture's transaction; a second job for the same note is ignored. */
  async enqueueClassificationIn(connection: Queryable, job: NewClassificationJob): Promise<void> {
    await connection.query(
      // Workers compare availability with their own clock, so it is stamped with this process's clock too.
      `INSERT INTO capture_classifications(id,owner_id,outline_id,note_id,capture,policy_revision,base_revision,max_attempts,available_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (outline_id, note_id) DO NOTHING`,
      [`classification_${randomUUID()}`, job.ownerId, job.outlineId, job.noteId, job.capture, job.policyRevision,
        job.baseRevision, Math.max(1, Math.min(job.maxAttempts, 20)), new Date()],
    )
  }

  async classification(outlineId: string, noteId: string): Promise<CaptureClassificationJob | null> {
    const result = await this.pool.query<ClassificationRow>(
      'SELECT * FROM capture_classifications WHERE outline_id=$1 AND note_id=$2', [outlineId, noteId],
    )
    return result.rows[0] ? classificationFromRow(result.rows[0]) : null
  }

  async claimNextClassification(workerId: string, now: Date, leaseMs: number): Promise<CaptureClassificationJob | null> {
    return this.transaction(async (client) => {
      await client.query(
        `UPDATE capture_classifications SET status='failed',error_code='attempts_exhausted',lease_owner=NULL,
          lease_expires_at=NULL,updated_at=$1
         WHERE status='running' AND lease_expires_at <= $1 AND attempt_count >= max_attempts`, [now],
      )
      const candidate = await client.query<{ id: string }>(
        `SELECT id FROM capture_classifications
         WHERE attempt_count < max_attempts
           AND ((status='queued' AND available_at <= $1) OR (status='running' AND lease_expires_at <= $1))
         ORDER BY available_at ASC, created_at ASC FOR UPDATE SKIP LOCKED LIMIT 1`, [now],
      )
      if (!candidate.rows[0]) return null
      const claimed = await client.query<ClassificationRow>(
        `UPDATE capture_classifications SET status='running',attempt_count=attempt_count+1,lease_owner=$2,
          lease_expires_at=$3,updated_at=$1 WHERE id=$4 RETURNING *`,
        [now, workerId, new Date(now.getTime() + Math.max(1, leaseMs)), candidate.rows[0].id],
      )
      return classificationFromRow(claimed.rows[0]!)
    })
  }

  async completeClassification(jobId: string, workerId: string, admissions: AdmitRunInput[]): Promise<AgentRunRecord[]> {
    return this.transaction(async (client) => {
      await requireClassificationLease(client, jobId, workerId)
      const runs: AgentRunRecord[] = []
      for (const admission of admissions) runs.push(await this.admitRunIn(client, admission))
      await client.query(
        `UPDATE capture_classifications SET status='completed',error_code=NULL,error_detail=NULL,lease_owner=NULL,
          lease_expires_at=NULL,updated_at=now() WHERE id=$1`, [jobId],
      )
      return runs
    })
  }

  async failClassification(
    jobId: string, workerId: string, failure: { code: string; detail: string; retryable: boolean }, now: Date, backoffMs: number,
  ): Promise<CaptureClassificationJob> {
    return this.transaction(async (client) => {
      const locked = await requireClassificationLease(client, jobId, workerId)
      const retry = failure.retryable && locked.attempt_count < locked.max_attempts
      const result = await client.query<ClassificationRow>(
        `UPDATE capture_classifications SET status=$2,error_code=$3,error_detail=$4,available_at=$5,lease_owner=NULL,
          lease_expires_at=NULL,updated_at=$6 WHERE id=$1 RETURNING *`,
        [jobId, retry ? 'queued' : 'failed', failure.code, failure.detail.slice(0, 2_000),
          new Date(now.getTime() + (retry ? Math.max(0, backoffMs) : 0)), now],
      )
      return classificationFromRow(result.rows[0]!)
    })
  }

  private async settleAttempt(runId: string, workerId: string, status: 'cancelled', errorCode: string | null, runStatus: 'cancelled'): Promise<void> {
    await this.transaction(async (client) => {
      const locked = await requireLease(client, runId, workerId)
      await client.query('UPDATE agent_run_attempts SET status = $3, error_code = $4, finished_at = now() WHERE run_id = $1 AND attempt_number = $2', [runId, locked.attempt_count, status, errorCode])
      await client.query('UPDATE agent_runs SET status = $2, error_code = $3, lease_owner = NULL, lease_expires_at = NULL, updated_at = now() WHERE id = $1', [runId, runStatus, errorCode])
    })
  }

  private async transaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try { await client.query('BEGIN'); const result = await operation(client); await client.query('COMMIT'); return result }
    catch (error) { await client.query('ROLLBACK'); throw error }
    finally { client.release() }
  }
}

interface AgentRunRow extends QueryResultRow {
  id: string; owner_id: string; outline_id: string; trigger_kind: AgentRunRecord['trigger']; trigger_identity: string
  input_snapshot: unknown; definition_snapshot: { policyId?: string | null }; configuration_revision: string
  credential_reference: string; status: string; attempt_count: number; max_attempts: number; available_at: Date
  lease_owner: string | null; lease_expires_at: Date | null; cancel_requested_at: Date | null; error_code: string | null
  retry_of_run_id: string | null; created_at: Date; updated_at: Date
  invocation_id: string | null; intent_hash: string | null
  placement_error: string | null
  call_id: string | null; call_turn: number | null
  first_revision?: string | null; last_revision?: string | null; root_note_ids?: string[] | null
  answer_text?: string | null
}

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>

interface ComputeProfileRow extends QueryResultRow {
  revision: string; provider: ComputeProfile['provider']; model_id: string; credential_reference: string; updated_at: Date
}

function computeProfileFromRow(row: ComputeProfileRow): ComputeProfile {
  return computeProfileSchema.parse({
    version: 1, revision: Number(row.revision), provider: row.provider, modelId: row.model_id, credentialRef: row.credential_reference,
  })
}

/** What an outline writer needs to know about a run it holds locked. */
export interface LockedRun {
  id: string
  ownerId: string
  outlineId: string
  input: RunInput
  status: string
  leaseOwner: string | null
  cancelRequested: boolean
  attemptCount: number
  callId: string | null
  callTurn: number | null
}

function lockedRunFromRow(row: AgentRunRow): LockedRun {
  return {
    id: row.id, ownerId: row.owner_id, outlineId: row.outline_id, input: runInputSchema.parse(row.input_snapshot),
    status: row.status, leaseOwner: row.lease_owner, cancelRequested: row.cancel_requested_at !== null,
    attemptCount: row.attempt_count, callId: row.call_id, callTurn: row.call_turn,
  }
}

interface ClassificationRow extends QueryResultRow {
  id: string; owner_id: string; outline_id: string; note_id: string
  capture: { text: string; source?: Record<string, string> }
  policy_revision: string; base_revision: string; status: CaptureClassificationJob['status']
  attempt_count: number; max_attempts: number; available_at: Date
  lease_owner: string | null; lease_expires_at: Date | null; error_code: string | null; error_detail: string | null
}

function classificationFromRow(row: ClassificationRow): CaptureClassificationJob {
  return {
    id: row.id, ownerId: row.owner_id, outlineId: row.outline_id, noteId: row.note_id, capture: row.capture,
    policyRevision: Number(row.policy_revision), baseRevision: Number(row.base_revision), status: row.status,
    attemptCount: row.attempt_count, maxAttempts: row.max_attempts, availableAt: row.available_at.toISOString(),
    leaseOwner: row.lease_owner, leaseExpiresAt: row.lease_expires_at?.toISOString() ?? null,
    errorCode: row.error_code, errorDetail: row.error_detail,
  }
}

async function requireClassificationLease(client: PoolClient, jobId: string, workerId: string): Promise<ClassificationRow> {
  const result = await client.query<ClassificationRow>('SELECT * FROM capture_classifications WHERE id=$1 FOR UPDATE', [jobId])
  const row = result.rows[0]
  if (!row || row.status !== 'running' || row.lease_owner !== workerId) {
    throw new AgentStoreError('lease_lost', 'Worker no longer owns the classification lease.')
  }
  return row
}

interface ResultRow extends QueryResultRow { result_identity: string; first_revision: string; last_revision: string; root_note_ids: string[] }

function runFromRow(row: AgentRunRow): AgentRunRecord {
  const input = runInputSchema.parse(row.input_snapshot)
  return {
    id: row.id, outlineId: row.outline_id, trigger: row.trigger_kind, triggerIdentity: row.trigger_identity,
    ownerId: row.owner_id,
    input, skillId: input.skill.id, policyId: row.definition_snapshot.policyId ?? null,
    configurationRevision: Number(row.configuration_revision), credentialReference: row.credential_reference,
    status: runStatusSchema.parse(row.status), attemptCount: row.attempt_count, maxAttempts: row.max_attempts,
    availableAt: row.available_at.toISOString(), leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at?.toISOString() ?? null,
    cancelRequestedAt: row.cancel_requested_at?.toISOString() ?? null, errorCode: row.error_code,
    retryOfRunId: row.retry_of_run_id, admittedAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    invocationId: row.invocation_id, intentHash: row.intent_hash,
    placementError: row.placement_error,
    callId: row.call_id, callTurn: row.call_turn, answer: row.answer_text ?? null,
    result: row.first_revision && row.last_revision && row.root_note_ids
      ? { firstRevision: Number(row.first_revision), lastRevision: Number(row.last_revision), rootNoteIds: row.root_note_ids }
      : null,
  }
}

function normalizeConfiguration(raw: unknown): PortableAgentConfiguration {
  const portable = portableAgentConfigurationSchema.safeParse(raw)
  if (portable.success) return portable.data
  return migrateAgentConfiguration(supportedAgentConfigurationSchema.parse(raw)).configuration
}

function resultFromRow(row: ResultRow): AgentRunResult {
  return { firstRevision: Number(row.first_revision), lastRevision: Number(row.last_revision), rootNoteIds: row.root_note_ids }
}

async function lockOutline(client: PoolClient, outlineId: string): Promise<void> {
  const result = await client.query('SELECT id FROM outlines WHERE id = $1 FOR UPDATE', [outlineId])
  if (!result.rowCount) throw new AgentStoreError('not_found', 'Outline is unavailable.')
}

async function currentRevision(client: PoolClient, table: 'agent_configuration_revisions' | 'agent_automation_revisions', outlineId: string): Promise<number> {
  const result = await client.query<{ revision: string }>(`SELECT revision FROM ${table} WHERE outline_id = $1 ORDER BY revision DESC LIMIT 1`, [outlineId])
  return Number(result.rows[0]?.revision ?? 0)
}

function admitted(row: AgentRunRow, admission: AdmitRunInput): AgentRunRecord {
  if (admission.intentHash && row.intent_hash !== admission.intentHash) {
    throw new AgentStoreError('conflict', 'Invocation identifier was already used with different intent.')
  }
  return runFromRow(row)
}

/** Store a settled turn's entries inside the transaction that records the run's outcome. */
async function insertCallTurn(
  client: PoolClient,
  run: Pick<AgentRunRow, 'id' | 'owner_id' | 'outline_id' | 'call_id' | 'call_turn'>,
  turn: CallTurnEntries,
): Promise<void> {
  if (!run.call_id || !run.call_turn) return
  const inserted = await client.query(
    `INSERT INTO agent_call_turns(call_id,turn,run_id,owner_id,outline_id,entries,entry_bytes)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7) ON CONFLICT DO NOTHING`,
    [run.call_id, run.call_turn, run.id, run.owner_id, run.outline_id, JSON.stringify(turn.entries), turn.entryBytes],
  )
  if (!inserted.rowCount) throw new AgentStoreError('conflict', TURN_CONFLICT_MESSAGE)
}

async function requireLease(client: PoolClient, runId: string, workerId: string): Promise<AgentRunRow> {
  const result = await client.query<AgentRunRow>('SELECT * FROM agent_runs WHERE id = $1 FOR UPDATE', [runId])
  const row = result.rows[0]
  if (!row || row.status !== 'running' || row.lease_owner !== workerId) throw new AgentStoreError('lease_lost', 'Worker no longer owns the run lease.')
  return row
}
