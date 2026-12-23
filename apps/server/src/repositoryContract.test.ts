// @vitest-environment node
//
// One suite of repository rules, run against every implementation. A rule added here is
// checked for the in-memory repository always and for PostgreSQL whenever TEST_DATABASE_URL
// names the contract database. The PostgreSQL leg works in its own schema so it never
// truncates tables another test file is using.
import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createInitialOutlineState, parseEventEnvelope, type EventEnvelope } from '@forage/domain'
import { repairSystemNodes } from '@forage/document'
import type { RunInput } from '@forage/agent-contracts'
import { fauxAssistantMessage, fauxToolCall, scriptedModel } from '@forage/pi-runtime/test-support'
import { encodeRunCursor, type AdmitRunInput, type AgentRunRecord, type AgentStore } from './agentStore'
import { ServerCredentialService } from './credentialService'
import { applyMigrations, loadMigrations } from './migrate'
import { PostgresServerRepository } from './postgres'
import { PostgresProviderCredentialStore } from './postgresCredentialStore'
import { InMemoryServerRepository, requireBoundOutline, type BootstrapResult, type ServerRepository } from './repository'
import type { ServerPiModel } from './piExecutor'
import { ServerAgentRunner, ServerAgentWorker, classifyRunFailure } from './serverRunner'
import { CaptureClassifier } from './services/captureClassifier'

const connectionString = process.env.TEST_DATABASE_URL
if (connectionString && new URL(connectionString).pathname !== '/forage_contract_test') {
  throw new Error('Destructive PostgreSQL contracts require the dedicated forage_contract_test database.')
}

const OUTLINE_ID = 'outline_contract'
const INBOX_ID = 'note_inbox'
const MCP_TOOL = `mcp_s_${'a'.repeat(48)}`
const ASSET_ID = 'd'.repeat(64)

interface RepositoryOptions { supportedAgentToolIds?: string[]; agentMaxAttempts?: number }
type ContractRepository = ServerRepository & { bootstrapOwner(email: string): Promise<BootstrapResult> }

interface Backend {
  name: string
  available: boolean
  start(): Promise<void>
  reset(): Promise<void>
  stop(): Promise<void>
  open(options?: RepositoryOptions): ContractRepository
  /** A provider credential that is connected for this owner and outline. */
  connectCredential(ownerId: string, outlineId: string): Promise<string>
  /** Runs `admit` so that every run it admits has the same admission time. */
  atOneInstant(outlineId: string, admit: () => Promise<void>): Promise<void>
  /** Direct database access, for rules that only a database can break. */
  sql?: () => Pool
}

function inMemoryBackend(): Backend {
  return {
    name: 'in-memory', available: true,
    start: async () => undefined, reset: async () => undefined, stop: async () => undefined,
    open: (options = {}) => new InMemoryServerRepository({ instanceId: 'contract', credentialAvailable: async () => true, ...options }),
    connectCredential: async () => 'credential-contract',
    atOneInstant: async (_outlineId, admit) => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-01T10:00:00.000Z') })
      try { await admit() } finally { vi.useRealTimers() }
    },
  }
}

function postgresBackend(): Backend {
  const schema = `contract_suite_${process.pid}`
  let admin: Pool
  let pool: Pool
  return {
    name: 'PostgreSQL', available: Boolean(connectionString),
    start: async () => {
      admin = new Pool({ connectionString, max: 1 })
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      await admin.query(`CREATE SCHEMA ${schema}`)
      pool = new Pool({ connectionString, options: `-c search_path=${schema}` })
      await applyMigrations(pool, await loadMigrations())
      // NOTIFY channels are database-wide. Without these triggers this schema's writes cannot
      // reach listeners that another test file opens on the same database.
      await pool.query(`
        DROP TRIGGER trg_notify_outline_changed ON outlines;
        DROP TRIGGER trg_notify_agent_activity ON agent_run_events;
        DROP TRIGGER trg_notify_agent_run_status ON agent_runs;
      `)
    },
    reset: async () => { await pool.query('TRUNCATE owners, outlines, outline_events RESTART IDENTITY CASCADE') },
    stop: async () => {
      await pool.end()
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      await admin.end()
    },
    open: (options = {}) => new PostgresServerRepository(pool, { instanceId: 'contract', ...options }),
    connectCredential: async (ownerId, outlineId) => {
      const service = new ServerCredentialService(new PostgresProviderCredentialStore(pool), {
        validateApiKey: async () => undefined,
        encryptionKeys: [{ version: 1, keyBase64: Buffer.alloc(32, 21).toString('base64') }],
      })
      return (await service.enrollApiKey(ownerId, outlineId, 'sk-a-very-long-secret-api-key')).id
    },
    atOneInstant: async (outlineId, admit) => {
      await admit()
      await pool.query(`UPDATE agent_runs SET created_at = '2026-03-01T10:00:00.000Z' WHERE outline_id = $1`, [outlineId])
    },
    sql: () => pool,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject })
  return { promise, resolve, reject }
}

/** Gives an outdated attempt time to do its damage; nothing signals that it did none. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 300))

/** A worker whose claims can be moved past an earlier lease, as when a computer wakes from sleep. */
function resumingWorker(store: AgentStore, parts: { runner?: ServerAgentRunner; classifier?: CaptureClassifier }) {
  const clock = { skewMs: 5_000 }
  const now = () => new Date(Date.now() + clock.skewMs)
  const worker = new ServerAgentWorker({
    store: {
      claimNext: async (owner, _now, leaseMs) => parts.runner ? store.claimNext(owner, now(), leaseMs) : null,
      claimNextClassification: (owner, _now, leaseMs) => store.claimNextClassification(owner, now(), leaseMs),
    },
    runner: parts.runner ?? ({ execute: async () => undefined } as never), classifier: parts.classifier,
    workerId: 'worker', concurrency: 2, pollMs: 10, leaseMs: 60_000,
  })
  return { worker, clock }
}

