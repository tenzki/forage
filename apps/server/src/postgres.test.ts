// @vitest-environment node
import { Pool } from 'pg'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PostgresServerRepository } from './postgres'
import { createServerPool } from './postgresPool'
import { applyMigrations, loadMigrations } from './migrate'
import { CaptureClassifier } from './services/captureClassifier'
import { requireBoundOutline } from './repository'
import { createInitialOutlineState } from '@forage/domain'
import { repairSystemNodes } from '@forage/document'
import { parseEventEnvelope } from '@forage/domain'
import { PostgresProviderCredentialStore } from './postgresCredentialStore'
import {
  AGENT_ACTIVITY_CHANNEL,
  OUTLINE_CHANGED_CHANNEL,
  PostgresOutlineChangeNotifier,
  type OutlineChangeSignal,
} from './outlineStream'
import { ServerCredentialService } from './credentialService'
import type { RunThread, RuntimeTool } from '@forage/agent-contracts'
import { queryCanonicalOutline } from '@forage/document'
import {
  fauxAssistantMessage, fauxText, fauxToolCall, scriptedModel, type Context, type FauxResponseStep,
} from '@forage/pi-runtime/test-support'
import { AgentStoreError, type AgentRunRecord } from './agentStore'
import { ServerAgentRunner, ServerAgentWorker, classifyRunFailure } from './serverRunner'

const connectionString = process.env.TEST_DATABASE_URL ?? 'postgres://forage:forage@127.0.0.1:55437/forage_contract_test'

if (process.env.TEST_DATABASE_URL && new URL(process.env.TEST_DATABASE_URL).pathname !== '/forage_contract_test') {
  throw new Error('Destructive PostgreSQL contracts require the dedicated forage_contract_test database.')
}

// Every test truncates every table, so pointing this at the development database would
// destroy local outlines, owners, and credentials. Refuse rather than wipe them.
if (process.env.TEST_DATABASE_URL && process.env.TEST_DATABASE_URL === process.env.DATABASE_URL) {
  throw new Error(
    'TEST_DATABASE_URL must not equal DATABASE_URL: these tests TRUNCATE every table. '
    + 'Point TEST_DATABASE_URL at a dedicated database such as forage_contract_test.',
  )
}


const SEED_INBOX_ID = 'note_inbox'
const SEED_OUTLINE_ID = 'outline_seed'

/** The document a freshly seeded outline starts from: Inbox, Daily Notes, one empty bullet. */
function seedDocumentState(ids: { inbox: string; daily: string; bullet: string }) {
  const systemIds = [ids.inbox, ids.daily]
  const repaired = repairSystemNodes({
    type: 'doc',
    content: [{
      type: 'bulletList',
      content: [{
        type: 'listItem',
        attrs: {
          nodeId: ids.bullet, nodeType: 'user', collapsed: false, bulletKind: 'bullet',
          completed: false, systemRole: null, dailyDate: null,
        },
        content: [{ type: 'paragraph' }],
      }],
    }],
  }, () => systemIds.shift()!)
  return createInitialOutlineState(repaired.doc)
}

/** Bootstraps, claims, and seeds so a test starts from a ready outline. */
async function bootstrapSeeded(repository: PostgresServerRepository, email = 'owner@test.invalid') {
  const bootstrap = await repository.bootstrapOwner(email)
  await repository.claimOutline(await repository.authenticate(bootstrap.deviceToken, 'sync'), {
    outlineId: SEED_OUTLINE_ID, name: 'Notes',
  })
  await repository.seedOutline(
    requireBoundOutline(requireBoundOutline(await repository.authenticate(bootstrap.deviceToken, 'sync'))),
    seedDocumentState({ inbox: SEED_INBOX_ID, daily: 'note_daily', bullet: 'note_bullet' }),
  )
  return { ...bootstrap, outlineId: SEED_OUTLINE_ID, inboxId: SEED_INBOX_ID }
}

const pool = new Pool({ connectionString })
const describePostgres = process.env.TEST_DATABASE_URL ? describe : describe.skip