function seedState() {
  const systemIds = [INBOX_ID, 'note_daily']
  return createInitialOutlineState(repairSystemNodes({
    type: 'doc',
    content: [{ type: 'bulletList', content: [{
      type: 'listItem',
      attrs: { nodeId: 'note_bullet', nodeType: 'user', collapsed: false, bulletKind: 'bullet', completed: false, systemRole: null, dailyDate: null },
      content: [{ type: 'paragraph' }],
    }] }],
  }, () => systemIds.shift()!).doc)
}

describe.each([inMemoryBackend(), postgresBackend()])('repository contract: $name', (backend) => {
  const rule = backend.available ? it : it.skip
  const databaseRule = backend.available && backend.sql ? it : it.skip

  beforeAll(async () => { if (backend.available) await backend.start() })
  beforeEach(async () => { if (backend.available) await backend.reset() })
  afterAll(async () => { if (backend.available) await backend.stop() })

  async function seeded(options: RepositoryOptions = {}) {
    const repository = backend.open(options)
    const bootstrap = await repository.bootstrapOwner('owner@contract.invalid')
    await repository.claimOutline(await repository.authenticate(bootstrap.deviceToken, 'sync'), { outlineId: OUTLINE_ID, name: 'Notes' })
    const device = requireBoundOutline(await repository.authenticate(bootstrap.deviceToken, 'sync'))
    await repository.seedOutline(device, seedState())
    const api = requireBoundOutline(await repository.authenticate(bootstrap.apiToken, 'notes:create'))
    const credentialRef = await backend.connectCredential(bootstrap.ownerId, OUTLINE_ID)
    const { agentStore } = repository

    const runInput = (runId: string, extra: Partial<RunInput> = {}): RunInput => ({
      version: 1, runtime: 'pi-durable', runId, executionMode: 'server', outlineId: OUTLINE_ID,
      source: { nodeId: INBOX_ID, text: 'Source' }, target: { parentId: INBOX_ID },
      baseRevision: 0, configurationRevision: 1, credentialRef,
      agent: { id: 'agent', name: 'Agent', description: 'Agent', systemPrompt: 'Work.', modelId: 'gpt-5', toolIds: [] },
      skill: { id: 'skill', label: 'skill', description: 'Skill', systemPrompt: 'Write.', agentId: 'agent', requiredToolIds: [] },
      effectiveToolIds: [], prompt: 'Run.', context: [], ...extra,
    })
    const admit = (runId: string, extra: Partial<RunInput> = {}, admission: Partial<AdmitRunInput> = {}) => agentStore.admitRun({
      input: runInput(runId, extra), ownerId: bootstrap.ownerId, trigger: 'manual', triggerIdentity: `manual:${runId}`, maxAttempts: 3, ...admission,
    })
    // A claim time ahead of both clocks, so a small difference between them cannot hide a queued run.
    const claim = (workerId = 'worker') => agentStore.claimNext(workerId, new Date(Date.now() + 5_000), 60_000)
    const event = (id: string, overrides: Partial<EventEnvelope> = {}) => parseEventEnvelope({
      id, outlineId: OUTLINE_ID, actorId: bootstrap.ownerId, deviceId: 'device-contract', type: 'shortcut.deleted',
      eventVersion: 1, documentVersion: 1, schemaEpoch: 1, baseRevision: 0, origin: 'desktop',
      occurredAt: '2026-03-01T09:00:00.000Z', payload: { shortcutId: id }, ...overrides,
    })
    const events = () => repository.eventsAfter(OUTLINE_ID, 0, 100)
    const revision = () => repository.currentRevision(OUTLINE_ID)

    /** Publishes a configuration with two skills and one automation policy for webpage captures. */
    const publishAutomation = async (dispatcher: boolean, agentToolIds: string[] = []) => {
      await agentStore.publishConfiguration(OUTLINE_ID, 0, {
        version: 2, revision: 1,
        agents: [{ id: 'agent', name: 'Agent', description: '', systemPrompt: 'Work.', toolIds: agentToolIds }],
        skills: [
          { id: 'research', label: 'research', description: '', systemPrompt: 'Research.', agentId: 'agent', requiredToolIds: [] },
          { id: 'summarize', label: 'summarize', description: '', systemPrompt: 'Summarize.', agentId: 'agent', requiredToolIds: [] },
        ],
        customTools: [], globallyEnabledToolIds: agentToolIds,
      }, device.tokenId)
      await agentStore.publishComputeProfile(OUTLINE_ID, 0, { version: 1, revision: 1, provider: 'openai', modelId: 'gpt-5', credentialRef }, device.tokenId)
      await agentStore.publishAutomation(OUTLINE_ID, 0, {
        version: 1, revision: 1, enabled: true, policies: [{
          id: 'webpages', name: 'Webpages', enabled: true, priority: 1, match: { urlTypes: ['webpage'] },
          skillIds: ['research', 'summarize'],
          dispatcher: dispatcher ? { enabled: true, agentId: 'agent', allowedSkillIds: ['research', 'summarize'] } : { enabled: false, allowedSkillIds: [] },
        }],
      }, device.tokenId)
    }

    return { repository, agentStore, bootstrap, device, api, credentialRef, runInput, admit, claim, event, events, revision, publishAutomation }
  }

  const text = (value: string) => ({ type: 'text' as const, text: value })
  const sources = (count: number) => Array.from({ length: count }, (_, index) => ({ url: `https://example.com/${index}`, label: `Source ${index}` }))

  describe('attempt limits', () => {
    rule('gives a run with MCP tools exactly one attempt and bounds every other run', async () => {
      const f = await seeded()
      expect((await f.admit('run-mcp', { effectiveToolIds: [MCP_TOOL] })).maxAttempts).toBe(1)
      expect((await f.admit('run-mcp-default-runtime', { effectiveToolIds: [MCP_TOOL], runtime: undefined })).maxAttempts).toBe(1)
      expect((await f.admit('run-plain', {}, { maxAttempts: 4 })).maxAttempts).toBe(4)
      expect((await f.admit('run-clamped', {}, { maxAttempts: 99 })).maxAttempts).toBe(20)

      // One attempt means an expired lease is never recovered by replaying the run.
      const claimed = await f.agentStore.claimNext('worker', new Date(Date.now() + 5_000), 1_000)
      expect(claimed).toMatchObject({ id: 'run-mcp', attemptCount: 1 })
      const later = new Date(Date.now() + 60_000)
      const next = await f.agentStore.claimNext('other', later, 1_000)
      expect(next?.id).not.toBe('run-mcp')
      expect(await f.agentStore.getRun(OUTLINE_ID, 'run-mcp')).toMatchObject({ status: 'failed', errorCode: 'attempts_exhausted', attemptCount: 1 })
    })

    databaseRule('closes the last attempt of a run that ends when its lease expires', async () => {
      const f = await seeded()
      await f.admit('run-exhausted', {}, { maxAttempts: 2 })
      const now = Date.now()
      await f.agentStore.claimNext('first', new Date(now + 5_000), 1_000)
      await f.agentStore.claimNext('second', new Date(now + 10_000), 1_000)
      expect(await f.agentStore.claimNext('third', new Date(now + 20_000), 1_000)).toBeNull()

      expect(await f.agentStore.getRun(OUTLINE_ID, 'run-exhausted')).toMatchObject({ status: 'failed', errorCode: 'attempts_exhausted' })
      const attempts = await backend.sql!().query(
        `SELECT status, error_code, finished_at IS NOT NULL AS finished FROM agent_run_attempts
         WHERE run_id = 'run-exhausted' ORDER BY attempt_number`,
      )
      expect(attempts.rows).toEqual([
        { status: 'lease_lost', error_code: 'lease_lost', finished: true },
        { status: 'lease_lost', error_code: 'lease_lost', finished: true },
      ])
    })

    rule('records the same attempt limit for the runs a capture admits', async () => {
      const plain = await seeded({ agentMaxAttempts: 4 })
      await plain.publishAutomation(false)
      await plain.repository.createNote(plain.api, 'capture', { text: 'https://example.com/post' })
      expect((await plain.agentStore.listRuns(OUTLINE_ID, 10)).map((run) => run.maxAttempts)).toEqual([4, 4])

      await backend.reset()
      const mcp = await seeded({ agentMaxAttempts: 4, supportedAgentToolIds: [MCP_TOOL] })
      await mcp.publishAutomation(false, [MCP_TOOL])
      await mcp.repository.createNote(mcp.api, 'capture', { text: 'https://example.com/post' })
      const runs = await mcp.agentStore.listRuns(OUTLINE_ID, 10)
      expect(runs).toHaveLength(2)
      expect(runs.map((run) => run.input.effectiveToolIds)).toEqual([[MCP_TOOL], [MCP_TOOL]])
      expect(runs.map((run) => run.maxAttempts)).toEqual([1, 1])
    })
  })

  describe('event acceptance', () => {
    rule('accepts a fresh batch at contiguous revisions', async () => {
      const f = await seeded()
      expect(await f.repository.acceptEvents(f.device, 0, [f.event('a'), f.event('b')])).toEqual({
        status: 'accepted', currentRevision: 2, acknowledgements: [{ eventId: 'a', revision: 1 }, { eventId: 'b', revision: 2 }],
      })
      expect((await f.events()).map((entry) => [entry.id, entry.baseRevision, entry.revision])).toEqual([['a', 0, 1], ['b', 1, 2]])
    })

    rule('acknowledges the duplicates in a partially duplicated batch and accepts the rest', async () => {
      const f = await seeded()
      await f.repository.acceptEvents(f.device, 0, [f.event('a')])
      expect(await f.repository.acceptEvents(f.device, 1, [f.event('a'), f.event('b')])).toEqual({
        status: 'accepted', currentRevision: 2, acknowledgements: [{ eventId: 'a', revision: 1 }, { eventId: 'b', revision: 2 }],
      })
      expect((await f.events()).map((entry) => entry.id)).toEqual(['a', 'b'])
    })

    rule('refuses an event identifier reused with different content and writes nothing', async () => {
      const f = await seeded()
      await f.repository.acceptEvents(f.device, 0, [f.event('a')])
      const changed = f.event('a', { payload: { shortcutId: 'something-else' } })
      await expect(f.repository.acceptEvents(f.device, 1, [changed])).rejects.toMatchObject({ code: 'conflict' })
      await expect(f.repository.acceptEvents(f.device, 1, [changed, f.event('b')])).rejects.toMatchObject({ code: 'conflict' })
      expect(await f.revision()).toBe(1)
      expect(await f.events()).toHaveLength(1)
    })

    rule('acknowledges a retried accepted batch as a replay after other events advanced the revision', async () => {
      const f = await seeded()
      const batch = [f.event('a'), f.event('b')]
      const first = await f.repository.acceptEvents(f.device, 0, batch)
      await f.repository.createNote(f.api, 'other-writer', { text: 'Advanced by someone else' })
      expect(await f.repository.acceptEvents(f.device, 0, batch)).toEqual({
        status: 'replayed', currentRevision: 3, acknowledgements: first.status === 'accepted' ? first.acknowledgements : [],
      })
      expect(await f.revision()).toBe(3)
      expect(await f.events()).toHaveLength(3)
    })

    rule('answers a stale batch with rebase_required and the current revision, writing nothing', async () => {
      const f = await seeded()
      await f.repository.createNote(f.api, 'remote', { text: 'Remote' })
      expect(await f.repository.acceptEvents(f.device, 0, [f.event('a')])).toEqual({ status: 'rebase_required', currentRevision: 1 })
      expect(await f.repository.acceptEvents(f.device, 0, [])).toEqual({ status: 'rebase_required', currentRevision: 1 })
      expect(await f.revision()).toBe(1)
      expect((await f.events()).map((entry) => entry.type)).toEqual(['note.created'])
    })

    rule('accepts exactly one of two batches pushed at the same base revision', async () => {
      const f = await seeded()
      for (let round = 0; round < 5; round += 1) {
        const base = await f.revision()
        const outcomes = await Promise.all([
          f.repository.acceptEvents(f.device, base, [f.event(`left-${round}`, { deviceId: 'device-left' })]),
          f.repository.acceptEvents(f.device, base, [f.event(`right-${round}`, { deviceId: 'device-right' })]),
        ])
        expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['accepted', 'rebase_required'])
        expect(outcomes.find((outcome) => outcome.status === 'rebase_required')).toEqual({ status: 'rebase_required', currentRevision: base + 1 })
        expect(await f.revision()).toBe(base + 1)
      }
      expect((await f.events()).map((entry) => entry.revision)).toEqual([1, 2, 3, 4, 5])
    })

    rule('refuses an unsupported version and an event addressed to another outline', async () => {
      const f = await seeded()
      await expect(f.repository.acceptEvents(f.device, 0, [f.event('a', { documentVersion: 2 })])).rejects.toMatchObject({ code: 'upgrade_required' })
      await expect(f.repository.acceptEvents(f.device, 0, [f.event('a', { schemaEpoch: 2 })])).rejects.toMatchObject({ code: 'upgrade_required' })
      await expect(f.repository.acceptEvents(f.device, 0, [f.event('a', { outlineId: 'outline_other' })])).rejects.toMatchObject({ code: 'authorization_denied' })
      expect(await f.revision()).toBe(0)
    })

    rule('refuses an event that references an asset whose upload is not complete, atomically', async () => {
      const f = await seeded()
      const reference = f.event('asset', { type: 'asset.reference_added', payload: { assetId: ASSET_ID, alt: 'Diagram' } })
      const refusal = { code: 'conflict', message: 'The event references an unavailable asset.' }
      await expect(f.repository.acceptEvents(f.device, 0, [f.event('a'), reference])).rejects.toMatchObject(refusal)
      await f.repository.initiateAsset(f.device, { assetId: ASSET_ID, mediaType: 'image/png', byteSize: 10 })
      await expect(f.repository.acceptEvents(f.device, 0, [f.event('a'), reference])).rejects.toMatchObject(refusal)
      expect(await f.revision()).toBe(0)
      expect(await f.events()).toEqual([])

      await f.repository.completeAsset(f.device, ASSET_ID, ASSET_ID)
      expect((await f.repository.acceptEvents(f.device, 0, [f.event('a'), reference])).status).toBe('accepted')
    })
  })

  describe('agent results', () => {
    rule('refuses to place a result that references an unfinished image with the same error', async () => {
      const f = await seeded()
      await f.admit('run-image')
      await f.claim()
      const result = { version: 1 as const, nodes: [text('Root'), { type: 'image' as const, assetId: ASSET_ID, alt: 'Chart' }], sources: [] }
      const refusal = { code: 'conflict', message: 'Structured result references an unavailable asset.' }
      await expect(f.repository.commitAgentResult('run-image', 'worker', result)).rejects.toMatchObject(refusal)
      expect(await f.agentStore.getRun(OUTLINE_ID, 'run-image')).toMatchObject({ status: 'running', result: null })
      expect(await f.revision()).toBe(0)

      await f.repository.initiateAsset(f.device, { assetId: ASSET_ID, mediaType: 'image/png', byteSize: 10 })
      await f.repository.completeAsset(f.device, ASSET_ID, ASSET_ID)
      expect(await f.repository.commitAgentResult('run-image', 'worker', result)).toMatchObject({ placement: 'placed', firstRevision: 1 })
    })

    rule('caps provenance sources the same way for a worker commit and a later placement', async () => {
      const f = await seeded()
      const result = { version: 1 as const, nodes: [text('Root')], sources: sources(25) }
      await f.admit('run-placed')
      await f.claim()
      expect(await f.repository.commitAgentResult('run-placed', 'worker', result)).toMatchObject({ placement: 'placed' })

      await f.admit('run-retained', { target: { parentId: 'note_missing' } })
      await f.claim()
      expect(await f.repository.commitAgentResult('run-retained', 'worker', result)).toEqual({ placement: 'unplaced', reason: 'target_missing' })
      expect(await f.agentStore.getRun(OUTLINE_ID, 'run-retained')).toMatchObject({ status: 'completed_unplaced', placementError: 'target_missing' })
      const placed = await f.repository.placeAgentResult(f.device, 'run-retained', INBOX_ID)
      // Placing again returns the same result and writes nothing.
      expect(await f.repository.placeAgentResult(f.device, 'run-retained', INBOX_ID)).toEqual(placed)

      const committed = (await f.events()).filter((entry) => entry.type === 'agent.result_committed')
      expect(committed).toHaveLength(2)
      for (const entry of committed) {
        expect(entry.agentProvenance?.sourceUrls).toHaveLength(20)
        expect(entry.actorId).toBe(f.bootstrap.ownerId)
        expect(entry.documentVersion).toBe(1)
      }
      expect(await f.agentStore.getRun(OUTLINE_ID, 'run-retained')).toMatchObject({ status: 'completed', result: placed, placementError: null })
    })

    rule('settles a result once and tells a lost lease from a requested cancellation', async () => {
      const f = await seeded()
      const result = { version: 1 as const, nodes: [text('Root')], sources: [] }
      await f.admit('run-once')
      await f.claim()
      await expect(f.repository.commitAgentResult('run-once', 'intruder', result)).rejects.toMatchObject({ code: 'lease_lost' })
      const first = await f.repository.commitAgentResult('run-once', 'worker', result)
      expect(await f.repository.commitAgentResult('run-once', 'worker', result)).toEqual(first)
      expect((await f.events()).filter((entry) => entry.origin === 'agent')).toHaveLength(1)

      await f.admit('run-cancelled')
      await f.claim()
      await f.agentStore.requestCancellation(OUTLINE_ID, 'run-cancelled', new Date())
      await expect(f.repository.commitAgentResult('run-cancelled', 'worker', result)).rejects.toMatchObject({ code: 'run_cancelled' })
      expect(await f.revision()).toBe(1)
    })

    rule.each(['fails', 'finishes'])('ignores an outdated attempt that %s after the same worker claimed the run again', async (outcome) => {
      const f = await seeded()
      await f.admit('run-resumed')
      const attempts = [deferred<ServerPiModel>(), deferred<ServerPiModel>()]
      let started = 0
      const runner = new ServerAgentRunner({
        repository: f.repository, tools: [], leaseMs: 60_000,
        credentials: { resolve: async () => ({ provider: 'openai', apiKey: 'sk-a-very-long-secret-api-key' }) } as never,
        piModelFactory: () => attempts[started++]!.promise,
      })
      const { worker, clock } = resumingWorker(f.agentStore, { runner })
      const answer = (value: string) => scriptedModel([
        fauxAssistantMessage(fauxToolCall('emit_outline', { nodes: [{ text: value }], sources: [] })),
      ])

      await worker.tick()
      await vi.waitFor(() => expect(started).toBe(1))
      // The computer slept past the lease: the worker claims the run again while the first attempt winds down.
      clock.skewMs = 120_000
      expect(await worker.tick()).toBe(1)
      await vi.waitFor(() => expect(started).toBe(2))
      if (outcome === 'fails') attempts[0]!.reject(new Error('socket hang up'))
      else attempts[0]!.resolve(await answer('Outdated'))
      await settled()

      expect(await f.agentStore.getRun(OUTLINE_ID, 'run-resumed')).toMatchObject({ status: 'running', attemptCount: 2, errorCode: null })
      attempts[1]!.resolve(await answer('Current'))
      await worker.idle()
      expect(await f.agentStore.getRun(OUTLINE_ID, 'run-resumed')).toMatchObject({ status: 'completed', attemptCount: 2, errorCode: null })
      const { events } = await f.agentStore.activity(OUTLINE_ID, 'run-resumed', 0, 100)
      expect(events.filter((entry) => entry.kind === 'error')).toEqual([])
      const committed = (await f.events()).filter((entry) => entry.origin === 'agent')
      expect(committed).toHaveLength(1)
      expect(JSON.stringify(committed[0]!.payload)).toContain('Current')
    })

    rule('keeps revisions contiguous when a capture races an agent commit', async () => {
      const f = await seeded()
      const result = { version: 1 as const, nodes: [text('Root')], sources: [] }
      for (let round = 0; round < 4; round += 1) {
        await f.admit(`run-race-${round}`)
        await f.claim()
        await Promise.all([
          f.repository.commitAgentResult(`run-race-${round}`, 'worker', result),
          f.repository.createNote(f.api, `race-${round}`, { text: `Capture ${round}` }),
        ])
      }
      expect((await f.events()).map((entry) => entry.revision)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    })
  })

  describe('scoped agent store access', () => {
    rule('reports a run from another outline as unavailable for activity, output and transcript reads', async () => {
      const f = await seeded()
      await f.admit('run-scoped', { thread: { callId: 'run-scoped', turn: 1 } })
      await f.claim()
      await f.agentStore.appendActivity('run-scoped', { id: 'a', sequence: 1, phase: 'start', kind: 'status', label: 'Started' })
      await f.repository.commitAgentResult(
        'run-scoped', 'worker', { version: 1, nodes: [text('Root')], sources: [] }, { entries: [{ role: 'user' }], entryBytes: 16 },
      )

      expect((await f.agentStore.activity(OUTLINE_ID, 'run-scoped', 0, 10)).events).toHaveLength(1)
      expect(await f.agentStore.output(OUTLINE_ID, 'run-scoped')).not.toBeNull()
      expect(await f.agentStore.conversationEntries(OUTLINE_ID, 'run-scoped', 2)).toEqual([{ role: 'user' }])

      await expect(f.agentStore.activity('outline_other', 'run-scoped', 0, 10)).rejects.toMatchObject({ code: 'not_found' })
      expect(await f.agentStore.output('outline_other', 'run-scoped')).toBeNull()
      expect(await f.agentStore.conversationEntries('outline_other', 'run-scoped', 2)).toEqual([])
      expect(await f.agentStore.getRun('outline_other', 'run-scoped')).toBeNull()
    })
  })

  describe('outline claim and seed', () => {
    rule('refuses a second outline and a different seed with the dedicated code', async () => {
      const f = await seeded()
      const refusal = { code: 'outline_already_seeded', httpStatus: 409 }
      await expect(f.repository.claimOutline(f.device, { outlineId: 'outline_second', name: 'Other' }))
        .rejects.toMatchObject({ ...refusal, message: 'This server already holds an outline.' })
      const different = seedState()
      different.shortcuts = [{ id: 'shortcut', label: 'Different', targetNodeId: INBOX_ID }] as never
      await expect(f.repository.seedOutline(f.device, different))
        .rejects.toMatchObject({ ...refusal, message: 'This outline has already been seeded.' })
      expect(await f.repository.seedOutline(f.device, seedState())).toMatchObject({ outlineId: OUTLINE_ID, revision: 0 })
    })
  })

  describe('publication', () => {
    const configuration = {
      version: 2 as const, revision: 1,
      agents: [{ id: 'agent', name: 'Agent', description: '', systemPrompt: 'Work.', toolIds: [] }],
      skills: [{ id: 'ask', label: 'ask', description: '', systemPrompt: 'Answer.', agentId: 'agent', requiredToolIds: [] }],
      customTools: [], globallyEnabledToolIds: [],
    }

    rule('publishes a configuration and its compute profile together or not at all', async () => {
      const f = await seeded()
      const profile = { version: 1 as const, revision: 1, provider: 'openai' as const, modelId: 'gpt-5', credentialRef: f.credentialRef }

      // The compute profile is written after the configuration and fails: its revision does not start at one.
      await expect(f.agentStore.publishConfiguration(OUTLINE_ID, 0, configuration, f.device.tokenId, {
        initialComputeProfile: { ...profile, revision: 2 },
      })).rejects.toMatchObject({ code: 'conflict', message: 'Compute profile revision conflict.' })
      expect(await f.agentStore.currentConfiguration(OUTLINE_ID)).toBeNull()
      expect(await f.agentStore.currentComputeProfile(OUTLINE_ID)).toBeNull()

      await f.agentStore.publishConfiguration(OUTLINE_ID, 0, configuration, f.device.tokenId, { initialComputeProfile: profile })
      expect((await f.agentStore.currentConfiguration(OUTLINE_ID))?.configuration.revision).toBe(1)
      expect((await f.agentStore.currentComputeProfile(OUTLINE_ID))?.profile).toEqual(profile)

      // An outline that already has a profile keeps it.
      await f.agentStore.publishConfiguration(OUTLINE_ID, 1, { ...configuration, revision: 2 }, f.device.tokenId, {
        initialComputeProfile: { ...profile, modelId: 'gpt-5.5' },
      })
      expect((await f.agentStore.currentComputeProfile(OUTLINE_ID))?.profile).toEqual(profile)
    })
  })

  describe('run housekeeping', () => {
    async function stoppedRun(f: Awaited<ReturnType<typeof seeded>>, runId: string): Promise<AgentRunRecord> {
      await f.admit(runId)
      return f.agentStore.requestCancellation(OUTLINE_ID, runId, new Date())
    }

    rule('gives a retry its previous run\'s owner and admits one retry at a time', async () => {
      const f = await seeded()
      const stopped = await stoppedRun(f, 'run-failed')
      expect(stopped.status).toBe('cancelled')

      const retry = await f.agentStore.retry(OUTLINE_ID, 'run-failed', f.runInput('run-retry-1'), 3)
      expect(retry).toMatchObject({ id: 'run-retry-1', ownerId: f.bootstrap.ownerId, retryOfRunId: 'run-failed', status: 'queued' })
      // While that retry is unfinished, asking again returns it instead of admitting a second one.
      expect((await f.agentStore.retry(OUTLINE_ID, 'run-failed', f.runInput('run-retry-2'), 3)).id).toBe('run-retry-1')

      await stoppedRun(f, 'run-failed-again')
      const racing = await Promise.all([
        f.agentStore.retry(OUTLINE_ID, 'run-failed-again', f.runInput('run-race-a'), 3),
        f.agentStore.retry(OUTLINE_ID, 'run-failed-again', f.runInput('run-race-b'), 3),
      ])
      expect(racing[0].id).toBe(racing[1].id)
      const retries = (await f.agentStore.listRuns(OUTLINE_ID, 50)).filter((run) => run.retryOfRunId === 'run-failed-again')
      expect(retries).toHaveLength(1)

      await expect(f.agentStore.retry(OUTLINE_ID, 'run-retry-1', f.runInput('run-nope'), 3)).rejects.toMatchObject({ code: 'invalid_state' })
      await expect(f.agentStore.retry('outline_other', 'run-failed', f.runInput('run-nope'), 3)).rejects.toMatchObject({ code: 'not_found' })
    })

    rule('pages the run list without skipping runs admitted at the same instant', async () => {
      const f = await seeded()
      const ids = ['run-a', 'run-b', 'run-c', 'run-d', 'run-e']
      await backend.atOneInstant(OUTLINE_ID, async () => { for (const id of ids) await f.admit(id) })
      const all = await f.agentStore.listRuns(OUTLINE_ID, 50)
      expect(new Set(all.map((run) => run.admittedAt)).size).toBe(1)

      const paged: string[] = []
      let cursor: string | undefined
      for (let page = 0; page < 5; page += 1) {
        const runs = await f.agentStore.listRuns(OUTLINE_ID, 2, cursor)
        paged.push(...runs.map((run) => run.id))
        if (runs.length < 2) break
        cursor = encodeRunCursor(runs.at(-1)!)
      }
      expect(paged).toEqual([...ids].sort().reverse())

      // A cursor from before the tie-breaker existed is still a valid position.
      expect(await f.agentStore.listRuns(OUTLINE_ID, 50, all[0]!.admittedAt)).toEqual([])
      expect(await f.agentStore.listRuns(OUTLINE_ID, 50, new Date(Date.parse(all[0]!.admittedAt) + 1).toISOString())).toHaveLength(5)
      await expect(f.agentStore.listRuns(OUTLINE_ID, 50, 'not-a-cursor')).rejects.toMatchObject({ code: 'invalid_request' })
    })

    databaseRule('keeps only the seed and the newest checkpoint however often the checkpoint is read', async () => {
      const f = await seeded()
      for (let index = 0; index < 4; index += 1) {
        await f.repository.createNote(f.api, `note-${index}`, { text: `Note ${index}` })
        expect((await f.repository.checkpoint(OUTLINE_ID)).revision).toBe(index + 1)
        await f.repository.checkpoint(OUTLINE_ID)
      }
      const stored = await backend.sql!().query<{ revision: string }>(
        'SELECT revision FROM outline_checkpoints WHERE outline_id = $1 ORDER BY revision', [OUTLINE_ID],
      )
      expect(stored.rows.map((row) => Number(row.revision))).toEqual([0, 4])
      // The seed checkpoint still makes an identical re-seed idempotent.
      expect(await f.repository.seedOutline(f.device, seedState())).toMatchObject({ revision: 0 })
    })
  })

  describe('capture automation', () => {
    function classifierFor(f: Awaited<ReturnType<typeof seeded>>, select: () => Promise<string[]>, overrides: Partial<ConstructorParameters<typeof CaptureClassifier>[0]> = {}) {
      const failures: unknown[] = []
      const classifier = new CaptureClassifier({
        store: f.agentStore, classifyFailure: classifyRunFailure, maxBackoffMs: 0,
        dispatcherForAgent: async () => ({ classify: select }),
        onError: (error) => failures.push(error), ...overrides,
      })
      const classifyNext = async (): Promise<boolean> => {
        const job = await f.agentStore.claimNextClassification('worker', new Date(Date.now() + 5_000), 60_000)
        if (job) await classifier.execute(job)
        return Boolean(job)
      }
      return { classifier, classifyNext, failures }
    }

    rule('admits the runs of a fixed-skill policy with the note, once', async () => {
      const f = await seeded()
      await f.publishAutomation(false)
      const first = await f.repository.createNote(f.api, 'capture', { text: 'https://example.com/post' })
      const replay = await f.repository.createNote(f.api, 'capture', { text: 'https://example.com/post' })
      expect(replay).toEqual({ response: first.response, replayed: true })
      const runs = await f.agentStore.listRuns(OUTLINE_ID, 10)
      expect(runs.map((run) => run.skillId).sort()).toEqual(['research', 'summarize'])
      expect(runs.every((run) => run.trigger === 'inbox_automation' && run.input.baseRevision === first.response.revision)).toBe(true)
      expect(await f.agentStore.classification(OUTLINE_ID, first.response.noteId)).toBeNull()

      // A capture outside the Inbox, or one no policy matches, admits nothing.
      await f.repository.createNote(f.api, 'elsewhere', { text: 'https://example.com/other', parentId: 'note_bullet' })
      await f.repository.createNote(f.api, 'plain', { text: 'No link' })
      expect(await f.agentStore.listRuns(OUTLINE_ID, 10)).toHaveLength(2)
    })

    rule('queues a classification job with the capture and classifies it after a restart, once', async () => {
      const f = await seeded()
      await f.publishAutomation(true)
      const created = await f.repository.createNote(f.api, 'capture', { text: 'https://example.com/post', source: { application: 'Shortcuts' } })
      expect(await f.agentStore.classification(OUTLINE_ID, created.response.noteId)).toMatchObject({
        status: 'queued', attemptCount: 0, policyRevision: 1, baseRevision: created.response.revision,
        capture: { text: 'https://example.com/post', source: { application: 'Shortcuts' } },
      })
      expect(await f.agentStore.listRuns(OUTLINE_ID, 10)).toEqual([])

      // Nothing from the capturing process survives except what it stored: a new repository,
      // classifier and worker pick the job up.
      const restarted = backend.name === 'in-memory' ? f.repository : backend.open()
      const seen: unknown[] = []
      const classifier = new CaptureClassifier({
        store: restarted.agentStore, classifyFailure: classifyRunFailure,
        dispatcherForAgent: async () => ({ classify: async (input) => { seen.push(input); return ['research'] } }),
      })
      const worker = new ServerAgentWorker({
        store: { claimNext: async () => null, claimNextClassification: (...args) => restarted.agentStore.claimNextClassification(...args) },
        runner: { execute: async () => undefined } as never, classifier,
        workerId: 'worker-after-restart', concurrency: 2, pollMs: 10, leaseMs: 60_000,
      })
      expect(await worker.tick()).toBe(1)
      await worker.idle()
      expect(seen).toEqual([{ text: 'https://example.com/post', source: { application: 'Shortcuts' }, allowedSkillIds: ['research', 'summarize'] }])
      expect(await f.agentStore.classification(OUTLINE_ID, created.response.noteId)).toMatchObject({ status: 'completed', attemptCount: 1 })
      const runs = await f.agentStore.listRuns(OUTLINE_ID, 10)
      expect(runs).toHaveLength(1)
      expect(runs[0]).toMatchObject({
        trigger: 'inbox_automation', skillId: 'research', policyId: 'webpages', ownerId: f.bootstrap.ownerId,
        triggerIdentity: `capture:${created.response.noteId}:policy:1:skill:research`,
        input: { source: { nodeId: created.response.noteId }, target: { parentId: created.response.noteId } },
      })
      expect(await worker.tick()).toBe(0)
      expect(await f.agentStore.listRuns(OUTLINE_ID, 10)).toHaveLength(1)
    })

    rule('admits each selected skill exactly once when a classification is retried after partially admitting', async () => {
      const f = await seeded()
      await f.publishAutomation(true)
      const created = await f.repository.createNote(f.api, 'capture', { text: 'https://example.com/post' })

      // The first attempt admits one of its two runs and then dies before finishing the job.
      const crashing = classifierFor(f, async () => ['research', 'summarize'], {
        store: {
          automationContext: (outlineId) => f.agentStore.automationContext(outlineId),
          failClassification: (...args) => f.agentStore.failClassification(...args),
          completeClassification: async (_jobId, _workerId, admissions) => {
            await f.agentStore.admitRun(admissions[0]!)
            throw new Error('worker crashed')
          },
        },
      })
      expect(await crashing.classifyNext()).toBe(true)
      expect(crashing.failures).toHaveLength(1)
      expect(await f.agentStore.listRuns(OUTLINE_ID, 10)).toHaveLength(1)
      expect(await f.agentStore.classification(OUTLINE_ID, created.response.noteId)).toMatchObject({ status: 'queued', attemptCount: 1 })

      const retrying = classifierFor(f, async () => ['research', 'summarize'])
      expect(await retrying.classifyNext()).toBe(true)
      expect(await f.agentStore.classification(OUTLINE_ID, created.response.noteId)).toMatchObject({ status: 'completed', attemptCount: 2 })
      const runs = await f.agentStore.listRuns(OUTLINE_ID, 10)
      expect(runs.map((run) => run.skillId).sort()).toEqual(['research', 'summarize'])
      expect(await retrying.classifyNext()).toBe(false)
    })

    rule('keeps the capture, admits nothing and records the reason when the dispatcher keeps failing', async () => {
      const f = await seeded({ agentMaxAttempts: 2 })
      await f.publishAutomation(true)
      const created = await f.repository.createNote(f.api, 'capture', { text: 'https://example.com/post' })
      const failing = classifierFor(f, async () => { throw new Error('credential rejected by provider') })

      expect(await failing.classifyNext()).toBe(true)
      expect(await f.agentStore.classification(OUTLINE_ID, created.response.noteId)).toMatchObject({ status: 'queued', attemptCount: 1 })
      expect(await failing.classifyNext()).toBe(true)
      expect(await failing.classifyNext()).toBe(false)
      expect(failing.failures).toHaveLength(2)
      expect(await f.agentStore.classification(OUTLINE_ID, created.response.noteId)).toMatchObject({
        status: 'failed', attemptCount: 2, errorCode: 'dependency_unavailable', errorDetail: 'credential rejected by provider',
      })
      expect(await f.agentStore.listRuns(OUTLINE_ID, 10)).toEqual([])
      expect((await f.events()).map((entry) => entry.type)).toEqual(['note.created'])
    })

    rule('ignores an outdated classification attempt after the same worker claimed the job again', async () => {
      const f = await seeded()
      await f.publishAutomation(true)
      const created = await f.repository.createNote(f.api, 'capture', { text: 'https://example.com/post' })
      const attempts = [deferred<string[]>(), deferred<string[]>()]
      let started = 0
      const { classifier } = classifierFor(f, () => attempts[started++]!.promise)
      const { worker, clock } = resumingWorker(f.agentStore, { classifier })

      await worker.tick()
      await vi.waitFor(() => expect(started).toBe(1))
      clock.skewMs = 120_000
      expect(await worker.tick()).toBe(1)
      await vi.waitFor(() => expect(started).toBe(2))
      attempts[0]!.reject(new Error('socket hang up'))
      await settled()

      expect(await f.agentStore.classification(OUTLINE_ID, created.response.noteId)).toMatchObject({ status: 'running', attemptCount: 2, errorCode: null })
      attempts[1]!.resolve(['research'])
      await worker.idle()
      expect(await f.agentStore.classification(OUTLINE_ID, created.response.noteId)).toMatchObject({ status: 'completed', attemptCount: 2 })
      expect((await f.agentStore.listRuns(OUTLINE_ID, 10)).map((run) => run.skillId)).toEqual(['research'])
    })

    rule('recovers a classification whose worker died holding the lease, within the attempt bound', async () => {
      const f = await seeded({ agentMaxAttempts: 2 })
      await f.publishAutomation(true)
      const created = await f.repository.createNote(f.api, 'capture', { text: 'https://example.com/post' })
      const now = Date.now()
      expect(await f.agentStore.claimNextClassification('dead-worker', new Date(now + 5_000), 1_000)).toMatchObject({ attemptCount: 1 })
      expect(await f.agentStore.claimNextClassification('other', new Date(now + 5_500), 1_000)).toBeNull()
      expect(await f.agentStore.claimNextClassification('other', new Date(now + 10_000), 1_000)).toMatchObject({ attemptCount: 2, leaseOwner: 'other' })
      await expect(f.agentStore.completeClassification(created.response.noteId, 'dead-worker', [])).rejects.toMatchObject({ code: 'lease_lost' })
      // The second holder dies too: the bound is reached and the job ends as failed.
      expect(await f.agentStore.claimNextClassification('third', new Date(now + 20_000), 1_000)).toBeNull()
      expect(await f.agentStore.classification(OUTLINE_ID, created.response.noteId)).toMatchObject({ status: 'failed', errorCode: 'attempts_exhausted' })
    })
  })
})