describePostgres('PostgreSQL server repository', () => {
  beforeAll(async () => {
    await applyMigrations(pool, await loadMigrations())
  })

  beforeEach(async () => {
    await pool.query(`
      TRUNCATE idempotency_records, credentials, note_projections, outline_checkpoints,
        outline_projections, assets, outline_events, outlines, owners RESTART IDENTITY CASCADE
    `)
  })
  it('keeps the worker running when the database drops its connections', async () => {
    const onConnectionError = vi.fn()
    const serverPool = createServerPool(`${connectionString}?application_name=forage_drop_test`, onConnectionError)
    const drop = () => pool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name='forage_drop_test'")
    const { agentStore } = new PostgresServerRepository(serverPool, { instanceId: 'drop-test' })
    let polls = 0
    const worker = new ServerAgentWorker({
      store: {
        claimNext: async (...args) => {
          const claimed = await agentStore.claimNext(...args)
          polls += 1
          return claimed
        },
        claimNextClassification: async () => null,
      },
      runner: { execute: async () => undefined } as never,
      workerId: 'worker', concurrency: 1, pollMs: 10, leaseMs: 30_000, onPollError: () => undefined,
    })
    try {
      worker.start()
      await vi.waitFor(() => expect(polls).toBeGreaterThan(0))
      // One connection is checked out between queries and another is idle when the server drops them.
      const held = await serverPool.connect()
      await drop()
      await vi.waitFor(() => expect(onConnectionError).toHaveBeenCalled())
      await expect(held.query('SELECT 1')).rejects.toThrow()
      held.release(true)
      const before = polls
      await vi.waitFor(() => expect(polls).toBeGreaterThan(before), { timeout: 5_000 })
    } finally {
      await worker.stop()
      await serverPool.end()
    }
  })

  describe('redesigned provider accounts', () => {
    const providerFixture = async () => {
      const repository = new PostgresServerRepository(pool, { instanceId: 'settings-contract' })
      const bootstrap = await bootstrapSeeded(repository)
      const store = new PostgresProviderCredentialStore(pool)
      const service = new ServerCredentialService(store, {
        validateApiKey: async () => undefined,
        encryptionKeys: [{ version: 1, keyBase64: Buffer.alloc(32, 12).toString('base64') }],
      })
      const device = requireBoundOutline(await repository.authenticate(bootstrap.deviceToken, 'agents:manage'))
      return { repository, bootstrap, store, service, device }
    }

    it.each(['anthropic', 'openrouter', 'opencode-go', 'openai'] as const)('encrypts, scopes, and reconnects %s without changing its selected reference', async (provider) => {
      const { repository, bootstrap, service, device } = await providerFixture()
      const secret = `fixture-only-${provider}-credential-not-valid`
      const credential = await service.enrollApiKey(bootstrap.ownerId, bootstrap.outlineId, secret, provider)
      const profile = { version: 1 as const, revision: 1, provider, modelId: 'fixture-model', credentialRef: credential.id }
      await repository.agentStore.publishComputeProfile(bootstrap.outlineId, 0, profile, device.tokenId)
      const replacement = await service.enrollApiKey(bootstrap.ownerId, bootstrap.outlineId, `${secret}-replacement`, provider)
      expect(replacement.id).toBe(credential.id)
      expect((await repository.agentStore.currentComputeProfile(bootstrap.outlineId))?.profile).toEqual(profile)
      expect(await service.accounts(bootstrap.ownerId, bootstrap.outlineId)).toHaveLength(1)
      expect(await service.accounts('another-owner', bootstrap.outlineId)).toEqual([])
      expect(await service.accounts(bootstrap.ownerId, 'another-outline')).toEqual([])
      const row = (await pool.query('SELECT * FROM agent_provider_credentials WHERE id=$1', [credential.id])).rows[0]
      expect(row.ciphertext).toBeInstanceOf(Buffer)
      expect(row.ciphertext.toString()).not.toContain(secret)
      expect(JSON.stringify(await service.accounts(bootstrap.ownerId, bootstrap.outlineId))).not.toContain(secret)
      await expect(service.resolve(credential.id, 'another-owner', bootstrap.outlineId)).rejects.toThrow()
    })

    it('serializes concurrent same-provider enrollment and rolls back failed credential mutation', async () => {
      const { bootstrap, store, service } = await providerFixture()
      const enrolled = await Promise.all([
        service.enrollApiKey(bootstrap.ownerId, bootstrap.outlineId, 'fixture-only-first-anthropic-key', 'anthropic'),
        service.enrollApiKey(bootstrap.ownerId, bootstrap.outlineId, 'fixture-only-second-anthropic-key', 'anthropic'),
      ])
      expect(enrolled[0]!.id).toBe(enrolled[1]!.id)
      const before = await store.get(enrolled[0]!.id)
      await expect(store.mutate(enrolled[0]!.id, async (record) => {
        await pool.query('SELECT 1')
        throw new Error(`fixture rollback for ${record.provider}`)
      })).rejects.toThrow('fixture rollback')
      expect(await store.get(enrolled[0]!.id)).toEqual(before)
      expect(await service.accounts(bootstrap.ownerId, bootstrap.outlineId)).toHaveLength(1)
    })

    it('commits exactly one competing profile revision and retains the winning provider/model/reference', async () => {
      const { repository, bootstrap, service, device } = await providerFixture()
      const first = await service.enrollApiKey(bootstrap.ownerId, bootstrap.outlineId, 'fixture-only-openai-key-not-valid', 'openai')
      const second = await service.enrollApiKey(bootstrap.ownerId, bootstrap.outlineId, 'fixture-only-anthropic-key-not-valid', 'anthropic')
      const profiles = [
        { version: 1 as const, revision: 1, provider: 'openai' as const, modelId: 'gpt-5.5', credentialRef: first.id },
        { version: 1 as const, revision: 1, provider: 'anthropic' as const, modelId: 'fixture-model', credentialRef: second.id },
      ]
      const results = await Promise.allSettled(profiles.map((profile) => repository.agentStore.publishComputeProfile(bootstrap.outlineId, 0, profile, device.tokenId)))
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
      const winner = results.findIndex((result) => result.status === 'fulfilled')
      expect((await repository.agentStore.currentComputeProfile(bootstrap.outlineId))?.profile).toEqual(profiles[winner])
      await expect(pool.query("UPDATE agent_compute_profiles SET provider='unsupported-future-provider' WHERE outline_id=$1", [bootstrap.outlineId])).rejects.toThrow()
      expect((await repository.agentStore.currentComputeProfile(bootstrap.outlineId))?.profile).toEqual(profiles[winner])
    })
  })
  it('allows a claimed outline with no inbox and an unbound credential', async () => {
    await pool.query(`INSERT INTO owners(id, email) VALUES ('owner_1', 'a@b.invalid')`)
    await pool.query(
      `INSERT INTO outlines(id, owner_id, name, api_inbox_id, state)
       VALUES ('outline_1', 'owner_1', 'Notes', NULL, 'seeding')`,
    )
    await pool.query(
      `INSERT INTO credentials(id, owner_id, outline_id, kind, name, secret_hash, scopes)
       VALUES ('token_1', 'owner_1', NULL, 'device', 'desktop', 'hash', ARRAY['sync'])`,
    )
    const outline = await pool.query(`SELECT state, api_inbox_id FROM outlines WHERE id = 'outline_1'`)
    expect(outline.rows[0]).toEqual({ state: 'seeding', api_inbox_id: null })
  })

  it('rejects an unknown outline state', async () => {
    await pool.query(`INSERT INTO owners(id, email) VALUES ('owner_2', 'c@d.invalid')`)
    await expect(pool.query(
      `INSERT INTO outlines(id, owner_id, name, api_inbox_id, state)
       VALUES ('outline_2', 'owner_2', 'Notes', NULL, 'archived')`,
    )).rejects.toThrow()
  })

  it('rejects a ready outline with no inbox', async () => {
    await pool.query(`INSERT INTO owners(id, email) VALUES ('owner_3', 'e@f.invalid')`)
    await expect(pool.query(
      `INSERT INTO outlines(id, owner_id, name, api_inbox_id, state)
       VALUES ('outline_3', 'owner_3', 'Notes', NULL, 'ready')`,
    )).rejects.toThrow()
  })

  it('bootstraps an owner with no outline and unbound tokens', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const result = await repository.bootstrapOwner('owner@test.invalid')
    expect(result).toEqual({
      ownerId: expect.stringMatching(/^owner_/),
      apiToken: expect.stringMatching(/^fg_api_/),
      deviceToken: expect.stringMatching(/^fg_device_/),
    })
    expect((await pool.query('SELECT id FROM outlines')).rowCount).toBe(0)
    expect((await repository.authenticate(result.deviceToken, 'sync')).outlineId).toBeNull()
  })

  it('claims a blank server and binds every credential the owner holds', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await repository.bootstrapOwner('owner@test.invalid')
    const claim = await repository.claimOutline(
      await repository.authenticate(bootstrap.deviceToken, 'sync'),
      { outlineId: 'outline_claimed', name: 'Notes' },
    )
    expect(claim).toEqual({ outlineId: 'outline_claimed', state: 'seeding' })
    expect((await repository.authenticate(bootstrap.deviceToken, 'sync')).outlineId).toBe('outline_claimed')
    // The capture token must come along, or the notes API could never reach the outline.
    expect((await repository.authenticate(bootstrap.apiToken, 'notes:create')).outlineId).toBe('outline_claimed')
  })

  it('is idempotent when the same credential re-claims the same outline', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await repository.bootstrapOwner('owner@test.invalid')
    await repository.claimOutline(
      await repository.authenticate(bootstrap.deviceToken, 'sync'),
      { outlineId: 'outline_claimed', name: 'Notes' },
    )
    const again = await repository.claimOutline(
      await repository.authenticate(bootstrap.deviceToken, 'sync'),
      { outlineId: 'outline_claimed', name: 'Notes' },
    )
    expect(again).toEqual({ outlineId: 'outline_claimed', state: 'seeding' })
  })

  it('rejects a claim of a second outline', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await repository.bootstrapOwner('owner@test.invalid')
    await repository.claimOutline(
      await repository.authenticate(bootstrap.deviceToken, 'sync'),
      { outlineId: 'outline_claimed', name: 'Notes' },
    )
    await expect(repository.claimOutline(
      await repository.authenticate(bootstrap.deviceToken, 'sync'),
      { outlineId: 'outline_other', name: 'Notes' },
    )).rejects.toThrow(/already holds an outline/i)
  })

  it('seeds a claimed outline and derives the inbox from the document', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await bootstrapSeeded(repository)
    const outline = await pool.query('SELECT state, api_inbox_id FROM outlines WHERE id = $1', [bootstrap.outlineId])
    expect(outline.rows[0]).toEqual({ state: 'ready', api_inbox_id: SEED_INBOX_ID })
    const checkpoint = await repository.checkpoint(bootstrap.outlineId)
    expect(checkpoint.revision).toBe(0)
    const notes = await pool.query('SELECT id FROM note_projections WHERE outline_id = $1', [bootstrap.outlineId])
    expect(notes.rowCount).toBe(3)
  })

  it('admits canonical nodes even when their disposable note row is missing', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await bootstrapSeeded(repository)
    const principal = requireBoundOutline(await repository.authenticate(bootstrap.deviceToken, 'agents:execute'))
    await pool.query('DELETE FROM note_projections WHERE outline_id=$1 AND id=$2', [bootstrap.outlineId, bootstrap.inboxId])

    await expect(repository.runAdmissionContext(principal, bootstrap.inboxId, bootstrap.inboxId)).resolves.toMatchObject({
      baseRevision: 0,
      sourceText: 'Inbox',
    })
  })

  it('rebuilds a falsely-current but incomplete note projection idempotently', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await bootstrapSeeded(repository)
    await pool.query('DELETE FROM note_projections WHERE outline_id=$1 AND id=$2', [bootstrap.outlineId, bootstrap.inboxId])
    await pool.query(
      `UPDATE note_projection_status SET source_revision=0,schema_version=1,rebuild_status='ready' WHERE outline_id=$1`,
      [bootstrap.outlineId],
    )

    // Row-count validation detects corruption even when metadata claims the cache is current.
    expect(await repository.reconcileNoteProjections()).toBe(1)
    expect((await pool.query('SELECT id FROM note_projections WHERE outline_id=$1 AND id=$2', [bootstrap.outlineId, bootstrap.inboxId])).rowCount).toBe(1)
    expect(await repository.reconcileNoteProjections()).toBe(0)
  })

  it('is idempotent for an identical re-seed and rejects a different one', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await bootstrapSeeded(repository)
    const device = requireBoundOutline(await repository.authenticate(bootstrap.deviceToken, 'sync'))
    const identical = seedDocumentState({ inbox: SEED_INBOX_ID, daily: 'note_daily', bullet: 'note_bullet' })
    await expect(repository.seedOutline(device, identical)).resolves.toMatchObject({ revision: 0 })
    const different = seedDocumentState({ inbox: SEED_INBOX_ID, daily: 'note_daily', bullet: 'note_other' })
    await expect(repository.seedOutline(device, different)).rejects.toThrow(/already been seeded/i)
  })

  it('rejects a seed referencing an asset that is not uploaded', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const boot = await repository.bootstrapOwner('owner@test.invalid')
    await repository.claimOutline(
      await repository.authenticate(boot.deviceToken, 'sync'),
      { outlineId: 'outline_assets', name: 'Notes' },
    )
    const device = requireBoundOutline(await repository.authenticate(boot.deviceToken, 'sync'))
    const state = seedDocumentState({ inbox: SEED_INBOX_ID, daily: 'note_daily', bullet: 'note_bullet' })
    const withAsset = JSON.parse(JSON.stringify(state)) as typeof state
    ;(withAsset.doc.content as unknown[]).push({
      type: 'generatedImageItem', attrs: { nodeId: 'note_image', assetId: 'a'.repeat(64), alt: 'x' },
    })
    await expect(repository.seedOutline(device, withAsset)).rejects.toThrow(/not uploaded/i)
  })

  it('refuses outline traffic until the outline is seeded', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const boot = await repository.bootstrapOwner('owner@test.invalid')
    await repository.claimOutline(
      await repository.authenticate(boot.deviceToken, 'sync'),
      { outlineId: 'outline_pending', name: 'Notes' },
    )
    expect(await repository.outlineState('outline_pending')).toBe('seeding')
  })

  it('serializes concurrent note acceptance into contiguous outline revisions', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await bootstrapSeeded(repository, 'owner@test.invalid')
    const principal = requireBoundOutline(await repository.authenticate(bootstrap.apiToken, 'notes:create'))

    const results = await Promise.all([
      repository.createNote(principal, 'key-1', { text: 'First' }),
      repository.createNote(principal, 'key-2', { text: 'Second' }),
    ])

    expect(results.map((result) => result.response.revision).sort()).toEqual([1, 2])
    expect(await repository.currentRevision(bootstrap.outlineId)).toBe(2)
  })

  it('keeps accepted events immutable at the database boundary', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await bootstrapSeeded(repository, 'owner@test.invalid')
    const principal = requireBoundOutline(await repository.authenticate(bootstrap.apiToken, 'notes:create'))
    await repository.createNote(principal, 'key-1', { text: 'Immutable' })

    await expect(pool.query(`UPDATE outline_events SET payload = '{}' WHERE outline_id = $1`, [bootstrap.outlineId]))
      .rejects.toThrow(/immutable/i)
    expect(await repository.currentRevision(bootstrap.outlineId)).toBe(1)
  })

  it('rolls back a stale event batch without advancing revision', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await bootstrapSeeded(repository, 'owner@test.invalid')
    const api = requireBoundOutline(await repository.authenticate(bootstrap.apiToken, 'notes:create'))
    const device = requireBoundOutline(await repository.authenticate(bootstrap.deviceToken, 'sync'))
    await repository.createNote(api, 'key-1', { text: 'Remote' })

    expect(await repository.acceptEvents(device, 0, [])).toEqual({ status: 'rebase_required', currentRevision: 1 })
    expect(await repository.currentRevision(bootstrap.outlineId)).toBe(1)
  })

  it('makes duplicate event retries idempotent and rolls back projection failures', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await bootstrapSeeded(repository, 'owner@test.invalid')
    const device = requireBoundOutline(await repository.authenticate(bootstrap.deviceToken, 'sync'))
    const base = {
      outlineId: bootstrap.outlineId, actorId: bootstrap.ownerId, deviceId: 'device-test',
      eventVersion: 1, documentVersion: 1, schemaEpoch: 1, baseRevision: 0,
      origin: 'desktop' as const, occurredAt: '2026-08-30T12:00:00.000Z',
    }
    const valid = parseEventEnvelope({ ...base, id: 'event-once', type: 'shortcut.deleted', payload: { shortcutId: 'missing' } })
    const first = await repository.acceptEvents(device, 0, [valid])
    expect(first).toEqual({ status: 'accepted', acknowledgements: [{ eventId: 'event-once', revision: 1 }], currentRevision: 1 })
    // The retry carries a base revision that is now stale; it is still recognised as a replay.
    expect(await repository.acceptEvents(device, 0, [valid])).toEqual({ ...first, status: 'replayed' })
    expect((await pool.query('SELECT count(*)::int AS count FROM outline_events')).rows[0].count).toBe(1)

    const invalid = parseEventEnvelope({
      ...base, id: 'event-invalid', baseRevision: 1, type: 'document.steps_applied',
      payload: { steps: [{ stepType: 'unknown' }], inverseSteps: [{}], beforeHash: 'a'.repeat(64), afterHash: 'b'.repeat(64) },
    })
    await expect(repository.acceptEvents(device, 1, [invalid])).rejects.toThrow()
    expect(await repository.currentRevision(bootstrap.outlineId)).toBe(1)
    expect((await pool.query('SELECT count(*)::int AS count FROM outline_events')).rows[0].count).toBe(1)
  })

  it('claims a queued run once across competing workers and recovers an expired lease', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await bootstrapSeeded(repository, 'owner@test.invalid')
    const device = requireBoundOutline(await repository.authenticate(bootstrap.deviceToken, 'agents:manage'))
    const service = new ServerCredentialService(new PostgresProviderCredentialStore(pool), {
      validateApiKey: async () => undefined,
      encryptionKeys: [{ version: 1, keyBase64: Buffer.alloc(32, 6).toString('base64') }],
    })
    const credential = await service.enrollApiKey(bootstrap.ownerId, bootstrap.outlineId, 'sk-a-very-long-secret-api-key')
    const configuration = {
      version: 1 as const, revision: 1,
      agents: [{ id: 'agent', name: 'Agent', description: 'Agent', systemPrompt: 'Work.', modelId: 'gpt-5', toolIds: [], credentialRef: credential.id }],
      skills: [{ id: 'skill', label: 'skill', description: 'Skill', systemPrompt: 'Write.', agentId: 'agent', requiredToolIds: [] }],
      customTools: [], globallyEnabledToolIds: [],
    }
    await repository.agentStore.publishConfiguration(bootstrap.outlineId, 0, configuration, device.tokenId)
    await repository.agentStore.admitRun({
      ownerId: bootstrap.ownerId, trigger: 'manual', triggerIdentity: 'manual:1', maxAttempts: 2,
      input: {
        version: 1, runId: 'run-pg', executionMode: 'server', outlineId: bootstrap.outlineId,
        source: { nodeId: bootstrap.inboxId, text: 'Source' }, target: { parentId: bootstrap.inboxId },
        baseRevision: 0, configurationRevision: 1, credentialRef: credential.id,
        agent: configuration.agents[0]!, skill: configuration.skills[0]!, effectiveToolIds: [], prompt: 'Run.', context: [],
      },
    })
    const claimAt = new Date(Date.now() + 1_000)
    const claims = await Promise.all([
      repository.agentStore.claimNext('worker-a', claimAt, 10_000),
      repository.agentStore.claimNext('worker-b', claimAt, 10_000),
    ])
    expect(claims.filter(Boolean)).toHaveLength(1)
    const recovered = await repository.agentStore.claimNext('worker-c', new Date(claimAt.getTime() + 20_000), 1_000)
    expect(recovered).toMatchObject({ id: 'run-pg', attemptCount: 2, leaseOwner: 'worker-c' })
  })

  it('admits Inbox automation in the same idempotent capture transaction', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test', supportedAgentToolIds: ['youtube_transcript'] })
    const bootstrap = await bootstrapSeeded(repository, 'owner@test.invalid')
    const device = requireBoundOutline(await repository.authenticate(bootstrap.deviceToken, 'agents:manage'))
    const service = new ServerCredentialService(new PostgresProviderCredentialStore(pool), {
      validateApiKey: async () => undefined,
      encryptionKeys: [{ version: 1, keyBase64: Buffer.alloc(32, 7).toString('base64') }],
    })
    const credential = await service.enrollApiKey(bootstrap.ownerId, bootstrap.outlineId, 'sk-a-very-long-secret-api-key')
    await repository.agentStore.publishConfiguration(bootstrap.outlineId, 0, {
      version: 1, revision: 1,
      agents: [{ id: 'agent', name: 'Agent', description: 'Agent', systemPrompt: 'Work.', modelId: 'gpt-5', toolIds: ['youtube_transcript'], credentialRef: credential.id }],
      skills: [{ id: 'summarize', label: 'summarize', description: 'Summarize', systemPrompt: 'Write.', agentId: 'agent', requiredToolIds: ['youtube_transcript'] }],
      customTools: [], globallyEnabledToolIds: ['youtube_transcript'],
    }, device.tokenId)
    await repository.agentStore.publishComputeProfile(bootstrap.outlineId, 0, {
      version: 1, revision: 1, provider: 'openai', modelId: 'gpt-5', credentialRef: credential.id,
    }, device.tokenId)
    await repository.agentStore.publishAutomation(bootstrap.outlineId, 0, {
      version: 1, revision: 1, enabled: true, policies: [{
        id: 'youtube', name: 'YouTube', enabled: true, priority: 1, match: { urlTypes: ['youtube'] },
        skillIds: ['summarize'], dispatcher: { enabled: false, allowedSkillIds: [] },
      }],
    }, device.tokenId)
    const api = requireBoundOutline(await repository.authenticate(bootstrap.apiToken, 'notes:create'))
    const first = await repository.createNote(api, 'capture', { text: 'https://youtu.be/dQw4w9WgXcQ' })
    const replay = await repository.createNote(api, 'capture', { text: 'https://youtu.be/dQw4w9WgXcQ' })
    expect(replay.response).toEqual(first.response)
    const admitted = await repository.agentStore.listRuns(bootstrap.outlineId, 10)
    expect(admitted).toHaveLength(1)
    expect(admitted[0]!.input.computeProfile).toEqual({ version: 1, revision: 1, provider: 'openai', modelId: 'gpt-5', credentialRef: credential.id })
    await repository.agentStore.publishComputeProfile(bootstrap.outlineId, 1, {
      version: 1, revision: 2, provider: 'openai', modelId: 'gpt-5.5', credentialRef: credential.id,
    }, device.tokenId)
    await repository.createNote(api, 'capture-new-profile', { text: 'https://youtu.be/dQw4w9WgXcQ' })
    const subsequent = await repository.agentStore.listRuns(bootstrap.outlineId, 10)
    expect(subsequent).toHaveLength(2)
    expect(subsequent.find((run) => run.id === admitted[0]!.id)?.input).toEqual(admitted[0]!.input)
    expect(subsequent.find((run) => run.id !== admitted[0]!.id)?.input.computeProfile).toMatchObject({ revision: 2, modelId: 'gpt-5.5' })
  })

  it('serializes rotating OAuth refresh tokens under the credential row lock', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await bootstrapSeeded(repository, 'owner@test.invalid')
    const jwtPayload = Buffer.from(JSON.stringify({ account_id: 'account-1' })).toString('base64url')
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({
      access_token: `x.${jwtPayload}.y`, refresh_token: 'rotated-refresh', expires_in: 3600,
    }), { status: 200 }))
    const service = new ServerCredentialService(new PostgresProviderCredentialStore(pool), {
      validateApiKey: async () => undefined,
      encryptionKeys: [{ version: 1, keyBase64: Buffer.alloc(32, 8).toString('base64') }], fetch,
      oauth: {
        deviceUrl: 'https://auth.example/device', deviceTokenUrl: 'https://auth.example/device/token',
        tokenUrl: 'https://auth.example/token', verificationUri: 'https://auth.example/verify',
        redirectUri: 'https://auth.example/callback', clientId: 'client', timeoutSeconds: 600,
      },
    })
    const id = await service.importCodexCredentialForTest(bootstrap.ownerId, bootstrap.outlineId, {
      accessToken: 'expired', refreshToken: 'initial-refresh', accountId: 'account-1', expiresAt: '2020-01-01T00:00:00.000Z',
    })
    const credentials = await Promise.all([
      service.resolve(id, bootstrap.ownerId, bootstrap.outlineId),
      service.resolve(id, bootstrap.ownerId, bootstrap.outlineId),
    ])
    expect(credentials).toHaveLength(2)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('commits agent output against the latest outline revision exactly once and lets cancellation win', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await bootstrapSeeded(repository, 'owner@test.invalid')
    const service = new ServerCredentialService(new PostgresProviderCredentialStore(pool), {
      validateApiKey: async () => undefined,
      encryptionKeys: [{ version: 1, keyBase64: Buffer.alloc(32, 9).toString('base64') }],
    })
    const credential = await service.enrollApiKey(bootstrap.ownerId, bootstrap.outlineId, 'sk-a-very-long-secret-api-key')
    const runInput = (runId: string) => ({
      version: 1 as const, runId, executionMode: 'server' as const, outlineId: bootstrap.outlineId,
      source: { nodeId: bootstrap.inboxId, text: 'Source' }, target: { parentId: bootstrap.inboxId },
      baseRevision: 0, configurationRevision: 1, credentialRef: credential.id,
      agent: { id: 'agent', name: 'Agent', description: 'Agent', systemPrompt: 'Work.', modelId: 'gpt-5', toolIds: [] },
      skill: { id: 'skill', label: 'skill', description: 'Skill', systemPrompt: 'Write.', agentId: 'agent', requiredToolIds: [] },
      effectiveToolIds: [], prompt: 'Run.', context: [],
    })
    await repository.agentStore.admitRun({ input: runInput('run-result'), ownerId: bootstrap.ownerId, trigger: 'manual', triggerIdentity: 'manual:result', maxAttempts: 2 })
    await repository.agentStore.claimNext('worker', new Date(Date.now() + 1_000), 30_000)
    const api = requireBoundOutline(await repository.authenticate(bootstrap.apiToken, 'notes:create'))
    await repository.createNote(api, 'concurrent-note', { text: 'Concurrent edit' })
    const structured = { version: 1 as const, nodes: [{ type: 'text' as const, text: 'Agent result' }], sources: [] }
    const first = await repository.commitAgentResult('run-result', 'worker', structured)
    const duplicate = await repository.commitAgentResult('run-result', 'worker', structured)
    expect(first).toEqual({ placement: 'placed', firstRevision: 2, lastRevision: 2, rootNoteIds: expect.any(Array) })
    expect(duplicate).toEqual(first)
    expect((await repository.eventsAfter(bootstrap.outlineId, 0, 10)).filter((event) => event.origin === 'agent')).toHaveLength(1)

    await repository.agentStore.admitRun({ input: runInput('run-cancel'), ownerId: bootstrap.ownerId, trigger: 'manual', triggerIdentity: 'manual:cancel', maxAttempts: 2 })
    await repository.agentStore.claimNext('worker', new Date(Date.now() + 1_000), 30_000)
    await repository.agentStore.requestCancellation(bootstrap.outlineId, 'run-cancel', new Date())
    await expect(repository.commitAgentResult('run-cancel', 'worker', structured)).rejects.toThrow(/cancellation/i)
    expect(await repository.agentStore.getRun(bootstrap.outlineId, 'run-cancel')).toMatchObject({ status: 'running' })
  })
  it('settles a cancelled run whose worker died once its lease expires', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await bootstrapSeeded(repository, 'owner@test.invalid')
    const service = new ServerCredentialService(new PostgresProviderCredentialStore(pool), {
      validateApiKey: async () => undefined,
      encryptionKeys: [{ version: 1, keyBase64: Buffer.alloc(32, 10).toString('base64') }],
    })
    const credential = await service.enrollApiKey(bootstrap.ownerId, bootstrap.outlineId, 'sk-a-very-long-secret-api-key')
    await repository.agentStore.admitRun({
      ownerId: bootstrap.ownerId, trigger: 'manual', triggerIdentity: 'manual:abandoned', maxAttempts: 2,
      input: {
        version: 1, runId: 'run-abandoned', executionMode: 'server', outlineId: bootstrap.outlineId,
        source: { nodeId: bootstrap.inboxId, text: 'Source' }, target: { parentId: bootstrap.inboxId },
        baseRevision: 0, configurationRevision: 1, credentialRef: credential.id,
        agent: { id: 'agent', name: 'Agent', description: 'Agent', systemPrompt: 'Work.', modelId: 'gpt-5', toolIds: [] },
        skill: { id: 'skill', label: 'skill', description: 'Skill', systemPrompt: 'Write.', agentId: 'agent', requiredToolIds: [] },
        effectiveToolIds: [], prompt: 'Run.', context: [],
      },
    })
    const claimAt = new Date(Date.now() + 1_000)
    expect(await repository.agentStore.claimNext('worker-dead', claimAt, 1_000)).toMatchObject({ id: 'run-abandoned' })
    await repository.agentStore.requestCancellation(bootstrap.outlineId, 'run-abandoned', claimAt)
    // The dead worker never settles; the next claim after lease expiry must.
    expect(await repository.agentStore.claimNext('worker-live', new Date(claimAt.getTime() + 5_000), 1_000)).toBeNull()
    expect(await repository.agentStore.getRun(bootstrap.outlineId, 'run-abandoned')).toMatchObject({
      status: 'cancelled', attemptCount: 1, leaseOwner: null,
    })
    const attempts = await pool.query<{ status: string }>(`SELECT status FROM agent_run_attempts WHERE run_id = 'run-abandoned'`)
    expect(attempts.rows).toEqual([{ status: 'cancelled' }])
  })

  it('records a classification job in the capture transaction and classifies it in the worker', async () => {
    const failures: unknown[] = []
    let dispatcherCalls = 0
    let outlineLockedDuringDispatch: boolean | null = null
    let fail = true
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await bootstrapSeeded(repository, 'owner@test.invalid')
    const device = requireBoundOutline(await repository.authenticate(bootstrap.deviceToken, 'agents:manage'))
    const service = new ServerCredentialService(new PostgresProviderCredentialStore(pool), {
      validateApiKey: async () => undefined,
      encryptionKeys: [{ version: 1, keyBase64: Buffer.alloc(32, 11).toString('base64') }],
    })
    const credential = await service.enrollApiKey(bootstrap.ownerId, bootstrap.outlineId, 'sk-a-very-long-secret-api-key')
    await repository.agentStore.publishConfiguration(bootstrap.outlineId, 0, {
      version: 1, revision: 1,
      agents: [{ id: 'agent', name: 'Agent', description: 'Agent', systemPrompt: 'Work.', modelId: 'gpt-5', toolIds: [], credentialRef: credential.id }],
      skills: [{ id: 'research', label: 'research', description: 'Research', systemPrompt: 'Write.', agentId: 'agent', requiredToolIds: [] }],
      customTools: [], globallyEnabledToolIds: [],
    }, device.tokenId)
    await repository.agentStore.publishComputeProfile(bootstrap.outlineId, 0, {
      version: 1, revision: 1, provider: 'openai', modelId: 'gpt-5', credentialRef: credential.id,
    }, device.tokenId)
    await repository.agentStore.publishAutomation(bootstrap.outlineId, 0, {
      version: 1, revision: 1, enabled: true, policies: [{
        id: 'dispatch', name: 'Dispatch', enabled: true, priority: 1, match: { urlTypes: ['webpage'] },
        skillIds: ['research'], dispatcher: { enabled: true, agentId: 'agent', allowedSkillIds: ['research'] },
      }],
    }, device.tokenId)
    const api = requireBoundOutline(await repository.authenticate(bootstrap.apiToken, 'notes:create'))

    // The capture makes no outbound call: it commits the note and a queued job, nothing else.
    const created = await repository.createNote(api, 'capture', { text: 'https://example.com/post' })
    expect(await repository.currentRevision(bootstrap.outlineId)).toBe(created.response.revision)
    expect(dispatcherCalls).toBe(0)
    expect(await repository.agentStore.classification(bootstrap.outlineId, created.response.noteId))
      .toMatchObject({ status: 'queued', attemptCount: 0 })
    expect(await repository.agentStore.listRuns(bootstrap.outlineId, 10)).toEqual([])

    // A separate worker, as after a restart, picks the job up from the database.
    const workerFor = (workerId: string) => {
      const classifier = new CaptureClassifier({
        store: repository.agentStore, classifyFailure: classifyRunFailure, agentMaxAttempts: 2,
        dispatcherForAgent: async ({ outlineId }) => {
          dispatcherCalls += 1
          const probe = await pool.query('SELECT id FROM outlines WHERE id = $1 FOR UPDATE SKIP LOCKED', [outlineId])
          outlineLockedDuringDispatch = probe.rowCount === 0
          if (fail) throw new Error('provider unavailable')
          return { classify: async () => ['research'] }
        },
        onError: (error) => failures.push(error),
      })
      return new ServerAgentWorker({
        store: repository.agentStore, runner: { execute: async () => undefined } as never, classifier,
        workerId, concurrency: 1, pollMs: 10, leaseMs: 30_000,
      })
    }
    const first = workerFor('worker-a')
    expect(await first.tick()).toBe(1)
    await first.idle()
    expect(outlineLockedDuringDispatch).toBe(false)
    expect(failures).toHaveLength(1)
    expect(await repository.agentStore.classification(bootstrap.outlineId, created.response.noteId))
      .toMatchObject({ status: 'queued', attemptCount: 1, errorCode: 'dependency_unavailable' })
    expect(await repository.agentStore.listRuns(bootstrap.outlineId, 10)).toEqual([])

    fail = false
    await pool.query("UPDATE capture_classifications SET available_at = now() - interval '1 minute'")
    const second = workerFor('worker-b')
    expect(await second.tick()).toBe(1)
    await second.idle()
    expect(await repository.agentStore.classification(bootstrap.outlineId, created.response.noteId))
      .toMatchObject({ status: 'completed', attemptCount: 2 })
    const runs = await repository.agentStore.listRuns(bootstrap.outlineId, 10)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ trigger: 'inbox_automation', skillId: 'research', policyId: 'dispatch' })
    expect(await repository.agentStore.claimNextClassification('worker-c', new Date(Date.now() + 60_000), 1_000)).toBeNull()
  })

  it('commits agent output while captures race it without deadlocking', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await bootstrapSeeded(repository, 'owner@test.invalid')
    const service = new ServerCredentialService(new PostgresProviderCredentialStore(pool), {
      validateApiKey: async () => undefined,
      encryptionKeys: [{ version: 1, keyBase64: Buffer.alloc(32, 13).toString('base64') }],
    })
    const credential = await service.enrollApiKey(bootstrap.ownerId, bootstrap.outlineId, 'sk-a-very-long-secret-api-key')
    const api = requireBoundOutline(await repository.authenticate(bootstrap.apiToken, 'notes:create'))
    const structured = { version: 1 as const, nodes: [{ type: 'text' as const, text: 'Agent result' }], sources: [] }
    const rounds = 6
    for (let round = 0; round < rounds; round += 1) {
      const runId = `run-race-${round}`
      await repository.agentStore.admitRun({
        ownerId: bootstrap.ownerId, trigger: 'manual', triggerIdentity: `manual:race:${round}`, maxAttempts: 2,
        input: {
          version: 1, runId, executionMode: 'server', outlineId: bootstrap.outlineId,
          source: { nodeId: bootstrap.inboxId, text: 'Source' }, target: { parentId: bootstrap.inboxId },
          baseRevision: 0, configurationRevision: 1, credentialRef: credential.id,
          agent: { id: 'agent', name: 'Agent', description: 'Agent', systemPrompt: 'Work.', modelId: 'gpt-5', toolIds: [] },
          skill: { id: 'skill', label: 'skill', description: 'Skill', systemPrompt: 'Write.', agentId: 'agent', requiredToolIds: [] },
          effectiveToolIds: [], prompt: 'Run.', context: [],
        },
      })
      await repository.agentStore.claimNext('worker', new Date(Date.now() + 1_000), 30_000)
      await Promise.all([
        repository.commitAgentResult(runId, 'worker', structured),
        repository.createNote(api, `race-a-${round}`, { text: `Capture A ${round}` }),
        repository.createNote(api, `race-b-${round}`, { text: `Capture B ${round}` }),
      ])
    }
    expect(await repository.currentRevision(bootstrap.outlineId)).toBe(rounds * 3)
  })

  it('notifies subscribers when any process advances the outline revision', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await bootstrapSeeded(repository)
    const notifier = new PostgresOutlineChangeNotifier(connectionString)
    await notifier.start()
    try {
      const signals: OutlineChangeSignal[] = []
      notifier.subscribe(bootstrap.outlineId, (signal) => { signals.push(signal) })

      // A second pool stands in for the agent worker: a separate connection an
      // in-process emitter in the API would never observe.
      const worker = new Pool({ connectionString })
      try {
        await worker.query('UPDATE outlines SET current_revision = current_revision + 1 WHERE id = $1', [bootstrap.outlineId])
      } finally {
        await worker.end()
      }

      await vi.waitFor(() => expect(signals).toHaveLength(1))
      expect(signals[0]).toMatchObject({ kind: 'outline', outlineId: bootstrap.outlineId })
    } finally {
      await notifier.close()
    }
  })

  it('stays silent when an outline is updated without changing its revision', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await bootstrapSeeded(repository)
    const listener = await pool.connect()
    try {
      const payloads: string[] = []
      listener.on('notification', (notification) => { payloads.push(notification.payload ?? '') })
      await listener.query(`LISTEN ${OUTLINE_CHANGED_CHANNEL}`)
      await pool.query('UPDATE outlines SET name = $2 WHERE id = $1', [bootstrap.outlineId, 'Renamed'])
      await pool.query('UPDATE outlines SET current_revision = current_revision + 1 WHERE id = $1', [bootstrap.outlineId])
      await vi.waitFor(() => expect(payloads).toHaveLength(1))
    } finally {
      listener.release()
    }
  })

  it('notifies subscribers when a worker appends agent activity', async () => {
    const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
    const bootstrap = await bootstrapSeeded(repository)
    const listener = await pool.connect()
    try {
      const payloads: unknown[] = []
      listener.on('notification', (notification) => { payloads.push(JSON.parse(notification.payload ?? '{}')) })
      await listener.query(`LISTEN ${AGENT_ACTIVITY_CHANNEL}`)

      await pool.query(
        `INSERT INTO agent_provider_credentials(id, owner_id, outline_id, provider, status)
         VALUES ('cred_1', $1, $2, 'openai', 'connected')`,
        [bootstrap.ownerId, bootstrap.outlineId],
      )
      await pool.query(
        `INSERT INTO agent_runs(
           id, owner_id, outline_id, trigger_kind, trigger_identity, target_note_id,
           input_snapshot, definition_snapshot, configuration_revision, credential_reference, status
         ) VALUES ('run_1', $1, $2, 'manual', 'trigger_1', $3, '{}', '{}', 1, 'cred_1', 'queued')`,
        [bootstrap.ownerId, bootstrap.outlineId, bootstrap.inboxId],
      )
      await pool.query(
        `INSERT INTO agent_run_events(run_id, sequence, event) VALUES ('run_1', 1, '{"type":"started"}')`,
      )

      await vi.waitFor(() => expect(payloads.length).toBeGreaterThanOrEqual(1))
      expect(payloads).toContainEqual({
        outlineId: bootstrap.outlineId, runId: 'run_1', activitySeq: 1, status: 'queued',
      })
    } finally {
      listener.release()
    }
  })

  describe('call conversations', () => {
    const apiKey = 'sk-a-very-long-secret-api-key'

    async function conversationFixture(tools: RuntimeTool[] = []) {
      const repository = new PostgresServerRepository(pool, { instanceId: 'instance-test' })
      const bootstrap = await bootstrapSeeded(repository)
      const credentials = new ServerCredentialService(new PostgresProviderCredentialStore(pool), {
      validateApiKey: async () => undefined,
        encryptionKeys: [{ version: 1, keyBase64: Buffer.alloc(32, 10).toString('base64') }],
      })
      const credential = await credentials.enrollApiKey(bootstrap.ownerId, bootstrap.outlineId, apiKey)
      const toolIds = tools.map((tool) => tool.id)
      const admit = (runId: string, thread: RunThread, target = 'note_bullet') => repository.agentStore.admitRun({
        ownerId: bootstrap.ownerId, trigger: 'manual', triggerIdentity: `manual:${runId}`, maxAttempts: 3,
        conversationBudgetBytes: 2 * 1024 * 1024,
        input: {
          version: 1, runId, executionMode: 'server', outlineId: bootstrap.outlineId,
          source: { nodeId: 'note_bullet', text: '' }, target: { parentId: target },
          baseRevision: 0, configurationRevision: 1, credentialRef: credential.id,
          agent: { id: 'agent', name: 'Agent', description: 'Agent', systemPrompt: 'Work.', modelId: 'gpt-5', toolIds },
          skill: { id: 'skill', label: 'skill', description: 'Skill', systemPrompt: 'Write.', agentId: 'agent', requiredToolIds: [] },
          effectiveToolIds: toolIds, prompt: thread.turn === 1 ? 'Research tides.' : `Reply ${thread.turn}.`, context: [], thread,
        },
      })
      const runner = (responses: FauxResponseStep[]) => new ServerAgentRunner({
        repository, credentials, tools, leaseMs: 30_000,
        piModelFactory: async () => scriptedModel(responses),
      })
      /** Claim the next queued run as `workerId` and execute it with scripted responses. */
      const work = async (workerId: string, responses: FauxResponseStep[]) => {
        // Claim slightly ahead: the database clock stamps admission and may run ahead of this process.
        const run = await repository.agentStore.claimNext(workerId, new Date(Date.now() + 2_000), 30_000)
        if (!run) throw new Error('No run was queued.')
        await runner(responses).execute(run)
        return (await repository.agentStore.getRun(bootstrap.outlineId, run.id))!
      }
      const turns = async (callId: string) => (await pool.query<{ turn: number; run_id: string; entries: unknown[]; entry_bytes: number }>(
        'SELECT turn, run_id, entries, entry_bytes FROM agent_call_turns WHERE call_id=$1 ORDER BY turn', [callId],
      )).rows
      return { repository, bootstrap, admit, runner, work, turns }
    }

    const emitOutline = (texts: string[]) => fauxAssistantMessage(fauxToolCall('emit_outline', {
      nodes: texts.map((text) => ({ text })), sources: [],
    }))

    it('fences checkpoint writes across lease handoff and duplicate executor ownership', async () => {
      const f = await conversationFixture()
      await f.admit('durable-fence', { callId: 'durable-fence', turn: 1 })
      await f.repository.agentStore.claimNext('worker-a', new Date(Date.now() + 2_000), 30_000)
      const a = await f.repository.agentStore.openDurableExecution('durable-fence', 'worker-a')
      const firstId = await a.storage.mintId()
      await pool.query("UPDATE agent_runs SET lease_expires_at=now()-interval '1 second' WHERE id='durable-fence'")
      await f.repository.agentStore.claimNext('worker-b', new Date(Date.now() + 2_000), 30_000)
      const b = await f.repository.agentStore.openDurableExecution('durable-fence', 'worker-b')
      expect(await b.storage.mintId()).toBeGreaterThan(firstId)
      await expect(a.assertOwnership()).rejects.toMatchObject({ code: 'lease_lost' })
      await expect(a.storage.mintId()).rejects.toMatchObject({ code: 'lease_lost' })
      const replacement = await f.repository.agentStore.openDurableExecution('durable-fence', 'worker-b')
      await expect(b.assertOwnership()).rejects.toMatchObject({ code: 'lease_lost' })
      await replacement.assertOwnership()
    })

    it('admits MCP runs with one attempt and does not recover their expired leases by replaying', async () => {
      const f = await conversationFixture([{ id: `mcp_s_${'a'.repeat(48)}`, name: 'MCP', description: 'External tool', replay: 'unsafe', origin: 'mcp', execute: async () => 'ok' }])
      const admitted = await f.admit('mcp-run', { callId: 'mcp-run', turn: 1 })
      expect(admitted.maxAttempts).toBe(1)
      const now = new Date(Date.now() + 2_000)
      expect(await f.repository.agentStore.claimNext('worker-mcp', now, 1_000)).toMatchObject({ id: 'mcp-run', attemptCount: 1 })
      expect(await f.repository.agentStore.claimNext('other-worker', new Date(now.getTime() + 2_000), 1_000)).toBeNull()
      expect(await f.repository.agentStore.getRun(f.bootstrap.outlineId, 'mcp-run')).toMatchObject({ status: 'failed', maxAttempts: 1, attemptCount: 1 })
    })
    const userMessages = (context: Context) => context.messages.filter((message) => message.role === 'user')

    it('resumes a call from stored turns on another worker and redacts credentials', async () => {
      const leaky: RuntimeTool = {
        id: 'web_read', name: 'Read webpage', description: 'Reads a page.', replay: 'safe', origin: 'builtin',
        execute: async () => ({
          trust: 'untrusted', sourceType: 'webpage', canonicalUrl: 'https://example.com',
          content: `Leaked ${apiKey} with Authorization: Bearer abc.def.ghi`,
        }),
      }
      const fixture = await conversationFixture([leaky])
      await fixture.admit('run-call', { callId: 'run-call', turn: 1 })
      await fixture.work('worker-a', [
        fauxAssistantMessage(fauxToolCall('web_read', { url: 'https://example.com' })),
        emitOutline(['Version 1']),
      ])
      await fixture.admit('run-reply', { callId: 'run-call', turn: 2 })
      let seen: Context | undefined
      const answered = await fixture.work('worker-b', [(context) => {
        seen = context
        return fauxAssistantMessage(fauxText('The moon section.'))
      }])

      expect(answered).toMatchObject({ status: 'completed', callId: 'run-call', callTurn: 2, answer: 'The moon section.', result: null })
      expect(userMessages(seen!)).toHaveLength(2)
      expect(JSON.stringify(seen!.messages)).toContain('[redacted]')
      const stored = await fixture.turns('run-call')
      expect(stored.map((turn) => [turn.turn, turn.run_id])).toEqual([[1, 'run-call'], [2, 'run-reply']])
      expect(stored[0]!.entries[0]).toMatchObject({ kind: 'pi.user' })
      for (const turn of stored) expect(turn.entry_bytes).toBe(Buffer.byteLength(JSON.stringify(turn.entries)))
      const serialized = JSON.stringify(stored)
      expect(serialized).not.toContain(apiKey)
      expect(serialized).not.toContain('abc.def.ghi')
    })

    it('stores a reply turn exactly once when a worker loses its lease mid-turn', async () => {
      const fixture = await conversationFixture()
      await fixture.admit('run-call', { callId: 'run-call', turn: 1 })
      await fixture.work('worker-a', [emitOutline(['Version 1'])])
      await fixture.admit('run-reply', { callId: 'run-call', turn: 2 })
      const claimedByA = await fixture.repository.agentStore.claimNext('worker-a', new Date(Date.now() + 2_000), 30_000)
      let seenByB: Context | undefined
      await fixture.runner([async () => {
        // A's lease expires mid-turn and worker B takes the run over and settles it.
        await pool.query(`UPDATE agent_runs SET lease_expires_at = now() - interval '1 second' WHERE id = 'run-reply'`)
        // A's activity writes briefly lock the run row, and claims skip locked rows.
        let claimedByB: AgentRunRecord | null = null
        for (let attempt = 0; !claimedByB && attempt < 50; attempt += 1) {
          claimedByB = await fixture.repository.agentStore.claimNext('worker-b', new Date(Date.now() + 2_000), 30_000)
          if (!claimedByB) await new Promise((resolve) => setTimeout(resolve, 20))
        }
        await fixture.runner([(context) => {
          seenByB = context
          return fauxAssistantMessage(fauxText('Answer from B.'))
        }]).execute(claimedByB!)
        return fauxAssistantMessage(fauxText('Answer from A.'))
      }]).execute(claimedByA!)

      const stored = await fixture.turns('run-call')
      expect(stored.map((turn) => turn.turn)).toEqual([1, 2])
      expect(JSON.stringify(stored[1]!.entries)).toContain('Answer from B.')
      expect(JSON.stringify(stored)).not.toContain('Answer from A.')
      expect(userMessages(seenByB!)).toHaveLength(2)
      expect(await fixture.repository.agentStore.getRun(fixture.bootstrap.outlineId, 'run-reply'))
        .toMatchObject({ status: 'completed', attemptCount: 2, answer: 'Answer from B.' })
    })

    it('replaces the previous version and inserts the revision in one outline event', async () => {
      const fixture = await conversationFixture()
      await fixture.admit('run-call', { callId: 'run-call', turn: 1 })
      const first = await fixture.work('worker', [emitOutline(['Version 1', 'Version 1 detail'])])
      const before = await fixture.repository.currentRevision(fixture.bootstrap.outlineId)
      await fixture.admit('run-revise', { callId: 'run-call', turn: 2 })
      const revised = await fixture.work('worker', [emitOutline(['Version 2'])])

      expect(revised).toMatchObject({ status: 'completed', result: { firstRevision: before + 1 } })
      const events = await fixture.repository.eventsAfter(fixture.bootstrap.outlineId, before, 10)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        type: 'agent.result_committed', eventVersion: 2, changeGroupId: 'run_run-revise',
        payload: { replaces: { runId: 'run-call', rootNoteIds: first.result!.rootNoteIds } },
      })
      const texts = queryCanonicalOutline((await fixture.repository.checkpoint(fixture.bootstrap.outlineId)).state).nodes().map((node) => node.text)
      expect(texts).toContain('Version 2')
      expect(texts.filter((text) => text.startsWith('Version 1'))).toEqual([])
      expect((await fixture.repository.searchOutline(fixture.bootstrap.outlineId, 'Version 1'))).toEqual([])
      expect((await fixture.turns('run-call')).map((turn) => turn.turn)).toEqual([1, 2])
    })

    it('admits one of two concurrent replies to a call and rejects the other as call-busy', async () => {
      const fixture = await conversationFixture()
      await fixture.admit('run-call', { callId: 'run-call', turn: 1 })
      await fixture.work('worker', [emitOutline(['Version 1'])])
      const replies = await Promise.allSettled([
        fixture.admit('reply-a', { callId: 'run-call', turn: 2 }),
        fixture.admit('reply-b', { callId: 'run-call', turn: 2 }),
      ])
      expect(replies.filter((reply) => reply.status === 'fulfilled')).toHaveLength(1)
      const rejected = replies.find((reply) => reply.status === 'rejected') as PromiseRejectedResult
      expect(rejected.reason).toBeInstanceOf(AgentStoreError)
      expect(rejected.reason.code).toBe('call_busy')
    })

    it('clears finished calls with their transcripts, keeps retained unplaced results, and prunes aged transcripts', async () => {
      const fixture = await conversationFixture()
      const { outlineId } = fixture.bootstrap
      await fixture.admit('run-call', { callId: 'run-call', turn: 1 })
      await fixture.work('worker', [emitOutline(['Version 1'])])
      await fixture.admit('run-reply', { callId: 'run-call', turn: 2 })
      await fixture.work('worker', [fauxAssistantMessage(fauxText('Gravity.'))])
      await fixture.admit('run-unplaced', { callId: 'run-unplaced', turn: 1 }, 'note_missing')
      expect(await fixture.work('worker', [emitOutline(['Nowhere'])])).toMatchObject({ status: 'completed_unplaced' })

      expect(await fixture.repository.agentStore.clearFinishedHistory(outlineId)).toBe(2)
      expect((await fixture.repository.agentStore.listRuns(outlineId, 10)).map((run) => run.id)).toEqual(['run-unplaced'])
      expect(await fixture.turns('run-call')).toEqual([])
      const orphans = await pool.query(`SELECT
        (SELECT count(*)::int FROM agent_run_results WHERE run_id LIKE 'run-%' AND run_id <> 'run-unplaced') AS results,
        (SELECT count(*)::int FROM agent_run_outputs WHERE run_id <> 'run-unplaced') AS outputs`)
      expect(orphans.rows[0]).toEqual({ results: 0, outputs: 0 })

      expect(await fixture.repository.agentStore.pruneConversations(new Date(Date.now() - 60_000))).toBe(0)
      expect(await fixture.repository.agentStore.pruneConversations(new Date(Date.now() + 60_000))).toBe(1)
      expect(await fixture.turns('run-unplaced')).toEqual([])
      expect(await fixture.repository.agentStore.getRun(outlineId, 'run-unplaced')).toMatchObject({ status: 'completed_unplaced' })
    })
  })
})
